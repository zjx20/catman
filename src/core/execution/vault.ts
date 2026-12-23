import { liveTurns, traceEvent } from "./turn-diagnostics.js";
import type { SshTarget } from "./vault-delivery.js";
import { OAuthVault } from "./vault-oauth.js";
import { randomBytes } from "node:crypto";
import { checkPersonalUpstream } from "./vault-http.js";
import { canonicalOf } from "../commands.js";
import { codeBlock, inlineCode } from "../markdown.js";
import { credentialName, httpDelivery, vaultDelivery, VaultError, type VaultDelivery, type VaultMetadata, type VaultSecret, type VaultStore } from "./vault-store.js";

const IDLE_MS = 10 * 60_000;
const ENTRY_MS = 5 * 60_000;
const MAX_GROUPS = 16;
const MAX_CREDENTIALS = 16;
const SHARED_HTTP_OWNER = "catman:shared-http";
export type VaultScope = { userKey: string; contextId: string };
type Decision = "pending" | "approved" | "denied" | "used";
interface Grant extends VaultMetadata {
  delivery: ReturnType<typeof vaultDelivery>;
  requestId: string;
  state: Decision;
}
interface Group extends VaultScope { groupTrace: string; authId: string; touchedAt: number; grants: Map<string, Grant> }
const ENROLL_FIELDS = ["name", "kind", "envName", "scope", "upstream", "inject", "field", "fields"] as const;
type Preset = { name: string; scope?: "me" | "shared" } & VaultDelivery;
interface Entry { userKey: string; expiresAt: number; saving: boolean; releaseName?: string; preset?: Preset }

function sshLabel(target: SshTarget): string {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  const verification = target.trustAlways ? "**始终信任，不校验服务器身份**" : `校验指纹 ${inlineCode(target.fingerprint)}`;
  return `SSH 默认目标 ${inlineCode(`${target.user}@${host}:${target.port}`)}，${verification}`;
}

function groupId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value)) {
    throw new VaultError("auth-id 须为 1–80 位字母、数字、连字符或下划线，并以字母或数字开头");
  }
  return value;
}

function object(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new VaultError("保险箱请求参数无效");
  }
  return value as Record<string, unknown>;
}

