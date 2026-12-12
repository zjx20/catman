import { randomUUID } from "node:crypto";
import { VaultError, type VaultStore, type VaultSecret } from "./vault-store.js";

// OAuth 记录使用独立用途。通用的 env/HTTP 接口不能领取或覆盖这份记录。
const name = "agentmail";
const delivery = { kind: "http", upstream: "https://api.agent.qq.com/v1", inject: "bearer" } as const;
const userAgent = "agently-cli/1.0.18 (linux/amd64)";
interface Account {
  id: string;
  access: string;
  refresh: string;
  app: string;
  expires: number;
}

function token(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9+_~./=:-]{1,8192}$/.test(value)) throw new VaultError("邮箱 OAuth 凭据格式无效");
  return value;
}

function expires(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 8.64e15) throw new VaultError("邮箱凭据有效期无效");
  return value;
}

async function renew(account: Account): Promise<Account> {
  try {
    const response = await fetch("https://auth.agent.qq.com/oauth/token", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: { "user-agent": userAgent, accept: "application/json" },
      body: new URLSearchParams({ client_id: account.app, grant_type: "refresh_token", refresh_token: account.refresh }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error();
    }
    const result = await response.json() as Record<string, unknown>;
    const data = (result.data ?? result) as Record<string, unknown>;
    const seconds = Number(data.expires_in ?? data.expiresIn);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error();
    return {
      ...account, access: token(data.access_token ?? data.accessToken ?? data.token),
      refresh: token(data.refresh_token ?? data.refreshToken ?? account.refresh),
      expires: expires(Date.now() + seconds * 1000),
    };
  } catch { throw new VaultError("邮箱续期失败，请检查授权和网络", 502); }
}

export class AgentMailVault {
  // 聊天与 cron 可能同时续期。每人串行读、轮换、保存，发邮件和长轮询不持锁。
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly store: VaultStore) {}

  private async serial<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pending.get(owner);
    let unlock!: () => void;
    const wait = new Promise<void>(resolve => { unlock = resolve; });
    this.pending.set(owner, wait);
    try { await prev; return await fn(); }
    finally {
      unlock();
      if (this.pending.get(owner) === wait) this.pending.delete(owner);
    }
  }

  private async read(owner: string) {
    const record = this.store.metadata(owner, name, name);
    if (!record) return;
    const secret = await this.store.decrypt(owner, record, name);
    return { revision: record.revision, account: JSON.parse(secret.value) as Account };
  }

  private async save(owner: string, account: Account, replace: boolean) {
    await this.store.save(owner, name, delivery, JSON.stringify(account), replace, name);
    return this.store.metadata(owner, name, name)!.revision;
  }

  private view(account: Account, revision: string) {
    return { logged_in: true, account: account.id, expires_at: account.expires, revision };
  }

  async manage(owner: string, input: unknown, chat: boolean, check: () => void) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new VaultError("邮箱参数无效");
    const obj = input as Record<string, unknown>;
    const fields = obj.action === "import" ? ["action", "access_token", "refresh_token", "app_id", "expires_at"]
      : obj.action === "status" ? ["action"] : ["action", "account", "revision"];
    if (Object.keys(obj).some(k => !fields.includes(k))) throw new VaultError("邮箱参数无效");
    if (!chat && obj.action !== "status" && obj.action !== "refresh") throw new VaultError("请在本人聊天中管理邮箱", 403);
    return this.serial(owner, async () => {
      const current = await this.read(owner);
      check();
      if (obj.action === "status") return current ? this.view(current.account, current.revision) : { logged_in: false };
      if (obj.action === "import") {
        if (current) throw new VaultError("已有邮箱授权，不可覆盖", 409);
        const account = { id: randomUUID(), access: token(obj.access_token), refresh: token(obj.refresh_token),
          app: token(obj.app_id), expires: expires(obj.expires_at) };
        const revision = await this.save(owner, account, false);
        const saved = await this.read(owner);
        if (saved?.revision !== revision || saved.account.id !== account.id) throw new VaultError("邮箱凭据回读失败", 503);
        return this.view(account, revision);
      }
      if (!current || current.account.id !== obj.account) throw new VaultError("邮箱授权已变更", 409);
      if (obj.action === "logout" && current.revision === obj.revision) {
        this.store.removeAgentMail(owner, current.revision);
        return { logged_in: false };
      }
      if (obj.action !== "refresh" || typeof obj.revision !== "string") throw new VaultError("邮箱操作或版本无效");
      // 另一条命令已完成续期时复用新版本，避免重复消耗 refresh_token。
      if (current.revision !== obj.revision) return this.view(current.account, current.revision);
      const next = await renew(current.account);
      return this.view(next, await this.save(owner, next, true));
    });
  }

  async access(owner: string, id: string | undefined, check: () => void): Promise<VaultSecret> {
    return this.serial(owner, async () => {
      const current = await this.read(owner);
      check();
      if (!current || current.account.id !== id) throw new VaultError("请确认当前邮箱授权", 409);
      let { account, revision } = current;
      if (account.expires <= Date.now() + 60_000) {
        account = await renew(account);
        revision = await this.save(owner, account, true);
      }
      return { name, delivery, revision, value: account.access };
    });
  }

  validate(owner: string, revision: string) {
    if (this.store.metadata(owner, name, name)?.revision !== revision) throw new VaultError("邮箱凭据已变更，请重新请求", 409);
  }
}
