import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { readFile } from "node:fs/promises";
import { EnvHttpProxyAgent, request, upgrade } from "undici";
import type { QuotaWindow } from "../quota.js";

const CODEX_PAT_PREFIX = "/api/runtime/codex-pat";
export const CODEX_AUTH_PATH = `${CODEX_PAT_PREFIX}/auth`;
export const CODEX_ACCOUNT_PATH = `${CODEX_PAT_PREFIX}/account/backend-api`;
export const CODEX_MODEL_PATH = `${CODEX_PAT_PREFIX}/model/backend-api/codex`;
export const CODEX_WHOAMI = "/v1/user-auth-credential/whoami";

const endpoints = {
  auth: "https://auth.openai.com/api/accounts",
  account: "https://chatgpt.com/backend-api",
  model: "https://chatgpt.com/backend-api/codex",
};
const usagePath = "/wham/usage";
const accountReads = new Set(["/wham/config/bundle", "/wham/accounts/check", "/wham/settings/user", usagePath]);
const hopByHop = new Set([
  "connection", "transfer-encoding", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "upgrade",
]);
const requestFieldsOwnedByBroker = new Set([
  "host", "content-length", "expect", "authorization", "cookie", "x-api-key", "x-goog-api-key",
  "openai-organization", "openai-project", "x-openai-actor-authorization", "x-openai-account-routing-override", "x-openai-fedramp",
]);
const responseFieldsOwnedByBroker = new Set(["authorization", "set-cookie"]);
type HttpHeaders = Record<string, string | string[] | undefined>;

function relayHeaders(headers: HttpHeaders, excluded: ReadonlySet<string>): Record<string, string | string[]> {
  const connectionFields = new Set([headers.connection].flat().join(",").toLowerCase().split(",").map(field => field.trim()));
  const outgoing: Record<string, string | string[]> = Object.create(null);
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || hopByHop.has(name) || connectionFields.has(name) || excluded.has(name) || name.startsWith("x-catman-")) continue;
    outgoing[name] = value;
  }
  return outgoing;
}

export function codexCapability(runtimeToken: string): string {
  return `at-${runtimeToken}`;
}

export function isCodexPat(pat: string | undefined): pat is string {
  return pat !== undefined && /^at-[!-~]+$/.test(pat);
}

export function isCodexBrokerPath(path: string): boolean {
  return path.startsWith(CODEX_PAT_PREFIX + "/");
}

function sendError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: { message } }));
}

class CodexBrokerError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function rejectUpgrade(socket: Duplex, status = 502): void {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function authHeaders(req: IncomingMessage, pat: string, accountId?: string): Record<string, string | string[]> {
  const headers = relayHeaders(req.headers, requestFieldsOwnedByBroker);
  if (accountId === undefined) delete headers["chatgpt-account-id"];
  else if (req.headers["chatgpt-account-id"] !== undefined && req.headers["chatgpt-account-id"] !== accountId) {
    throw new CodexBrokerError(403, "Codex 工作区与控制面凭据不匹配");
  }
  headers.authorization = `Bearer ${pat}`;
  return headers;
}

export interface CodexBrokerOptions {
  authorize(capability: string): boolean;
  pat?: () => string | undefined;
  upstream?: typeof endpoints;
  modelCatalogPath?: string;
}

interface CodexRateLimitWindow {
  used_percent?: unknown;
  limit_window_seconds?: unknown;
  reset_at?: unknown;
}

interface CodexRateLimit {
  primary_window?: CodexRateLimitWindow | null;
  secondary_window?: CodexRateLimitWindow | null;
}

function appendQuotaWindows(windows: QuotaWindow[], rateLimit?: CodexRateLimit | null, name?: string): void {
  for (const window of [rateLimit?.primary_window, rateLimit?.secondary_window]) {
    if (!window) continue;
    const { used_percent: percent, limit_window_seconds: seconds, reset_at: reset } = window;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 ||
        typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0 ||
        typeof reset !== "number" || !Number.isSafeInteger(reset) || reset <= 0 || reset > 8.64e12 || seconds > reset) continue;
    windows.push({ ...(name ? { name } : {}), startAt: (reset - seconds) * 1000, endAt: reset * 1000, usedRatio: percent / 100 });
  }
}