export class VaultService {
  readonly oauth: OAuthVault;
  private readonly groups = new Map<string, Group>();
  private readonly entries = new Map<string, Entry>();
  private readonly claiming = new Set<Grant>();
  private readonly now: () => number;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: {
    store: VaultStore; origin: string; notify: (scope: VaultScope, text: string) => void;
    notifyEnrollment?: (userKey: string, text: string) => Promise<void>;
    mayEnroll?: () => boolean;
    isAdmin?: (userKey: string) => boolean;
    mayEnrollRelease?: (userKey: string, name: string) => boolean;
    now?: () => number;
  }) { this.now = opts.now ?? Date.now; this.oauth = new OAuthVault(opts.store); }

  get origin(): string { return this.opts.origin; }

  start(): void { this.timer ??= setInterval(() => this.prune(), 30_000).unref(); }
  close(): void { clearInterval(this.timer); this.timer = undefined; }
  private prune(): void {
    const now = this.now();
    for (const [key, group] of this.groups) if (now - group.touchedAt >= IDLE_MS) this.groups.delete(key);
    for (const [token, entry] of this.entries) if (!entry.saving && now >= entry.expiresAt) this.entries.delete(token);
  }

  private key(scope: VaultScope, authId: string): string {
    return JSON.stringify([scope.userKey, scope.contextId, authId]);
  }

  entryLink(userKey: string, releaseName?: string): string {
    if (releaseName && !this.opts.mayEnrollRelease?.(userKey, credentialName(releaseName))) {
      throw new VaultError("该账户和凭据名称尚未绑定到自进化发布", 403);
    }
    const token = this.issueEntry(userKey, { releaseName });
    return `${this.origin}/vault/enroll#${token}${releaseName ? `/${releaseName}` : ""}`;
  }

  private issueEntry(userKey: string, options: Pick<Entry, "releaseName" | "preset">): string {
    if (this.opts.mayEnroll && !this.opts.mayEnroll()) throw new VaultError("保险箱录入页暂不可用，请联系部署管理员", 503);
    this.prune();
    if ([...this.entries.values()].filter(entry => entry.userKey === userKey).length >= 4) {
      throw new VaultError("已有多个待使用的录入链接，请使用已发送的链接或等待过期", 429);
    }
    const token = randomBytes(24).toString("base64url");
    this.entries.set(token, { userKey, expiresAt: this.now() + ENTRY_MS, saving: false, ...options });
    return token;
  }

  private entry(token: unknown): Entry {
    this.prune();
    const entry = typeof token === "string" ? this.entries.get(token) : undefined;
    if (!entry || entry.expiresAt <= this.now()) throw new VaultError("录入链接已失效，请在 Catman 重新申请", 404);
    if (entry.saving) throw new VaultError("该链接正在保存凭据", 409);
    return entry;
  }

  private target(userKey: string, fields: Partial<Record<typeof ENROLL_FIELDS[number], unknown>>) {
    const { name, kind, envName, upstream, inject, field, fields: definitions, scope = kind === "http" ? "me" : undefined } = fields;
    const alias = credentialName(name);
    if (kind !== "http") {
      if (scope !== undefined || upstream !== undefined || inject !== undefined || field !== undefined || definitions !== undefined) {
        throw new VaultError("代理配置仅用于 HTTP 凭据");
      }
      return { alias, delivery: vaultDelivery(kind, envName) };
    }
    const delivery = httpDelivery(upstream, inject, field, definitions);
    if (scope !== "me" && scope !== "shared") throw new VaultError("请选择个人或全局共享");
    if (scope === "shared" && !this.opts.isAdmin?.(userKey)) throw new VaultError("仅管理员可配置全局 HTTP 凭据", 403);
    if (delivery.inject === "json-proxy" && !this.opts.isAdmin?.(userKey)) throw new VaultError("仅管理员可以指定控制面出口代理", 403);
    if (scope === "me" && !this.opts.isAdmin?.(userKey)) checkPersonalUpstream(new URL(delivery.upstream));
    return { alias, delivery, scope } as const;
  }

  // 录入链接是写入能力。只经本人渠道交付，worker 仅收到发送结果。
  async sendPrefilledLink(userKey: string, input: unknown): Promise<void> {
    const fields = object(input, ENROLL_FIELDS);
    if (fields.kind === "http" && (fields.envName !== undefined || (fields.inject === "bearer" && fields.field !== undefined))) {
      throw new VaultError("HTTP 代理参数无效");
    }
    const { alias, delivery, scope } = this.target(userKey, fields);
    if (!this.opts.notifyEnrollment) throw new VaultError("保险箱通知渠道暂不可用", 503);
    const token = this.issueEntry(userKey, { preset: { name: alias, ...delivery, scope } });
    const url = `${this.origin}/vault/enroll#prefill/${token}`;
    const label = scope ? `${scope}/${alias}` : alias;
    const detail = delivery.kind === "http" ? inlineCode(new URL(delivery.upstream).origin)
      : delivery.kind === "env" ? inlineCode(delivery.envName) : "SSH agent";
    try {
      await this.opts.notifyEnrollment(userKey,
        `保险箱已预填 ${inlineCode(label)} · ${detail}\n\n[打开录入页](${url})\n\n请核对用途和目标后填写密钥。链接仅供本人使用，5 分钟内可保存一次。`);
    } catch {
      this.entries.delete(token);
      throw new VaultError("录入链接发送失败，请重试", 503);
    }
  }

  preview(input: unknown): Preset {
    const { token } = object(input, ["token", "preview"]);
    const entry = this.entry(token);
    if (!entry.preset) throw new VaultError("该链接没有预填信息", 404);
    this.target(entry.userKey, entry.preset);
    return entry.preset;
  }

  proxyCredential(userKey: string, scope: string, alias: string) {
    const shared = scope === "shared";
    if (!shared && scope !== "me") throw new VaultError("HTTP 凭据范围无效");
    const owner = shared ? SHARED_HTTP_OWNER : userKey;
    const purpose = shared ? "shared-http" : "http";
    const record = this.opts.store.metadata(owner, credentialName(alias), purpose);
    if (!record || record.delivery.kind !== "http") throw new VaultError("该范围内没有此 HTTP 凭据", 404);
    return { delivery: record.delivery, revision: record.revision, decrypt: () => this.opts.store.decrypt(owner, record, purpose) };
  }

  async enroll(input: unknown): Promise<{ name: string; delivery: VaultMetadata["delivery"]; purpose?: "release"; scope?: "me" | "shared" }> {
    const fields = object(input, ["token", "value", "replace", "purpose", "target", ...ENROLL_FIELDS]);
    const { token, value, replace, purpose } = fields;
    if (typeof token !== "string") throw new VaultError("录入链接已失效，请在 Catman 重新申请", 404);
    const entry = this.entry(token);
    if (entry.preset) object(input, ["token", "value", "replace", "target"]);
    if (replace !== undefined && typeof replace !== "boolean") throw new VaultError("替换参数无效");
    const { alias, delivery: base, scope } = this.target(entry.userKey, entry.preset ?? fields);
    // 连接信息由本人在录入页填写，预填请求不能代选“始终信任”。
    if (fields.target !== undefined && (base.kind !== "ssh" || purpose !== undefined || entry.releaseName)) {
      throw new VaultError("服务器信息仅用于普通 SSH 凭据");
    }
    const delivery = fields.target === undefined ? base : vaultDelivery("ssh", undefined, fields.target);
    const shared = scope === "shared";
    if (entry.releaseName && (purpose !== "release" || alias !== entry.releaseName)) throw new VaultError("这个链接只用于录入指定的发布专用凭据", 403);
    if (purpose !== undefined && purpose !== "release") throw new VaultError("凭据用途无效");
    if (purpose === "release" && (delivery.kind !== "ssh" || !this.opts.mayEnrollRelease?.(entry.userKey, alias))) {
      throw new VaultError("此账户或凭据名称未绑定到自进化发布，且发布专用凭据须使用 SSH", 403);
    }
    entry.saving = true;
    try {
      await this.opts.store.save(shared ? SHARED_HTTP_OWNER : entry.userKey, alias, delivery, value, replace === true,
        delivery.kind === "http" ? (shared ? "shared-http" : "http") : purpose);
      this.entries.delete(token);
      let label: string;
      if (delivery.kind === "http") label = "HTTP 代理 " + inlineCode(`${scope}/${alias}`);
      else if (delivery.kind === "env") label = "环境变量 " + inlineCode(delivery.envName);
      else label = purpose === "release" ? "自进化发布专用" : delivery.target ? sshLabel(delivery.target) : "SSH agent";
      void this.opts.notifyEnrollment?.(entry.userKey, `保险箱已保存凭据 ${inlineCode(alias)}，交付方式为 ${label}。`)
        .catch(() => console.error("[vault] 录入回执发送失败"));
      return { name: alias, delivery, ...(scope ? { scope } : {}), ...(purpose ? { purpose } : {}) };
    } finally { entry.saving = false; }
  }

  ask(scope: VaultScope, input: unknown): object {
    const { authId, credential, kind, envName } = object(input, ["authId", "credential", "kind", "envName"]);
    const id = groupId(authId), name = credentialName(credential);
    this.prune();
    const key = this.key(scope, id);
    const metadata = this.opts.store.metadata(scope.userKey, name);
    if (!metadata) throw new VaultError("此保险箱没有该凭据，请让用户通过录入网页添加", 404);
    const requested = kind ?? metadata.delivery.kind;
    if (requested !== metadata.delivery.kind) throw new VaultError("交付方式须与凭据登记的类型一致");
    const delivery = vaultDelivery(requested, envName ?? (metadata.delivery.kind === "env" ? metadata.delivery.envName : undefined),
      metadata.delivery.kind === "ssh" ? metadata.delivery.target : undefined);
    let group = this.groups.get(key);
    const previous = group?.grants.get(name);
    if (previous?.revision === metadata.revision) {
      if (JSON.stringify(previous.delivery) !== JSON.stringify(delivery)) {
        throw new VaultError("该申请的交付参数已固定，变更参数请使用新的 auth-id", 409);
      }
      return this.view(previous);
    }
    if (!group) {
      if ([...this.groups.values()].filter(item => item.userKey === scope.userKey).length >= MAX_GROUPS) {
        throw new VaultError("待用的保险箱申请组过多，请等待已有申请过期", 429);
      }
      group = { ...scope, groupTrace: randomBytes(8).toString("hex"), authId: id, touchedAt: this.now(), grants: new Map() };
    }
    if (!previous && group.grants.size >= MAX_CREDENTIALS) throw new VaultError("同一 auth-id 最多申请 16 项凭据");
    const grant: Grant = { ...metadata, delivery, requestId: `v_${randomBytes(12).toString("hex")}`, state: "pending" };
    const deliveryText = grant.delivery.kind === "ssh"
      ? "临时 SSH agent，子进程可使用其签名能力"
      : `环境变量 ${inlineCode(grant.delivery.envName)}，子进程可读取凭据原文`;
    this.opts.notify(scope, [
      "**保险箱使用申请**",
      `凭据 ${inlineCode(name)} · 申请组 ${inlineCode(id)} · 会话 ${inlineCode(scope.contextId)}`,
      ...(delivery.kind === "ssh" && delivery.target ? [
        sshLabel(delivery.target) + "。仅 `ssh` 子命令使用此配置。授权也允许 `use` 加载私钥，由调用程序另选目标和校验方式。",
      ] : []),
      `交付方式为${deliveryText}。授权限用一次，申请组空闲 10 分钟失效。`,
      "批准请发送", codeBlock(`${canonicalOf("approveVault")} ${grant.requestId}`),
      "拒绝请发送", codeBlock(`${canonicalOf("denyVault")} ${grant.requestId}`),
    ].join("\n\n"));
    group.touchedAt = this.now();
    group.grants.set(name, grant);
    this.groups.set(key, group);
    const turn = liveTurns.get(scope.contextId);
    if (turn) {
      turn.waitingForApproval = () => [...this.groups.values()].some(g =>
        g.contextId === scope.contextId && g.userKey === scope.userKey && this.now() - g.touchedAt < IDLE_MS &&
        [...g.grants.values()].some(item => item.state === "pending"));
      traceEvent(scope.contextId, turn.turnId, "vault.pending", { groupTrace: group.groupTrace });
    }
    return this.view(grant);
  }

  private view({ name, state, requestId, delivery }: Grant) {
    // 审批前只告诉 worker 该凭据是否支持 ssh 子命令。
    if (delivery.kind === "ssh" && delivery.target) return { name, state, requestId, delivery: { kind: "ssh" }, sshConfigured: true };
    return { name, state, requestId, delivery };
  }

  status(scope: VaultScope, input: unknown): object {
    const { authId } = object(input, ["authId"]);
    const id = groupId(authId);
    this.prune();
    const group = this.groups.get(this.key(scope, id));
    if (!group) throw new VaultError("申请组不存在或已过期", 404);
    return { authId: id, expiresAt: group.touchedAt + IDLE_MS, grants: [...group.grants.values()].map(grant => this.view(grant)) };
  }

  decide(userKey: string, requestId: string, approve: boolean): { groupTrace: string; authId: string; contextId: string; name: string; state: Decision; changed: boolean; ready: boolean } {
    this.prune();
    for (const group of this.groups.values()) {
      if (group.userKey !== userKey) continue;
      for (const grant of group.grants.values()) {
        if (grant.requestId !== requestId) continue;
        if (this.opts.store.metadata(userKey, grant.name)?.revision !== grant.revision) {
          throw new VaultError("凭据已变更，请重新申请", 409);
        }
        const changed = grant.state === "pending";
        if (changed) {
          grant.state = approve ? "approved" : "denied";
          // A real decision gives the resumed turn a fresh progress window.
          liveTurns.get(group.contextId)?.activity("vault.decision");
          group.touchedAt = this.now();
        } else if (!(approve ? grant.state === "approved" : grant.state === "denied")) {
          throw new VaultError("该项申请已处理，请重新申请", 409);
        }
        return {
          groupTrace: group.groupTrace, authId: group.authId, contextId: group.contextId, name: grant.name, state: grant.state, changed,
          ready: [...group.grants.values()].every(item => item.state !== "pending"),
        };
      }
    }
    throw new VaultError("没有可处理的申请，或申请已过期", 404);
  }

  async take(scope: VaultScope, input: unknown, isCurrent: () => boolean): Promise<VaultSecret[]> {
    const { authId, credentials, ssh } = object(input, ["authId", "credentials", "ssh"]);
    if (ssh !== undefined && ssh !== true) throw new VaultError("SSH 领取参数无效");
    const id = groupId(authId);
    if (!Array.isArray(credentials) || !credentials.length || credentials.length > MAX_CREDENTIALS) {
      throw new VaultError("请选择 1–16 项凭据");
    }
    const names = credentials.map(credentialName);
    if (new Set(names).size !== names.length) throw new VaultError("批量领取不能重复指定同一凭据");
    const key = this.key(scope, id);
    this.prune();
    const group = this.groups.get(key);
    if (!group) throw new VaultError("申请组不存在或已过期", 404);
    const grants = names.map(name => {
      const grant = group.grants.get(name);
      if (grant?.state !== "approved") throw new VaultError(`凭据 ${name} 当前状态为 ${grant?.state ?? "未申请"}`, 409);
      if (this.opts.store.metadata(scope.userKey, name)?.revision !== grant.revision) {
        throw new VaultError("凭据已变更，请重新申请", 409);
      }
      if (this.claiming.has(grant)) throw new VaultError("凭据正在被另一条命令领取", 409);
      return grant;
    });
    if (ssh) {
      const delivery = grants[0]!.delivery;
      if (grants.length !== 1 || delivery.kind !== "ssh" || !delivery.target) {
        throw new VaultError("ssh 需要一份带服务器信息的 SSH 凭据。可用 use 加载私钥，或在录入页补充服务器信息");
      }
    }
    const envNames = grants.flatMap(grant => grant.delivery.kind === "env" ? [grant.delivery.envName] : []);
    if (new Set(envNames).size !== envNames.length) throw new VaultError("多项凭据使用了同一个环境变量名", 409);

    for (const grant of grants) this.claiming.add(grant);
    try {
      const secrets: VaultSecret[] = [];
      for (const grant of grants) {
        const secret = await this.opts.store.decrypt(scope.userKey, grant);
        const delivery = grant.delivery.kind === "ssh" && !ssh ? { kind: "ssh" as const } : grant.delivery;
        secrets.push({ ...secret, delivery });
      }
      // Revalidate after async decryption, then consume the entire bundle before responding.
      this.prune();
      if (!isCurrent() || this.groups.get(key) !== group || grants.some(grant => grant.state !== "approved"
        || group.grants.get(grant.name) !== grant
        || this.opts.store.metadata(scope.userKey, grant.name)?.revision !== grant.revision)) {
        throw new VaultError("运行环境、凭据或授权已变更，请重新确认", 409);
      }
      for (const grant of grants) grant.state = "used";
      group.touchedAt = this.now();
      return secrets;
    } finally {
      for (const grant of grants) this.claiming.delete(grant);
    }
  }
}
