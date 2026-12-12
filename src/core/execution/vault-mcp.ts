import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { VaultError } from "./vault-delivery.js";

interface Session { owner: string; upstream: string; lastUsed: number }
const MAX_SESSIONS = 512;
const IDLE_MS = 60 * 60 * 1000;

// 一个 worker 内可以并行运行多份客户端。每次初始化分配独立句柄，
// 上游会话 ID 只留在控制面，绑定具体运行环境、凭据版本和请求地址。
export class VaultMcpSessions {
  private readonly sessions = new Map<string, Session>();

  begin(req: Pick<IncomingMessage, "headers">, headers: Record<string, string>, ticket: string, revision: string, target: URL) {
    const version = req.headers["mcp-protocol-version"];
    if (version !== undefined) {
      if (typeof version !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(version)) throw new VaultError("MCP 协议版本无效");
      headers["mcp-protocol-version"] = version;
    }
    const owner = createHash("sha256").update(JSON.stringify([ticket, revision, target.href])).digest("hex");
    const handle = req.headers["mcp-session-id"];
    if (handle !== undefined) {
      const session = typeof handle === "string" && this.sessions.get(handle);
      if (!session || session.owner !== owner || Date.now() - session.lastUsed >= IDLE_MS) {
        throw new VaultError("MCP 会话无效或已过期", 404);
      }
      headers["mcp-session-id"] = session.upstream;
    }

    return (status: number, upstream: string | string[] | undefined): string | undefined => {
      // 同一会话并发返回时，旧响应不能恢复已失效的会话或覆盖新 ID。
      if (handle && this.sessions.get(handle)?.upstream !== headers["mcp-session-id"]) return;
      if (handle && status === 404) this.sessions.delete(handle);
      if (status < 200 || status >= 300) return;
      // 有些服务只在 initialize 返回会话头。后续成功请求仍需延长会话。
      const id = upstream ?? headers["mcp-session-id"];
      if (id === undefined) return;
      if (typeof id !== "string" || !/^[!-~]{1,1024}$/.test(id)) throw new VaultError("上游 MCP 会话格式无效", 502);
      const key = handle ?? randomUUID();
      this.sessions.delete(key);
      if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
      this.sessions.set(key, { owner, upstream: id, lastUsed: Date.now() });
      return upstream === undefined ? undefined : key;
    };
  }
}
