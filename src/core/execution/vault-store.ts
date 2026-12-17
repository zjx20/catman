import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from "age-encryption";
import { tenantId } from "./contexts.js";
import { jsonFields, vaultDelivery, VaultError, type HttpDelivery, type VaultDelivery, type VaultMetadata, type VaultSecret } from "./vault-delivery.js";

export { vaultDelivery, VaultError, type HttpDelivery, type VaultDelivery, type VaultMetadata, type VaultSecret };
export type VaultPurpose = "session" | "release" | "http" | "shared-http" | "oauth";
interface StoredCredential extends VaultMetadata { ciphertext: string }

export function credentialName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)) {
    throw new VaultError("凭据名须为 1–64 位字母、数字、连字符或下划线，并以字母或数字开头");
  }
  return value;
}

export function httpDelivery(upstream: unknown, inject: unknown, field: unknown, fields?: unknown): HttpDelivery {
  const url = typeof upstream === "string" && upstream.length <= 2048 ? URL.parse(upstream) : null;
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new VaultError("请填写固定 HTTP(S) 上游地址，不含凭据、查询串或片段");
  }
  if (fields !== undefined) {
    if (field !== undefined || (inject !== "json" && inject !== "json-proxy")) throw new VaultError("多字段仅适用于 JSON 注入，不能同时指定 field");
    if (inject === "json-proxy" && url.protocol !== "https:") throw new VaultError("固定出口代理需要 HTTPS 上游");
    return { kind: "http", upstream: url.href, inject, fields: jsonFields(fields) };
  }
  if (inject === "bearer") return { kind: "http", upstream: url.href, inject };
  if ((inject !== "header" && inject !== "query" && inject !== "json" && inject !== "json-proxy") || typeof field !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,95}$/.test(field)) {
    throw new VaultError("请指定注入位置和有效字段名");
  }
  if (inject === "json-proxy" && url.protocol !== "https:") throw new VaultError("固定出口代理需要 HTTPS 上游");
  if ((inject === "json" || inject === "json-proxy") && ["__proto__", "constructor", "prototype"].includes(field)) throw new VaultError("请指定安全的 JSON 字段名");
  if (inject === "header" && /^(?:host|connection|content-length|transfer-encoding|upgrade|expect|te|trailer|forwarded|via|proxy-.*|x-forwarded-.*|x-catman-.*|__proto__|constructor)$/i.test(field)) {
    throw new VaultError("该请求头用于连接或路由，不能注入凭据");
  }
  return { kind: "http", upstream: url.href, inject, field: inject === "header" ? field.toLowerCase() : field };
}

function readPrivate(path: string, maxBytes: number): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (stat.mode & 0o077)) throw new VaultError("保险箱存储权限或文件大小异常", 503);
    const buffer = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count !== stat.size) throw new VaultError("保险箱文件在读取时发生变化", 503);
    return buffer.toString("utf8", 0, count);
  } finally { closeSync(fd); }
}

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}


// 沿用原密文封装，只有带 fields 的 JSON 凭据在密文内部存储序列化对象。
export function jsonValues(credential: VaultSecret): Record<string, string> {
  const { delivery, value } = credential;
  if (delivery.kind !== "http" || !["json", "json-proxy"].includes(delivery.inject)) throw new VaultError("需要 JSON 凭据");
  if (!delivery.fields) return { [delivery.field!]: value };
  const data = JSON.parse(value);
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== delivery.fields.length ||
      !delivery.fields.every(({name}) => Object.hasOwn(data, name) && typeof data[name] === "string" && data[name].trim()))
    throw new VaultError("凭据字段不完整", 503);
  return data;
}

export class VaultStore {
  private readonly saving = new Map<string, Promise<void>>();
  constructor(private readonly dataDir: string, private readonly keyDir: string) {}

  private location(userKey: string, name: string, purpose: VaultPurpose): string {
    return join(this.dataDir, tenantId(userKey), purpose === "session" ? "" : purpose, `${credentialName(name)}.json`);
  }

