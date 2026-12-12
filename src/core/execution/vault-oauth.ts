import undici from "undici";
import { randomUUID } from "node:crypto";
import { checkPersonalUpstream, publicUpstreamAgent } from "./vault-http.js";
import { credentialName, httpDelivery, VaultError, type VaultStore, type VaultSecret } from "./vault-store.js";

// 只管理 OAuth 2.0 公共客户端的刷新授权。初次授权流程和用户交互由客户端完成。
interface Account {
  id: string;
  client_id: string;
  token_endpoint: string;
  resource: string;
  user_agent?: string;
  access_token: string;
  refresh_token: string;
  expires_at: number | null;
}

function endpoint(value: unknown, resource = false): string {
  const url = typeof value === "string" && value.length <= 2048 && !/[\s\\#]/.test(value) ? URL.parse(value) : null;
  if (!url || url.username || url.password || (resource && url.search)) throw new VaultError("OAuth 端点无效");
  checkPersonalUpstream(url);
  return url.href;
}

function visible(value: unknown, limit = 8192): string {
  if (typeof value !== "string" || !value.length || value.length > limit || /[^!-~]/.test(value)) {
    throw new VaultError("OAuth 凭据格式无效");
  }
  return value;
}

function bearer(value: unknown): string {
  const raw = visible(value);
  if (!/^[A-Za-z0-9+_~./-]+=*$/.test(raw)) throw new VaultError("Bearer 令牌格式无效");
  return raw;
}

function expires(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 8.64e15) throw new VaultError("OAuth 凭据有效期无效");
  return value;
}

function imported(obj: Record<string, unknown>): Account {
  const ua = obj.user_agent;
  if (ua !== undefined && (typeof ua !== "string" || !/^[ -~]{1,256}$/.test(ua))) throw new VaultError("User-Agent 格式无效");
  return {
    id: randomUUID(), resource: endpoint(obj.resource, true), token_endpoint: endpoint(obj.token_endpoint),
    client_id: visible(obj.client_id, 1024), user_agent: ua, expires_at: expires(obj.expires_at),
    access_token: bearer(obj.access_token), refresh_token: visible(obj.refresh_token),
  };
}

// RFC 6749 §6。令牌只发往导入时固定的端点。DNS 实际连接时也要检查地址，禁止重定向。
async function renew(account: Account): Promise<Account> {
  const dispatcher = publicUpstreamAgent();
  try {
    const options = {
      method: "POST", redirect: "error" as const, dispatcher, signal: AbortSignal.timeout(20_000),
      headers: { accept: "application/json", ...(account.user_agent ? { "user-agent": account.user_agent } : {}) },
      body: new URLSearchParams({ client_id: account.client_id, grant_type: "refresh_token", refresh_token: account.refresh_token }),
    };
    const response = await undici.fetch(endpoint(account.token_endpoint), options);
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.byteLength) > 65536) throw new Error();
      chunks.push(Buffer.from(chunk));
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    if (data.error !== undefined || typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer") throw new Error();
    const seconds = data.expires_in;
    if (seconds !== undefined && (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0)) throw new Error();
    return {
      ...account, access_token: bearer(data.access_token),
      refresh_token: data.refresh_token === undefined ? account.refresh_token : visible(data.refresh_token),
      expires_at: seconds === undefined ? null : expires(Date.now() + seconds * 1000),
    };
  } catch { throw new VaultError("OAuth 续期失败，请检查授权和令牌端点", 502); }
  finally { await dispatcher.destroy(); }
}

export class OAuthVault {
  // 同一用户的同名绑定串行轮换，其他绑定和已经发出的资源请求不持锁。
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly store: VaultStore) {}

  private async serial<T>(owner: string, name: string, fn: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([owner, credentialName(name)]);
    const prev = this.pending.get(key);
    let unlock!: () => void;
    const promise = new Promise<void>(resolve => { unlock = resolve; });
    this.pending.set(key, promise);
    try { await prev; return await fn(); }
    finally {
      unlock();
      if (this.pending.get(key) === promise) this.pending.delete(key);
    }
  }

  private async read(owner: string, name: string) {
    const record = this.store.metadata(owner, name, "oauth");
    if (!record) return;
    const secret = await this.store.decrypt(owner, record, "oauth");
    return { revision: record.revision, account: JSON.parse(secret.value) as Account };
  }

  private async save(owner: string, name: string, account: Account, replace: boolean) {
    await this.store.save(owner, name, httpDelivery(account.resource, "bearer", undefined), JSON.stringify(account), replace, "oauth");
    return this.store.metadata(owner, name, "oauth")!.revision;
  }

  private view(account: Account, revision: string) {
    return { logged_in: true, account: account.id, expires_at: account.expires_at, revision,
      resource: account.resource, token_endpoint: account.token_endpoint };
  }

  async manage(owner: string, name: string, input: unknown, chat: boolean, check: () => void) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new VaultError("OAuth 参数无效");
    const obj = input as Record<string, unknown>;
    const fields = obj.action === "import"
      ? ["action", "access_token", "refresh_token", "client_id", "expires_at", "token_endpoint", "resource", "user_agent"]
      : obj.action === "status" ? ["action"] : ["action", "account", "revision"];
    if (Object.keys(obj).some(k => !fields.includes(k))) throw new VaultError("OAuth 参数无效");
    if (!chat && obj.action !== "status" && obj.action !== "refresh") throw new VaultError("请在本人聊天中管理 OAuth 授权", 403);
    return this.serial(owner, name, async () => {
      const current = await this.read(owner, name);
      check();
      if (obj.action === "status") return current ? this.view(current.account, current.revision) : { logged_in: false };
      if (obj.action === "import") {
        if (current) throw new VaultError("已有 OAuth 授权，不可覆盖", 409);
        const account = imported(obj);
        const revision = await this.save(owner, name, account, false);
        const saved = await this.read(owner, name);
        if (saved?.revision !== revision || saved.account.id !== account.id) throw new VaultError("OAuth 凭据回读失败", 503);
        return this.view(account, revision);
      }
      if (!current || current.account.id !== obj.account) throw new VaultError("OAuth 授权已变更", 409);
      if (obj.action === "logout" && current.revision === obj.revision) {
        this.store.removeOAuth(owner, name, current.revision);
        return { logged_in: false };
      }
      if (obj.action !== "refresh" || typeof obj.revision !== "string") throw new VaultError("OAuth 操作或版本无效");
      if (current.revision !== obj.revision) return this.view(current.account, current.revision);
      const next = await renew(current.account);
      return this.view(next, await this.save(owner, name, next, true));
    });
  }

  async access(owner: string, name: string, id: string | undefined, check: () => void): Promise<VaultSecret> {
    return this.serial(owner, name, async () => {
      const current = await this.read(owner, name);
      check();
      if (!current || current.account.id !== id) throw new VaultError("请确认当前 OAuth 授权", 409);
      let { account, revision } = current;
      if (account.expires_at !== null && account.expires_at <= Date.now() + 60_000) {
        account = await renew(account);
        revision = await this.save(owner, name, account, true);
      }
      return { name, delivery: httpDelivery(account.resource, "bearer", undefined), revision, value: account.access_token };
    });
  }

  validate(owner: string, name: string, revision: string) {
    if (this.store.metadata(owner, name, "oauth")?.revision !== revision) throw new VaultError("OAuth 凭据已变更，请重新请求", 409);
  }
}