/** Only the control plane accepts a Codex PAT. The client authenticates with its runtime capability. */
export class CodexBroker {
  private readonly dispatcher = new EnvHttpProxyAgent({
    noProxy: ["localhost", "127.0.0.1", process.env.NO_PROXY ?? process.env.no_proxy ?? ""].join(","),
  });
  private readonly sockets = new Set<Duplex>();
  private identity?: { pat: string; validUntil: number; pending: Promise<string> };
  private readonly upstream: typeof endpoints;
  constructor(private readonly opts: CodexBrokerOptions) {
    this.upstream = opts.upstream ?? endpoints;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await this.dispatcher.destroy();
  }

  private authorize(req: IncomingMessage): string {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !this.opts.authorize(token)) {
      throw new CodexBrokerError(401, "需要有效的 Codex 执行身份");
    }
    return this.readPat();
  }

  private readPat(): string {
    const pat = (this.opts.pat ? this.opts.pat() : process.env.CATMAN_CODEX_PAT)?.trim();
    if (!isCodexPat(pat)) throw new CodexBrokerError(503, "控制面未配置有效的 CATMAN_CODEX_PAT");
    return pat;
  }

  /** 控制面查询使用同一个 PAT 及其工作区。查询与 worker 生命周期无关。 */
  async getQuotaWindows(signal: AbortSignal): Promise<QuotaWindow[]> {
    signal.throwIfAborted();
    const pat = this.readPat();
    const accountId = await this.accountIdentity(pat);
    signal.throwIfAborted();
    const response = await request(this.upstream.account + usagePath, {
      dispatcher: this.dispatcher, signal,
      headers: {
        authorization: `Bearer ${pat}`, "chatgpt-account-id": accountId,
        accept: "application/json", "accept-encoding": "identity",
      },
    });
    if (response.statusCode !== 200) {
      await response.body.dump();
      throw new CodexBrokerError(502, "无法读取 Codex 订阅额度");
    }
    const usage = await response.body.json() as {
      rate_limit?: CodexRateLimit | null;
      additional_rate_limits?: Array<{ rate_limit?: CodexRateLimit | null; limit_name?: unknown; metered_feature?: unknown } | null>;
    } | null;
    const windows: QuotaWindow[] = [];
    appendQuotaWindows(windows, usage?.rate_limit);
    if (Array.isArray(usage?.additional_rate_limits)) {
      for (const limit of usage.additional_rate_limits) {
        const name = typeof limit?.limit_name === "string" && limit.limit_name.trim()
          ? limit.limit_name : typeof limit?.metered_feature === "string" ? limit.metered_feature : undefined;
        appendQuotaWindows(windows, limit?.rate_limit, name);
      }
    }
    return windows;
  }

  private accountIdentity(pat: string): Promise<string> {
    if (this.identity?.pat === pat && this.identity.validUntil > Date.now()) return this.identity.pending;
    const pending = (async () => {
      const response = await request(this.upstream.auth + CODEX_WHOAMI, {
        dispatcher: this.dispatcher,
        // Keep the CLI's whoami HTTP exchange transparent, including content encoding.
        headers: { authorization: `Bearer ${pat}`, accept: "application/json", "accept-encoding": "identity" },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.statusCode !== 200) {
        await response.body.dump();
        const status = response.statusCode;
        throw new CodexBrokerError(status === 401 || status === 403 || status === 429 ? status : 502, `Codex 身份验证失败（上游 ${status}）`);
      }
      const identity = await response.body.json() as { chatgpt_account_id?: unknown } | null;
      const accountId = identity?.chatgpt_account_id;
      if (typeof accountId !== "string" || !accountId || /[^\x21-\x7e]/.test(accountId)) {
        throw new CodexBrokerError(502, "Codex 身份响应缺少有效工作区");
      }
      return accountId;
    })();
    this.identity = { pat, pending, validUntil: Date.now() + 5 * 60_000 };
    void pending.catch(() => {
      if (this.identity?.pending === pending) delete this.identity;
    });
    return pending;
  }

  private async readCatalog(): Promise<unknown | undefined> {
    if (!this.opts.modelCatalogPath) return undefined;
    let raw: string;
    try { raw = await readFile(this.opts.modelCatalogPath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new CodexBrokerError(502, "无法读取 Codex 模型目录");
    }
    try {
      const catalog = JSON.parse(raw) as { models?: unknown[] };
      if (!Array.isArray(catalog?.models) || !catalog.models.length) throw new Error();
      return catalog;
    } catch {
      throw new CodexBrokerError(502, "Codex 模型目录须包含原生 models 数组");
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL, modelListener: boolean): Promise<void> {
    const path = url.pathname;
    const abort = new AbortController();
    res.once("close", () => { if (!res.writableEnded) abort.abort(); });
    try {
      const pat = this.authorize(req);
      const identify = !modelListener && req.method === "GET" && path === CODEX_AUTH_PATH + CODEX_WHOAMI;
      let target: string;
      if (identify) {
        target = this.upstream.auth + CODEX_WHOAMI;
      } else if (modelListener) {
        const suffix = path.slice(CODEX_MODEL_PATH.length);
        if (!path.startsWith(CODEX_MODEL_PATH + "/") ||
            !(req.method === "GET" && suffix === "/models" ||
              req.method === "POST" && ["/responses", "/responses/compact"].includes(suffix))) {
          throw new CodexBrokerError(404, "没有这个 Codex 模型接口");
        }
        target = this.upstream.model + suffix;
      } else {
        const suffix = path.slice(CODEX_ACCOUNT_PATH.length);
        if (!path.startsWith(CODEX_ACCOUNT_PATH + "/") || req.method !== "GET" || !accountReads.has(suffix)) {
          throw new CodexBrokerError(404, "没有这个 Codex 账号接口");
        }
        target = this.upstream.account + suffix;
      }
      const accountId = !identify && req.headers["chatgpt-account-id"] ? await this.accountIdentity(pat) : undefined;
      const headers = authHeaders(req, pat, accountId);
      if (modelListener && req.method === "GET") {
        const catalog = await this.readCatalog();
        if (catalog) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(catalog));
          return;
        }
      }
      // Bound the compressed request size and preserve the bytes and content encoding.
      const chunks: Buffer[] = [];
      let length = 0;
      if (req.method === "POST") {
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 16 * 1024 * 1024) throw new CodexBrokerError(413, "Codex 请求体过大");
          chunks.push(chunk as Buffer);
        }
      }
      const response = await request(target + url.search, {
        dispatcher: this.dispatcher, method: req.method, headers, signal: abort.signal,
        body: req.method === "POST" ? Buffer.concat(chunks, length) : undefined,
        headersTimeout: 45_000, bodyTimeout: 120_000,
      });
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        await response.body.dump();
        throw new CodexBrokerError(502, "Codex 上游返回重定向");
      }
      const outgoing = relayHeaders(response.headers, responseFieldsOwnedByBroker);
      if (identify && this.identity?.pat === pat && (response.statusCode === 401 || response.statusCode === 403)) delete this.identity;
      res.writeHead(response.statusCode, outgoing);
      response.body.once("error", error => res.destroy(error));
      response.body.pipe(res);
    } catch (error) {
      if (!abort.signal.aborted) {
        if (res.headersSent) res.destroy();
        else if (error instanceof CodexBrokerError) sendError(res, error.status, error.message);
        else sendError(res, 502, "无法连接 Codex 上游");
      }
    }
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): Promise<void> {
    this.sockets.add(socket);
    const abort = new AbortController();
    socket.once("close", () => { this.sockets.delete(socket); abort.abort(); });
    socket.once("error", () => socket.destroy());
    let upstreamSocket: Duplex | undefined;
    try {
      if (req.method !== "GET" || url.pathname !== CODEX_MODEL_PATH + "/responses" || req.headers.upgrade?.toLowerCase() !== "websocket") {
        return rejectUpgrade(socket, 404);
      }
      const pat = this.authorize(req);
      const accountId = req.headers["chatgpt-account-id"] ? await this.accountIdentity(pat) : undefined;
      const { headers, socket: upstream } = await upgrade(this.upstream.model + "/responses" + url.search, {
        dispatcher: this.dispatcher,
        protocol: "websocket",
        headers: authHeaders(req, pat, accountId),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
      });
      upstreamSocket = upstream;
      if (socket.destroyed) return void upstream.destroy();
      const response = ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade"];
      const outgoing = relayHeaders(headers, responseFieldsOwnedByBroker);
      delete outgoing["content-length"];
      for (const [name, value] of Object.entries(outgoing)) {
        for (const item of Array.isArray(value) ? value : [value]) response.push(`${name}: ${item}`);
      }
      socket.write(response.join("\r\n") + "\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => socket.destroy());
      upstream.once("error", () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
    } catch (error) {
      upstreamSocket?.destroy();
      rejectUpgrade(socket, error instanceof CodexBrokerError ? error.status : 502);
    }
  }
}
