import { modelRequest } from "./turn-diagnostics.js";
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Agent, EnvHttpProxyAgent, ProxyAgent, request, type Dispatcher } from "undici";
import { VaultMcpSessions } from "./vault-mcp.js";
import { checkPersonalUpstream, publicUpstreamAgent } from "./vault-http.js";
import { jsonValues, VaultError, type HttpDelivery, type VaultSecret } from "./vault-store.js";
import { dirname, join } from "node:path";
import { writeJsonFileAtomic } from "../file-store.js";
import type { RuntimeManager, RuntimeRecord } from "./runtime.js";
import { delegated, parentHome, type Delegation } from "../mcp/delegation.js";
import { readExecutionState, readTenantFile } from "./contexts.js";
import { CodexBroker, type CodexBrokerOptions } from "./codex-broker.js";

export interface SharedEndpoint { url: string; headers?: Record<string, string>; adminOnly?: boolean; methods?: string[] }
export interface SharedTools { mcp: Record<string, SharedEndpoint>; services: Record<string, SharedEndpoint> }
export interface CapabilityBrokerOptions {
  // 仅委派使用。已有具名配置（包括 adminOnly）优先。
  delegateServices?: Record<string,SharedEndpoint>;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  codexUpstream?: CodexBrokerOptions["upstream"];
}

export const DEFAULT_BROKER_HEADERS_TIMEOUT_MS = 45_000;
export const DEFAULT_BROKER_BODY_TIMEOUT_MS = 120_000;

export class BrokerUpstreamError extends Error {
  constructor(
    readonly status: 502 | 504,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "BrokerUpstreamError";
  }
}

function classifyUpstreamError(error: unknown): BrokerUpstreamError {
  const err = error as { code?: unknown; name?: unknown; message?: unknown } | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const name = typeof err?.name === "string" ? err.name : "";
  const detail = error instanceof Error ? `${name || "Error"}: ${error.message}` : String(error);
  const isTimeout =
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "ETIMEDOUT" ||
    /TimeoutError$/i.test(name);
  return new BrokerUpstreamError(isTimeout ? 504 : 502, detail, error);
}

interface VaultForward {
  signal?: AbortSignal;
  validate: () => void;
  jsonSecret?: Record<string,string>;
  mcp?: ReturnType<VaultMcpSessions["begin"]>;
  timeoutMs?: number;
}

const NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const VAULT_REQUEST_HEADERS = [
  "content-type", "accept", "user-agent", "anthropic-version", "anthropic-beta", "idempotency-key",
  "x-engine", "x-no-cache", "x-archive-sha256",
];
const VAULT_RESPONSE_HEADERS = new Set([
  "content-type", "content-encoding", "content-length", "retry-after",
  "x-browser-ms-used", "x-archive-sha256", "x-archive-bytes",
]);

// JSON 注入只处理小型单对象。重建请求体，避免字符串替换、重复字段和解析错误泄露密钥。
function injectJson(body: Buffer, values: Record<string,string>): Buffer {
  try {
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(values).some(field => Object.hasOwn(data, field))) throw new Error();
    return Buffer.from(JSON.stringify({ ...data, ...values }));
  } catch { throw new VaultError("需要 UTF-8 JSON 对象，且不能提交由保险箱注入的字段"); }
}

// 公众号业务调用只能选择脚本已使用的固定接口，不能传入任意路径、上游或代理。
const wechatRoot = "https://api.weixin.qq.com/cgi-bin/";
const wechatActions = new Set(["material/add_material?type=image", "material/batchget_material", "media/uploadimg",
  "draft/add", "draft/update", "draft/get", "draft/batchget"]);
export function wechatPair(name: string, delivery: HttpDelivery) {
  return name === "wechat-article" && delivery.upstream === wechatRoot + "stable_token" &&
    (delivery.inject === "json-proxy" || delivery.inject === "json") &&
    delivery.fields?.map(f => f.name).sort().join(",") === "appid,secret";
}

