import { lookup } from "../core/execution/history-service.js";
import { liveTurns } from "../core/execution/turn-diagnostics.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, openSync, closeSync, copyFileSync, constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { ContextStore } from "../core/execution/contexts.js";
import type { RuntimeManager } from "../core/execution/runtime.js";
import { wechatPair, BrokerUpstreamError, type CapabilityBroker, type SharedTools } from "../core/execution/broker.js";
import { isCodexBrokerPath } from "../core/execution/codex-broker.js";
import type { TurnTokens } from "../core/turn-tokens.js";
import type { VaultReleasePush } from "../core/execution/vault-release-push.js";
import type { VaultService } from "../core/execution/vault.js";
import { checkProxyPath, HTTP_PROXY_ROOT, proxyCaller, proxyTicket } from "../core/execution/vault-http.js";
import { jsonValues, VaultError } from "../core/execution/vault-store.js";
import type { CollaborationManager } from "../core/collaboration/manager.js";
import { CollabError, internal as collabKey } from "../core/collaboration/store.js";
import type { OpsManager } from "../core/execution/ops.js";
import { BUILTIN_ADMIN_USER_KEY } from "../core/identity.js";
import { formatPrepareReport, readPrepareTail } from "../core/prepare-report.js";

const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
const header = (req: IncomingMessage, key: string) => { const h = req.headers[key]; return Array.isArray(h) ? h[0] : h; };
async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw new Error("请求过大"); chunks.push(chunk); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}
import { delegated, type Delegation, writeProject } from "../core/mcp/delegation.js";
function vaultOwner(d: Delegation | undefined, user: string, scope: string, name: string) {
  if (!d) return user;
  if (scope !== "me" || typeof name !== "string" || !d.grants.includes("vault:" + name)) throw new VaultError("未授权的委派凭据", 403);
  return d.parent;
}

function checkVaultVersion(d: Delegation | undefined, name: string, revision: string) {
  if (d && (!revision || d.bindings?.["vault:" + name] !== revision))
    throw new VaultError("委派凭据已变更，请重新授权", 403);
}