  private read(userKey: string, name: string, purpose: VaultPurpose): StoredCredential | undefined {
    const encoded = readPrivate(this.location(userKey, name, purpose), 272 * 1024);
    if (encoded === undefined) return undefined;
    try {
      const value = JSON.parse(encoded) as StoredCredential;
      if (value.name !== name || typeof value.ciphertext !== "string" || !value.ciphertext
        || typeof value.revision !== "string" || !/^[a-f0-9-]{36}$/.test(value.revision)) throw new Error();
      const saved = value.delivery;
      const delivery = saved.kind === "http"
        ? httpDelivery(saved.upstream, saved.inject, saved.field, saved.fields)
        : vaultDelivery(saved.kind, saved.kind === "env" ? saved.envName : undefined, saved.kind === "ssh" ? saved.target : undefined);
      return { ...value, delivery };
    } catch {
      throw new VaultError("凭据库记录无法读取", 503);
    }
  }

  metadata(userKey: string, name: string, purpose: VaultPurpose = "session"): VaultMetadata | undefined {
    const record = this.read(userKey, name, purpose);
    if (record) return { name, revision: record.revision, delivery: record.delivery };
  }

  async save(userKey: string, name: string, delivery: VaultDelivery, value: unknown, replace: boolean, purpose: VaultPurpose = "session"): Promise<void> {
    const multi = delivery.kind === "http" && delivery.fields !== undefined
      ? httpDelivery(delivery.upstream, delivery.inject, delivery.field, delivery.fields) : undefined;
    if ((delivery.kind === "http") !== (purpose === "http" || purpose === "shared-http" || purpose === "oauth")) throw new VaultError("HTTP 凭据须独立保存");
    if (delivery.kind === "ssh" && delivery.target !== undefined) {
      if (purpose !== "session") throw new VaultError("服务器信息仅用于普通 SSH 凭据");
      delivery = vaultDelivery("ssh", undefined, delivery.target);
    }
    const keepKey = delivery.kind === "ssh" && delivery.target && replace && value === "";
    if (!multi && !keepKey) {
      if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 32 * 1024 || value.includes("\0")) {
        throw new VaultError("凭据须为非空文本且不超过 32 KiB");
      }
      if (delivery.kind === "http" && (delivery.inject === "header" || delivery.inject === "bearer") && /[^\x20-\x7e]/.test(value)) throw new VaultError("HTTP 请求头凭据须为可打印 ASCII 字符");
      if (delivery.kind === "ssh") {
        if (!/^-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----\r?\n/.test(value)) throw new VaultError("请上传受 ssh-add 支持的 SSH 私钥");
        value = value.replace(/\r\n/g, "\n").replace(/\n*$/, "\n");
      }
    }
    // 已轮换的 refresh_token 必须落盘，不能因为同一用户正在录入另一份密钥而丢失。
    while (this.saving.has(userKey)) {
      if (purpose !== "oauth" || !replace) throw new VaultError("此账户正在保存凭据，请稍后重试", 409);
      await this.saving.get(userKey);
    }
    let unlock!: () => void;
    this.saving.set(userKey, new Promise<void>(resolve => { unlock = resolve; }));
    try {
      const current = this.read(userKey, name, purpose);
      if (current && !replace) throw new VaultError("该凭据名已存在，须明确选择替换", 409);
      if (keepKey) {
        // 只在本人明确替换同名普通 SSH 凭据时，在写锁内沿用私钥。发布凭据不参与。
        if (current?.delivery.kind !== "ssh") throw new VaultError("没有可沿用的同名 SSH 私钥，请填写私钥");
        value = (await this.decrypt(userKey, current, purpose)).value;
      }
      if (multi) {
        const names = multi.fields!.map(f => f.name);
        if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length ||
            Object.keys(value).some(k => !names.includes(k))) throw new VaultError("请仅填写已定义的 JSON 字段，至少更新一项");
        const data = { ...value } as Record<string, unknown>;
        // 在同一把写锁下读取旧值。不可借保留字段把密钥移到其他地址、注入方式或字段名。
        if (names.some(k => !Object.hasOwn(data,k))) {
          const old = current?.delivery;
          if (!replace || !current || old?.kind !== "http" || old.inject !== multi.inject || old.upstream !== multi.upstream)
            throw new VaultError("请填齐所有字段。只有替换相同地址和注入方式的凭据时才可保留原值");
          const prior = jsonValues(await this.decrypt(userKey, current, purpose));
          for (const k of names) if (!Object.hasOwn(data,k) && Object.hasOwn(prior,k)) data[k] = prior[k];
        }
        if (names.some(k => !Object.hasOwn(data,k) || typeof data[k] !== "string" || !data[k].trim() || data[k].includes("\0")))
          throw new VaultError("所有 JSON 字段均须为非空文本，新增字段不能留空");
        const encoded = JSON.stringify(data);
        if (Buffer.byteLength(encoded) > 32 * 1024) throw new VaultError("组合凭据总大小不能超过 32 KiB");
        value = encoded;
        delivery = multi;
      }
      const path = join(this.keyDir, `${tenantId(userKey)}.age-key`);
      let identity = readPrivate(path, 1024);
      if (!identity) {
        // A missing identity for an existing vault is an explicit recovery/reinitialization case.
        if (existsVault(this.dataDir, userKey)) throw new VaultError("保险箱私钥缺失，须重新初始化后录入", 503);
        identity = await generateIdentity();
        writePrivate(path, identity);
      }
      const metadata: VaultMetadata = { name, revision: randomUUID(), delivery };
      const encrypter = new Encrypter();
      encrypter.addRecipient(await identityToRecipient(identity.trim()));
      const ciphertext = await encrypter.encrypt(JSON.stringify({ ...metadata, value, ...(purpose === "session" ? {} : { purpose }) }));
      writePrivate(this.location(userKey, name, purpose), JSON.stringify({ ...metadata, ciphertext: Buffer.from(ciphertext).toString("base64") }));
    } finally { this.saving.delete(userKey); unlock(); }
  }

  removeOAuth(userKey: string, name: string, revision: string): void {
    if (this.metadata(userKey, name, "oauth")?.revision !== revision) throw new VaultError("OAuth 授权已变更", 409);
    rmSync(this.location(userKey, name, "oauth"));
  }

  async decrypt(userKey: string, record: VaultMetadata, purpose: VaultPurpose = "session"): Promise<VaultSecret> {
    const stored = this.read(userKey, record.name, purpose);
    if (!stored || stored.revision !== record.revision) throw new VaultError("凭据已变更，请重新申请", 409);
    const identity = readPrivate(join(this.keyDir, `${tenantId(userKey)}.age-key`), 1024);
    if (!identity) throw new VaultError("保险箱私钥缺失，须重新初始化后录入", 503);
    try {
      const decrypter = new Decrypter();
      decrypter.addIdentity(identity.trim());
      const clear = await decrypter.decrypt(Buffer.from(stored.ciphertext, "base64"), "text");
      const { purpose: encryptedPurpose, ...secret } = JSON.parse(clear) as VaultSecret & { purpose?: VaultPurpose };
      if ((encryptedPurpose ?? "session") !== purpose || secret.name !== record.name || secret.revision !== record.revision || typeof secret.value !== "string"
        || JSON.stringify(secret.delivery) !== JSON.stringify(stored.delivery)) throw new Error();
      return secret;
    } catch { throw new VaultError("凭据无法解密", 503); }
  }
}


function existsVault(root: string, userKey: string): boolean {
  try { return readdirSync(join(root, tenantId(userKey)), { withFileTypes: true }).some(entry => entry.isDirectory() || entry.name.endsWith(".json")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