/** Secrets stay in the control plane. A worker gets permission to invoke a named service. */
export class CapabilityBroker {
  readonly codex: CodexBroker;
  private tools: SharedTools;
  private readonly vaultMcp = new VaultMcpSessions();
  private readonly sessions = new Map<string, string>();
  private readonly dispatcher = new EnvHttpProxyAgent({ noProxy: ["localhost", "127.0.0.1", process.env.NO_PROXY ?? process.env.no_proxy ?? ""].join(",") });
  private readonly outboundProxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY;
  private fixedDispatcher?: ProxyAgent;
  private readonly publicDispatcher = publicUpstreamAgent();
  private readonly serviceDispatcher = new Agent();
  private readonly headersTimeoutMs: number;
  private readonly bodyTimeoutMs: number;
  constructor(
    private readonly path: string,
    private readonly runtimes: RuntimeManager,
    private readonly isAdmin: (userKey: string) => boolean,
    private readonly opts?: CapabilityBrokerOptions,
  ) {
    this.tools = readExecutionState<SharedTools>(path, { mcp: {}, services: {} });
    this.validate(this.tools);
    if (opts?.delegateServices) this.validate({mcp:{}, services:opts.delegateServices});
    this.headersTimeoutMs = opts?.headersTimeoutMs ?? DEFAULT_BROKER_HEADERS_TIMEOUT_MS;
    this.bodyTimeoutMs = opts?.bodyTimeoutMs ?? DEFAULT_BROKER_BODY_TIMEOUT_MS;
    this.codex = new CodexBroker({
      authorize: token => /^at-[a-f0-9]{64}$/.test(token) && this.runtimes.resolve(token.slice(3))?.harness === "codex",
      modelCatalogPath: join(dirname(path), "codex-models.json"),
      ...(opts?.codexUpstream ? { upstream: opts.codexUpstream } : {}),
    });
  }
  configure(value: SharedTools): void { this.validate(value); writeJsonFileAtomic(this.path, value, 0o600); this.tools = structuredClone(value); }
  async close(): Promise<void> { await Promise.all([this.dispatcher.close(), this.fixedDispatcher?.close(), this.publicDispatcher.close(), this.serviceDispatcher.close(), this.codex.close()]); }
  describe() {
    const redact = (map: Record<string, SharedEndpoint>) => Object.fromEntries(Object.entries(map).map(([name, endpoint]) => [name, {
      url: endpoint.url, adminOnly: endpoint.adminOnly ?? false, methods: endpoint.methods,
      headerNames: Object.keys(endpoint.headers ?? {}),
    }]));
    return { mcp: redact(this.tools.mcp), services: redact(this.tools.services) };
  }
  private service(name: string, delegate: boolean) {
    if (Object.hasOwn(this.tools.services,name)) return this.tools.services[name];
    if (delegate && this.opts?.delegateServices && Object.hasOwn(this.opts.delegateServices,name)) return this.opts.delegateServices[name];
  }