export class ExecutionApi {
  private preparing = false;
  private readonly notifyHits = new Map<string, number[]>();
  constructor(readonly opts: { config: Config; contexts: ContextStore; runtimes: RuntimeManager; broker: CapabilityBroker; turns: TurnTokens; collab?: CollaborationManager; ops?: OpsManager; vault?: VaultService; releasePush?: VaultReleasePush | undefined; isAdmin: (userKey: string) => boolean }) {}
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, staticAdmin: boolean): Promise<boolean> {
    const path = url.pathname;
    if (path.startsWith(HTTP_PROXY_ROOT)) {
      res.setHeader("cache-control", "no-store");
      try {
        const { runtime, scope, name, suffix, native } = proxyCaller(req, url, this.opts.runtimes);
        const vault = this.opts.vault;
        if (!vault) throw new VaultError("保险箱未启用", 503);
        const grant = delegated(runtime.userKey) ? this.opts.runtimes.delegation(runtime) : undefined;
        const owner = vaultOwner(grant, runtime.userKey, scope, name);
        const binding = vault.proxyCredential(owner, scope, name);
        checkVaultVersion(grant, name, binding.revision);
        const expected = req.headers["x-catman-vault-revision"];
        if (expected !== undefined && expected !== binding.revision) throw new VaultError("凭据已变更，请重新请求", 409);
        if (native && (native.inject !== binding.delivery.inject || native.field !== binding.delivery.field)) {
          throw new VaultError("票据字段不匹配", 401);
        }
        const secret = await binding.decrypt();
        // 仅允许已批准、绑定版本匹配的管理员固定 HTTPS 出口。不继承管理员的其他内网权限。
        const trustedNetwork = grant
          ? binding.delivery.inject === "json-proxy" && this.opts.isAdmin(owner)
          : scope === "shared" || this.opts.isAdmin(runtime.userKey);
        await this.opts.broker.vaultProxy(req, res, url, suffix, secret, trustedNetwork, () => {
          if (!this.opts.runtimes.resolve(runtime.token)) throw new VaultError("运行环境已回收", 401);
          if (vault.proxyCredential(owner, scope, name).revision !== binding.revision) throw new VaultError("凭据已更新，请重新请求", 409);
          if (grant) checkVaultVersion(this.opts.runtimes.delegation(runtime), name, binding.revision);
          if (scope === "me" && !this.opts.isAdmin(owner) && trustedNetwork) throw new VaultError("代理权限已变更", 403);
        }, scope === "me" ? proxyTicket(runtime, scope, name) : undefined, grant?.signal);
      } catch (error) {
        if (res.headersSent) res.destroy();
        else json(res, error instanceof VaultError || error instanceof BrokerUpstreamError ? error.status : 502,
          { error: error instanceof VaultError ? error.message : "代理上游请求失败" });
      }
      return true;
    }
    if (!path.startsWith("/api/runtime/") && path !== "/api/execution" && !path.startsWith("/api/execution/")) return false;
    if (isCodexBrokerPath(path)) {
      await this.opts.broker.codex.handle(req, res, url, false);
      return true;
    }
    const { runtimes, contexts } = this.opts;
    const modelQueryKey = path.startsWith("/api/runtime/model/") ? (url.searchParams.get("key") ?? undefined) : undefined;
    const token =
      header(req, "x-catman-runtime") ||
      header(req, "x-catman-session") ||
      header(req, "authorization")?.replace(/^Bearer /i, "") ||
      header(req, "x-api-key") ||
      header(req, "x-goog-api-key") ||
      modelQueryKey;
    const runtime = runtimes.resolve(token);
    const principal = runtime?.userKey ?? (token ? this.opts.turns.resolve(token)?.userKey : undefined) ?? (staticAdmin ? BUILTIN_ADMIN_USER_KEY : undefined);
    if (!principal) { json(res, 401, { error: "需要有效的执行身份" }); return true; }
    try {
      const grant = delegated(principal) && runtime ? runtimes.delegation(runtime) : undefined;
      if (collabKey(principal)) {
        const provider = runtime?.harness==="claude" ? "anthropic" : runtime?.harness==="agy" ? "gemini" :
          runtime?.harness==="acp" ? this.opts.config.acpUpstream : "none";
        const route = path.slice("/api/runtime/model/".length).split("/")[0];
        const actual = route==="v1" ? "anthropic" : route==="v1beta" ? "gemini" : route;
        if (!path.startsWith("/api/runtime/model/") || provider==="none" || actual!==provider) {
          json(res,403,{error:"协作成员仅允许对应引擎的模型调用"}); return true;
        }
      }
      if (delegated(principal)) {
        if (!grant || !runtime) { json(res, 403, { error: "委派已结束" }); return true; }
        if (path === "/api/runtime/parent/write" && req.method === "POST") {
          const input = await body(req);
          writeProject(this.opts.config.dataDir, runtimes.delegation(runtime)!, input);
          json(res, 200, { ok: true }); return true;
        }
        if (!/^\/api\/runtime\/(model|mcp|personal|services)\//.test(path) &&
            path !== "/api/runtime/vault/proxy" && !path.startsWith("/api/runtime/vault/oauth/")) {
          json(res, 403, { error: "委派不支持该接口" }); return true;
        }
      }
      if (path.startsWith("/api/runtime/")) {
        if (!runtime) { json(res, 401, { error: "需要有效的运行环境身份" }); return true; }
        if (path==="/api/runtime/history" && req.method==="POST") {
          res.setHeader("cache-control","no-store");
          const active=()=>runtimes.resolve(runtime.token)?.container===runtime.container &&
            contexts.get(runtime.contextId,principal)?.kind==="chat";
          const input=await body(req);
          if (!active()) { json(res,403,{error:"仅普通聊天可检索"});return true; }
          try {
            const text=await lookup(contexts,principal,runtime.contextId,input?.args);
            if (active()) json(res,200,{text});
            else json(res,403,{error:"会话已结束"});
          } catch (err) { json(res,400,{error:err instanceof Error ? err.message:"历史检索失败"}); }
          return true;
        }
        const prefix = "/api/runtime/collab/";
        if (path.startsWith(prefix)) {
          const manager = this.opts.collab;
          if (!manager) { json(res,404,{error:"协作未启用"}); return true; }
          const input = req.method === "POST" ? await body(req) : {};
          if (runtimes.resolve(runtime.token)?.container !== runtime.container ||
            !this.opts.turns.allFor(principal).some(t => t.contextId===runtime.contextId && t.progress.running!==undefined && !t.abort.signal.aborted)) {
            json(res,403,{error:"请从当前主会话的在飞回合调用"}); return true;
          }
          const result = manager.api(runtime,req.method ?? "",path.slice(prefix.length),input,Number(url.searchParams.get("after")));
          json(res,req.method==="POST" ? 202 : 200,result); return true;
        }
        if (path.startsWith("/api/runtime/vault/")) {
          res.setHeader("cache-control", "no-store");
          const vault = this.opts.vault;
          const oauthPath = "/api/runtime/vault/oauth/";
          if (vault && path.startsWith(oauthPath)) {
            const check = () => {
              if (runtimes.resolve(runtime.token)?.contextId !== runtime.contextId) throw new VaultError("运行环境已回收", 401);
            };
            try {
              const { oauth } = vault;
              const owner = grant?.parent ?? runtime.userKey;
              const [name, ...parts] = path.slice(oauthPath.length).split("/");
              if (!name) throw new VaultError("缺少 OAuth 绑定名");
              if (grant && !grant.grants.includes("oauth:" + name)) throw new VaultError("未授权的登录状态", 403);
              const suffix = parts.join("/");
              checkProxyPath(req, suffix);
              if (!parts.length) {
                if (req.method !== "POST") throw new VaultError("请使用 POST 管理 OAuth 绑定", 405);
                const chat = contexts.get(runtime.contextId, owner)?.kind === "chat";
                const input = await body(req);
                if (grant && input?.action !== "status") throw new VaultError("委派不可管理 OAuth 登录", 403);
                const result = await oauth.manage(owner, name, input, chat, check);
                check();
                json(res, 200, result);
              } else {
                const secret = await oauth.access(owner, name, header(req, "x-oauth-account"), check);
                res.setHeader("x-oauth-revision", secret.revision);
                await this.opts.broker.vaultProxy(req, res, url, suffix, secret, false, () => {
                  check();
                  oauth.validate(owner, name, secret.revision);
                });
              }
            } catch (error) {
              if (res.headersSent) res.destroy();
              else if (error instanceof VaultError) json(res, error.status, { error: error.message });
              else if (error instanceof SyntaxError) json(res, 400, { error: "OAuth 请求无效" });
              else json(res, error instanceof BrokerUpstreamError ? error.status : 503, { error: "OAuth 服务暂不可用" });
            }
            return true;
          }
          if (!vault || req.method !== "POST") { json(res, 404, { error: "保险箱接口不可用" }); return true; }
          const scope = { userKey: runtime.userKey, contextId: runtime.contextId };
          const verb = path.slice("/api/runtime/vault/".length);
          try {
            if (verb === "enroll") {
              const input = await body(req);
              if (!runtimes.resolve(runtime.token)) throw new VaultError("运行环境已回收", 401);
              const context = contexts.get(runtime.contextId);
              if (context?.kind !== "chat" || context.userKey !== runtime.userKey) throw new VaultError("请在本人聊天中申请录入链接", 403);
              await vault.sendPrefilledLink(runtime.userKey, input);
              json(res, 200, { sent: true });
              return true;
            }
            if (verb === "proxy") {
              const { scope, name } = await body(req);
              const live = runtimes.delegation(runtime);
              const owner = vaultOwner(live, runtime.userKey, scope, name);
              const binding = vault.proxyCredential(owner, scope, name);
              const { delivery, revision } = binding;
              checkVaultVersion(live, name, revision);
              let account: string | undefined;
              if (scope === "me" && wechatPair(name, delivery)) {
                // 与旧版脚本的草稿回执目录一致。只给账号摘要，不回传任何原值。
                const fields = jsonValues(await binding.decrypt());
                if (!runtimes.resolve(runtime.token) || vault.proxyCredential(owner,scope,name).revision !== revision)
                  throw new VaultError("运行环境或凭据已变更", 409);
                checkVaultVersion(runtimes.delegation(runtime), name, revision);
                account = createHash("sha256").update(fields.appid!).digest("hex").slice(0,16);
              }
              json(res, 200, { ...(account ? { account, revision } : {}), path: HTTP_PROXY_ROOT + scope + "/" + name + "/", ticket: proxyTicket(runtime, scope, name),
                ...(delivery.inject === "json" || delivery.inject === "json-proxy" ? { delivery } : {}) });
              return true;
            }
            if (verb !== "ask" && verb !== "status" && verb !== "use") {
              json(res, 404, { error: "保险箱接口只提供 enroll、ask、status、use、proxy 和 oauth" }); return true;
            }
            const input = await body(req);
            if (verb === "ask") json(res, 200, vault.ask(scope, input));
            else if (verb === "status") json(res, 200, vault.status(scope, input));
            else json(res, 200, await vault.take(scope, input, () => runtimes.resolve(runtime.token)?.contextId === runtime.contextId));
          } catch (error) {
            if (error instanceof VaultError) json(res, error.status, { error: error.message });
            else if (error instanceof SyntaxError) json(res, 400, { error: "保险箱请求无效" });
            else json(res, 503, { error: "保险箱暂不可用，请联系部署管理员" });
          }
          return true;
        }
        if (path.startsWith("/api/runtime/ops/")) {
          if (!this.opts.isAdmin(principal)) { json(res, 403, { error: "运维需要管理员权限" }); return true; }
          const ops = this.opts.ops;
          if (!ops) throw new Error("运维管理不可用");
          if (path === "/api/runtime/ops/request" && req.method === "POST") {
            const input = await body(req);
            if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => k !== "reason") || typeof input.reason !== "string") throw new Error("运维申请只接受 reason；挂载和 Docker 权限由部署指定");
            const record = await ops.request(runtime, input.reason);
            json(res, 200, { id: record.id, description: ops.description(record) }); return true;
          }
          if (path === "/api/runtime/ops/connection" && req.method === "GET") {
            res.setHeader("cache-control", "no-store");
            json(res, 200, await ops.connection(runtime)); return true;
          }
          if (path === "/api/runtime/ops/status" && req.method === "GET") {
            const records = ops.list(principal).filter(r => r.parent === runtime.container);
            json(res, 200, { description: ops.enabled ? records.map(r => ops.description(r)).join("\n\n") || "当前会话没有运维申请。使用 catman-ops request <用途> 申请。" : "部署未启用临时运维环境，需要部署管理员配置 CATMAN_OPS_ENABLED 和挂载清单。" }); return true;
          }
          json(res, 404, { error: "没有这个运维接口；授权和回收使用用户硬指令" }); return true;
        }
        if (/^\/api\/runtime\/(model|mcp|personal|services)\//.test(path)) {
          await this.opts.broker.proxy(req, res, runtime, path); return true;
        }
        const input = await body(req);
        if (req.method !== "POST") throw new Error("只支持 POST");
        if (path === "/api/runtime/events") {
          runtimes.taskEvent(runtime.token, input.task, String(input.tail ?? ""));
          json(res, 200, { ok: true }); return true;
        }
        if (path === "/api/runtime/notify") {
          const text = typeof input.text === "string" ? input.text.trim() : "";
          if (!text || text.length > 6000) throw new Error("text 长度必须为 1-6000");
          const hits = (this.notifyHits.get(principal) ?? []).filter(t => Date.now() - t < 3600_000);
          if (hits.length >= 20) { json(res, 429, { error: "通知过于频繁" }); return true; }
          hits.push(Date.now()); this.notifyHits.set(principal, hits);
          runtimes.report(runtime.contextId, text); json(res, 202, { ok: true }); return true;
        }
        throw new Error("未知运行时接口");
      }
      if (path === "/api/execution" && req.method === "GET") {
        const list = runtimes.all(principal).map(({ token: _secret, ...view }) => view);
        json(res, 200, { contexts: contexts.all(principal), runtimes: list }); return true;
      }
      if (path === "/api/execution/shared") {
        if (!this.opts.isAdmin(principal)) { json(res, 403, { error: "需要管理员权限" }); return true; }
        if (req.method === "GET") { json(res, 200, this.opts.broker.describe()); return true; }
        if (req.method === "PUT") { this.opts.broker.configure(await body(req) as SharedTools); json(res, 200, { ok: true }); return true; }
        throw new Error("只支持 GET / PUT");
      }
      if (path === "/api/execution/diagnostics" && req.method === "GET") {
        if (!this.opts.isAdmin(principal)) { json(res, 403, { error: "需要管理员权限" }); return true; }
        const contextId = url.searchParams.get("contextId");
        if (contextId !== null) {
          res.setHeader("cache-control", "no-store");
          const active = liveTurns.get(contextId);
          json(res, active ? 200 : 404, active?.snapshot() ?? { error: "当前人格没有该 ACP 回合" });
          return true;
        }
        const names = [process.env.CATMAN_CONTAINER || "catman", process.env.CATMAN_COURIER_CONTAINER || "catman-courier"];
        const result = [];
        for (const name of names) {
          try {
            const state = await runtimes.docker(["inspect", "-f", "{{json .State}}", name]);
            const logs = await runtimes.docker(["logs", "--tail", "80", name]);
            result.push({ name, state, logs: logs.slice(-12000) });
          } catch (error) { result.push({ name, error: String(error) }); }
        }
        json(res, 200, result); return true;
      }
      if (path === "/api/execution/recover" && req.method === "POST") {
        if (!this.opts.isAdmin(principal) || this.opts.config.persona !== "rescue") { json(res, 403, { error: "需要守护人格管理员权限" }); return true; }
        const input = await body(req);
        if (input.action === "restart-primary") await runtimes.docker(["restart", process.env.CATMAN_CONTAINER || "catman"]);
        else if (input.action === "demote") {
          await new Promise<void>((resolve, reject) => {
            const child = spawn(join(this.opts.config.deployDir, "bin", "deployer-run.sh"), ["demote", "--step", "1", "--why", "管理员请求恢复"], { stdio: "ignore" });
            const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("恢复请求超时")); }, 30_000);
            child.once("error", error => { clearTimeout(timer); reject(error); }); child.once("exit", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`恢复请求失败：${code}`)); });
          });
        } else throw new Error("未知恢复操作");
        json(res, 202, { ok: true }); return true;
      }
      if (path === "/api/execution/prepare" && req.method === "POST") {
        if (!this.opts.isAdmin(principal) || this.opts.config.persona !== "primary") { json(res, 403, { error: "需要主人格管理员权限" }); return true; }
        // 制备会执行可由 agent 修改的仓库脚本，不能绕过用户的宿主权限授权。
        if (this.opts.config.ops && !staticAdmin) {
          try {
            if (!runtime || !this.opts.ops) throw new Error("请先由用户硬指令批准当前会话的宿主机运维授权");
            await this.opts.ops.requireHostAccess(runtime);
          } catch (error) { json(res, 403, { error: String(error) }); return true; }
        }
        const input = await body(req); const ref = input.ref;
        if (typeof ref !== "string" || !/^(HEAD|[a-f0-9]{7,40})$/.test(ref)) throw new Error("ref 必须是 HEAD 或提交 SHA");
        if (this.preparing) { json(res, 409, { error: "已有制备任务运行中" }); return true; }
        const logDir = join(this.opts.config.dataDir, "execution", "builds"); mkdirSync(logDir, { recursive: true });
        const log = join(logDir, `${Date.now()}.log`); const fd = openSync(log, "wx", 0o600);
        let child: ReturnType<typeof spawn>;
        try { child = spawn(join(this.opts.config.deployDir, "bin", "prepare.sh"), [ref], { cwd: this.opts.config.srcDir, env: process.env, stdio: ["ignore", fd, fd] }); }
        finally { closeSync(fd); }
        this.preparing = true;
        const releaseRuntime = runtime ? runtimes.retainWhile(r => r.contextId === runtime.contextId) : () => {};
        let finished = false, timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, 30 * 60_000);
        const finish = (status: string) => {
          if (finished) return;
          finished = true;
          clearTimeout(timeout); this.preparing = false;
          let tail = ""; try { tail = readPrepareTail(log); } catch {}
          let readableLog = log;
          let logNote = "";
          const context = runtime && contexts.get(runtime.contextId, principal);
          try {
            if (context) {
              const target = join(contexts.paths(context).tasks, `prepare-${randomUUID()}.log`);
              try { copyFileSync(log, target, constants.COPYFILE_EXCL); readableLog = target; }
              catch (error) { logNote = "\n\n原上下文日志副本保存失败，完整日志暂需管理员从控制面读取。"; console.error("[prepare] 日志副本保存失败:", String(error)); }
            }
            const pushPlan = status === "成功" ? this.opts.releasePush?.preview(principal) : undefined;
            runtimes.notifyUser(principal, runtime?.contextId ?? "prepare", formatPrepareReport(status, tail, readableLog) + logNote
              + (pushPlan ? `\n\n${pushPlan}` : ""), false, context ? "prepare" : undefined);
          } finally { releaseRuntime(); }
        };
        child.once("error", err => finish(`启动失败：${String(err)}`));
        child.once("exit", (code, signal) => finish(timedOut ? "超时" : code === 0 ? "完成" : `失败（${signal ?? code}）`));
        json(res, 202, { ok: true, note: "制备已开始，完成后通知；发布仍使用 /发布 指令。" }); return true;
      }
      const match = /^\/api\/execution\/(c_[a-f0-9]{24})\/(extend|reclaim)$/.exec(path);
      if (match && req.method === "POST") {
        const input = await body(req);
        if (match[2] === "extend") json(res, 200, { deadlineAt: runtimes.extend(principal, match[1]!, input.minutes) });
        else { if (contexts.get(match[1]!,principal)) this.opts.collab?.pause(match[1]!); await runtimes.reclaim(principal, match[1]!); json(res, 200, { ok: true }); }
        return true;
      }
      json(res, 404, { error: "没有这个执行接口" });
    } catch (error) {
      if (!res.headersSent) {
        if (error instanceof CollabError) {
          json(res,error.status,{error:error.message,code:error.code,retryable:error.status===503});
        } else if (error instanceof BrokerUpstreamError) {
          json(res, error.status, {
            error: {
              code: error.status,
              message: error.message,
              status: error.status === 504 ? "DEADLINE_EXCEEDED" : "UNAVAILABLE",
            },
          });
        } else {
          json(res, 400, { error: String(error) });
        }
      } else {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return true;
  }
}