  // 对外只给逻辑名称。端点或方法改变后，旧的授权摘要无法再匹配。
  delegatedVersion(parent: string, id: string): string | undefined {
    const [kind,name] = id.split(":");
    if (!name || !NAME.test(name)) return;
    const e = kind === "service" ? this.service(name,true) :
      kind === "mcp" && Object.hasOwn(this.tools.mcp,name) ? this.tools.mcp[name] :
      kind === "personal" ? this.personal({parent,grants:[id]},name) : undefined;
    if (!e || e.adminOnly || new URL(e.url).origin === process.env.CATMAN_MCP_ORIGIN) return;
    return createHash("sha256").update(JSON.stringify([e.url,e.methods,Object.keys(e.headers ?? {}).sort()])).digest("hex");
  }
  mcpServers(r: RuntimeRecord, apiBase: string) {
    const d = delegated(r.userKey) ? this.runtimes.delegation(r) : undefined;
    const common = Object.fromEntries(Object.entries(this.tools.mcp).filter(([name, e]) => d ?
      !e.adminOnly && d.grants.includes("mcp:" + name) : !e.adminOnly || this.isAdmin(r.userKey)).map(([name]) => [name, {
      type: "http" as const, url: `${apiBase}/api/runtime/mcp/${name}`, headers: { "X-Catman-Runtime": r.token },
    }]));
    if (d) for (const grant of d.grants) {
      if (!grant.startsWith("personal:")) continue;
      const name = grant.slice(9);
      this.personal(d, name);
      common["delegated_" + name] = { type: "http", url: apiBase + "/api/runtime/personal/" + name, headers: { "X-Catman-Runtime": r.token } };
    }
    return common;
  }
  // 只允许父用户已配置的远程 HTTPS MCP。配置和原始鉴权头不下发给子用户。
  private personal(d: Delegation, name: string): SharedEndpoint {
    const home = parentHome(this.runtimes.config.dataDir, d);
    const map = JSON.parse(readTenantFile(home, "mcp.json") ?? "{}");
    const entry = map?.[name];
    if (!NAME.test(name) || !Object.hasOwn(map, name) || entry?.type !== "http") throw new Error("仅支持授权的远程 MCP");
    const endpoint = { url: entry.url, headers: entry.headers };
    this.validate({ mcp: { [name]: endpoint }, services: {} });
    const target = new URL(endpoint.url);
    checkPersonalUpstream(target);
    if (target.origin === process.env.CATMAN_MCP_ORIGIN) throw new Error("禁止递归委派");
    return endpoint;
  }
  private validate(value: SharedTools): void {
    if (!value || typeof value !== "object" || !value.mcp || !value.services) throw new Error("公共能力配置必须包含 mcp 和 services");
    for (const map of [value.mcp, value.services]) {
      for (const [name, e] of Object.entries(map)) {
        if (!NAME.test(name) || !e || typeof e.url !== "string") throw new Error("公共能力名称或 URL 无效");
        const url = new URL(e.url);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error("公共能力必须使用 HTTP(S) URL，凭据放 headers，URL 不含查询参数");
        if (e.headers && Object.entries(e.headers).some(([k, v]) => !/^[a-zA-Z0-9-]+$/.test(k) || typeof v !== "string" || /[\r\n]/.test(v))) throw new Error("公共能力 headers 无效");
        if (e.methods && (!Array.isArray(e.methods) || e.methods.some(m => !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(m)))) throw new Error("methods 无效");
      }
    }
  }
  async proxy(req: IncomingMessage, res: ServerResponse, r: RuntimeRecord, path: string): Promise<void> {
    const d = delegated(r.userKey) ? this.runtimes.delegation(r) : undefined;
    const rest = path.slice("/api/runtime/".length).split("/");
    const kind = rest.shift();
    let target: URL; let credentialHeaders: Record<string, string> = {}; let sessionKey: string | undefined;
    let binding: string | undefined;
    let modelProvider: "anthropic" | "gemini" | "openai" | undefined;
    if (kind === "model") {
      if (rest[0] === "anthropic" || rest[0] === "gemini" || rest[0] === "openai") {
        modelProvider = rest.shift() as "anthropic" | "gemini" | "openai";
      } else if (rest[0] === "v1beta") {
        modelProvider = "gemini";
      } else {
        modelProvider = "anthropic";
      }
      const suffix = rest.join("/");
      if (modelProvider === "anthropic") {
        const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
        if (!/^v1\/(messages|models)(\/count_tokens)?$/.test(suffix)) throw new Error("模型接口未授权");
        target = new URL(`${base}/${suffix}`);
        if (process.env.ANTHROPIC_API_KEY) credentialHeaders["x-api-key"] = process.env.ANTHROPIC_API_KEY;
        else {
          const token = process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN;
          if (!token) throw new Error("控制面未配置模型凭据");
          credentialHeaders.authorization = `Bearer ${token}`;
        }
      } else if (modelProvider === "gemini") {
        const base = (process.env.GOOGLE_GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
        if (!/^v1(beta)?\/models(\/[A-Za-z0-9._-]+(:(generateContent|streamGenerateContent|countTokens|batchGenerateContent))?)?$/.test(suffix)) {
          throw new Error("模型接口未授权");
        }
        target = new URL(`${base}/${suffix}`);
        const key = process.env.GEMINI_API_KEY;
        if (!key) throw new Error("控制面未配置 GEMINI_API_KEY 模型凭据");
        credentialHeaders["x-goog-api-key"] = key;
      } else {
        const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com").replace(/\/$/, "");
        if (!/^v1\/(responses|chat\/completions|models(\/[A-Za-z0-9._-]+)?)$/.test(suffix)) {
          throw new Error("模型接口未授权");
        }
        target = new URL(`${base}/${suffix}`);
        const key = process.env.OPENAI_API_KEY;
        if (!key) throw new Error("控制面未配置 OPENAI_API_KEY 模型凭据");
        credentialHeaders.authorization = `Bearer ${key}`;
      }
    } else {
      const name = rest.shift() ?? "";
      binding = (kind === "services" ? "service" : kind) + ":" + name;
      if (d && (!d.grants.includes(binding) || !NAME.test(name))) throw new Error("未委派该服务");
      if (kind === "personal" && (!d || rest.length)) throw new Error("个人服务未授权");
      const endpoint = kind === "personal" ? this.personal(d!, name) : kind === "mcp" ? this.tools.mcp[name] : kind === "services" ? this.service(name,!!d) : undefined;
      if (!endpoint || (endpoint.adminOnly && (d || !this.isAdmin(r.userKey)))) throw new Error("公共能力未授权");
      if (endpoint.methods && !endpoint.methods.includes(req.method ?? "GET")) throw new Error("此方法未授权");
      // Paths cannot change the pinned upstream origin or escape its configured base path.
      const suffix = rest.join("/");
      if (suffix.includes("..") || /%2e|%2f|%5c|\\/i.test(suffix)) throw new Error("公共能力路径无效");
      target = new URL(endpoint.url.replace(/\/$/, "") + (suffix ? `/${suffix}` : ""));
      credentialHeaders = endpoint.headers ?? {};
      if (d && target.origin === process.env.CATMAN_MCP_ORIGIN) throw new Error("禁止递归委派");
      if (kind === "personal") sessionKey = r.container + ":personal:" + name;
      if (kind === "mcp") sessionKey = `${r.container}:${name}`;
    }
    const incomingUrl = new URL(req.url!, "http://localhost");
    for (const [key, value] of incomingUrl.searchParams) {
      // Gemini SDK 可能通过 ?key=<runtime.token> 传递客户端凭据；剥离它以免泄露运行时令牌或覆盖真实 x-goog-api-key。
      if (kind === "model" && key.toLowerCase() === "key") continue;
      target.searchParams.append(key, value);
    }
    const headers: Record<string, string | string[]> = {};
    const allowed = new Set(["content-type", "accept", "user-agent", "x-app", "anthropic-version", "anthropic-beta", "x-goog-api-client", "mcp-protocol-version", "last-event-id"]);
    for (const [key, value] of Object.entries(req.headers)) if (allowed.has(key) && value) headers[key] = value;
    Object.assign(headers, credentialHeaders);
    if (modelProvider === "anthropic" && !process.env.ANTHROPIC_API_KEY && process.env.CLAUDE_CODE_OAUTH_TOKEN && !String(headers["anthropic-beta"] ?? "").includes("oauth-2025-04-20")) {
      headers["anthropic-beta"] = [headers["anthropic-beta"], "oauth-2025-04-20"].filter(Boolean).join(",");
    }
    if (sessionKey && this.sessions.has(sessionKey)) headers["mcp-session-id"] = this.sessions.get(sessionKey)!;
    const dispatcher = kind === "personal" ? this.publicDispatcher :
      kind === "services" && d && !target.hostname.includes(".") ? this.serviceDispatcher : this.dispatcher;
    await this.forward(req, res, target, headers, dispatcher, sessionKey,
      d && binding ? { validate: () => {
        const current = this.runtimes.delegation(r);
        if (!binding || !current?.grants.includes(binding)) throw Error("委派已失效");
        const version = this.delegatedVersion(current.parent,binding);
        if (!version || current.bindings?.[binding] !== version) throw Error("委派目标已变化");
      }, signal: d.signal } : undefined, modelProvider ? { contextId: r.contextId, provider: modelProvider } : undefined);
  }

  async vaultProxy(req: IncomingMessage, res: ServerResponse, url: URL, suffix: string, credential: VaultSecret, trustedNetwork: boolean, validate: () => void, personalTicket?: string, signal?: AbortSignal): Promise<void> {
    const { delivery, value: secret } = credential;
    if (delivery.kind !== "http") throw new VaultError("需要 HTTP 代理凭据");
    if (!["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"].includes(req.method ?? "")) throw new VaultError("请求方法无效", 405);
    const target = new URL(delivery.upstream);
    if (!trustedNetwork) checkPersonalUpstream(target);
    const json = delivery.inject === "json" || delivery.inject === "json-proxy";
    const action = req.headers["x-catman-wechat-action"];
    if (action !== undefined) {
      const token = req.headers["x-catman-wechat-access"];
      if (!personalTicket || !wechatPair(credential.name, delivery) || delivery.inject !== "json-proxy" ||
          req.headers["x-catman-vault-revision"] !== credential.revision || typeof action !== "string" || !wechatActions.has(action) ||
          typeof token !== "string" || !/^[\x21-\x7e]{1,2048}$/.test(token)) throw new VaultError("公众号操作未授权", 403);
      target.href = wechatRoot + action;
      target.searchParams.set("access_token",token);
    }
    if (json) {
      // 固定完整端点，不附加斜杠、子路径或查询参数。
      if (req.method !== "POST") throw new VaultError("JSON 注入仅支持 POST", 405);
      if (suffix || url.search) throw new VaultError("JSON 注入必须使用绑定的固定地址");
      const upload = typeof action === "string" && (action === "media/uploadimg" || action === "material/add_material?type=image");
      if (upload) {
        if (!/^multipart\/form-data;\s*boundary=[a-zA-Z0-9_-]{1,70}$/i.test(req.headers["content-type"] ?? "") || req.headers["content-encoding"])
          throw new VaultError("需要未压缩的图片表单", 415);
      } else if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") || req.headers["content-encoding"]) {
        throw new VaultError("JSON 注入只接受未压缩的 application/json", 415);
      }
    } else {
      target.pathname = target.pathname.replace(/\/$/, "") + "/" + suffix;
      target.search = url.search;
    }
    const headers: Record<string, string> = Object.create(null);
    for (const key of VAULT_REQUEST_HEADERS) {
      const value = req.headers[key];
      if (typeof value === "string") headers[key] = value;
    }
    if (delivery.inject === "query") target.searchParams.set(delivery.field!, secret);
    else if (delivery.inject === "header") headers[delivery.field!] = secret;
    else if (delivery.inject === "bearer") headers.authorization = "Bearer " + secret;
    // Docker 单标签服务名由本机网络解析，避免把内网请求送给外网代理。
    // 非管理员个人绑定始终使用带公网地址检查的 dispatcher。
    let dispatcher: Dispatcher = !trustedNetwork ? this.publicDispatcher
      : /^[a-z0-9][a-z0-9_-]*$/i.test(target.hostname) ? this.serviceDispatcher : this.dispatcher;
    // 只有管理员显式绑定的固定 HTTPS 端点可以忽略 NO_PROXY，调用方不能指定代理。
    if (delivery.inject === "json-proxy") {
      if (!trustedNetwork || target.protocol !== "https:") throw new VaultError("固定出口代理权限无效", 403);
      if (!this.outboundProxy) throw new VaultError("未配置控制面出口代理", 503);
      dispatcher = this.fixedDispatcher ??= new ProxyAgent(this.outboundProxy);
    }
    const vault: VaultForward = { validate, signal };
    if (json && action === undefined) vault.jsonSecret = jsonValues(credential);
    if (personalTicket && delivery.inject === "bearer" && req.method === "POST") {
      if (target.pathname.endsWith("/mcp")) {
        vault.mcp = this.vaultMcp.begin(req, headers, personalTicket, credential.revision, target);
      }
      // 同步生成可能超过默认的响应头超时。仅本次请求生效，不转发控制头。
      const seconds = req.headers["x-catman-vault-timeout"];
      if (seconds !== undefined) {
        if (typeof seconds !== "string" || !/^[1-9]\d{0,2}$/.test(seconds) || Number(seconds) > 600) {
          throw new VaultError("保险箱请求超时须为 1–600 秒");
        }
        vault.timeoutMs = Number(seconds) * 1000;
      }
    }
    await this.forward(req, res, target, headers, dispatcher, undefined, vault);
  }

  private async forward(req: IncomingMessage, res: ServerResponse, target: URL, headers: Record<string, string | string[]>,
    dispatcher: Dispatcher, sessionKey?: string, vault?: VaultForward,
    model?: { contextId: string; provider: string }): Promise<void> {
    const jsonSecret = vault?.jsonSecret;
    let clientDisconnected = false;
    const abort = new AbortController();
    req.once("aborted", () => { clientDisconnected = true; abort.abort(); });
    res.once("close", () => { if (!res.writableEnded) { clientDisconnected = true; abort.abort(); } });
    // 先把请求体读取完（上限 16MiB，覆盖带多张 base64 图片的对话请求）再发往上游。
    // 直接把 IncomingMessage 流作为 body 传给 undici 时，一旦上游 ECONNREFUSED 在流读取前就抛错，
    // 未被消费完的 req 会让 Node HTTP Keep-Alive 连接卡在等待排空请求体上，导致客户端收不到 502 响应。
    let requestBody: Buffer | undefined;
    if (!["GET", "HEAD"].includes(req.method ?? "GET")) {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > (jsonSecret ? 64 * 1024 : 16 * 1024 * 1024)) throw new VaultError("代理请求体过大", 413);
        chunks.push(buf);
      }
      requestBody = Buffer.concat(chunks);
      if (jsonSecret) requestBody = injectJson(requestBody, jsonSecret);
    }
    vault?.validate();
    const trace = model && modelRequest(model.contextId, model.provider);
    let response: Awaited<ReturnType<typeof request>>;
    try {
      response = await request(target, {
        dispatcher,
        method: req.method as "GET",
        headers,
        body: requestBody,
        signal: vault?.signal ? AbortSignal.any([abort.signal,vault.signal]) : abort.signal,
        headersTimeout: vault?.timeoutMs ?? this.headersTimeoutMs,
        bodyTimeout: vault?.timeoutMs ?? this.bodyTimeoutMs,
      });
    } catch (error) {
      const failure = classifyUpstreamError(error);
      trace?.end(clientDisconnected ? "disconnect" : failure.status === 504 ? "timeout" : "request_error");
      if (clientDisconnected) return;
      throw failure;
    }
    trace?.headers(response.statusCode);
    try {
      if (sessionKey && response.statusCode === 404) this.sessions.delete(sessionKey);
      if (sessionKey && typeof response.headers["mcp-session-id"] === "string") this.sessions.set(sessionKey, response.headers["mcp-session-id"]);
      const responseHeaders = Object.fromEntries(Object.entries(response.headers).filter(([k]) => !["set-cookie", "connection", "transfer-encoding", "mcp-session-id"].includes(k)));
      if (vault) {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.statusCode !== 304) {
          response.body.on("error", () => {}).destroy();
          throw new VaultError("上游返回重定向，已停止转发", 502);
        }
        // Serve application data without giving upstream content the dashboard origin's privileges.
        for (const key of Object.keys(responseHeaders)) {
          if (!VAULT_RESPONSE_HEADERS.has(key)) delete responseHeaders[key];
        }
        if (vault.mcp) {
          try {
            vault.validate();
            const handle = vault.mcp(response.statusCode, response.headers["mcp-session-id"]);
            if (handle) responseHeaders["mcp-session-id"] = handle;
          } catch (error) {
            response.body.on("error", () => {}).destroy();
            throw error;
          }
        }
        Object.assign(responseHeaders, { "cache-control": "no-store", "referrer-policy": "no-referrer",
          "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff" });
      }
      res.writeHead(response.statusCode, responseHeaders);
      await new Promise<void>((resolve, reject) => {
        response.body.once("error", reject);
        response.body.once("end", resolve);
        if (trace) response.body.on("data", trace.chunk);
        response.body.pipe(res);
      });
      trace?.end(clientDisconnected ? "disconnect" : "complete");
    } catch (error) {
      trace?.end(clientDisconnected ? "disconnect" : classifyUpstreamError(error).status === 504 ? "timeout" : "stream_error");
      throw error;
    }
  }
}
