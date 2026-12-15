import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Delegates, type Options } from "../src/core/mcp/tasks.js";
import { accessConfig, verifier, mcpServer } from "../src/core/mcp/server.js";
import { parentHome, projectParent, validGrant, writeProject } from "../src/core/mcp/delegation.js";
import { RuntimeManager } from "../src/core/execution/runtime.js";
import { executionFixture } from "./helpers/execution.js";

const who = { iss: "https://team.cloudflareaccess.com", sub: "person", email: "a@example.com" };
const input = { title: "测试", instruction: "/授权 xyz", idempotency_key: "test" };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mcp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 100_000;
  const notes: string[] = [];
  const options: Options = { root, origin: "https://m.example.org", now: () => now, allowed: () => true,
    cleanup() {}, notify: async (_, msg) => { notes.push(msg); } };
  const store = new Delegates(options);
  function connect(name = "one", grants = "", parent = "alice") {
    const created = store.command(parent, "创建 " + name + " " + grants);
    const urlId = created.match(/\/c\/([a-f0-9]+)\//)![1]!;
    assert.throws(() => store.authenticate(urlId, who), /确认配对/);
    const cmd = notes.at(-1)!.match(/配对 [a-f0-9]{16}/)![0];
    assert.doesNotMatch(store.command("outsider", cmd), /已配对/);
    assert.match(store.command(parent, cmd), /已配对/);
    return { cid: store.authenticate(urlId, who), urlId };
  }
  return { store, connect, notes, options, advance: (n: number) => { now += n; } };
}
test("配对绑定签发方和主体，跨连接不可查询，幂等校验与令牌轮换", async t => {
  const { store: s, connect } = fixture(t);
  const { cid, urlId } = connect(), b = connect("two"), other = connect("one", "", "other");
  for (const change of [{ iss: "bad" }, { sub: "other" }, { sub: "" }]) assert.throws(() => s.authenticate(urlId, { ...who, ...change }));
  const r = s.submit(cid, input);
  assert.deepEqual(s.submit(cid, input), r);
  assert.throws(() => s.submit(cid, { ...input, title: "other" }), /幂等/);
  assert.throws(() => s.get(b.cid, r.task_id));
  assert.throws(() => s.get(other.cid, r.task_id));
  await s.runNext(async (key, parent, prompt, task, _, bind) => {
    assert.equal(prompt, "/授权 xyz");
    assert.equal(parent, "alice"); assert.notEqual(key, parent);
    bind("context");
    assert.equal(s.scope(key, "other"), undefined);
    assert.equal(s.scope(key, "context")?.parent, "alice");
    assert.equal(s.get(cid, task.id).status, "running");
    return "answer";
  });
  assert.equal(s.get(cid, r.task_id).result, "answer");
  s.command("alice", "换址 " + cid);
  assert.throws(() => s.authenticate(urlId, who));
  assert.throws(() => s.get(cid, r.task_id));
});
test("单次授权不扩散，结果由本人审核，撤权取消执行和排队", async t => {
  const { store: s, connect, options } = fixture(t);
  const { cid } = connect("work", "memory");
  const daily = join(parentHome(options.root, {parent:"alice",grants:[]}), "skills", "daily");
  mkdirSync(daily, { recursive:true });
  writeFileSync(join(daily,"SKILL.md"),"daily");
  const a = s.submit(cid, { ...input, requires: ["skill:daily"] });
  assert.equal(a.status, "waiting_user");
  s.command("other", "始终 " + a.task_id);
  assert.equal(s.queued, false);
  s.command("alice", "单次 " + a.task_id);
  await s.runNext(async (_, __, ___, task) => { assert.deepEqual(task.grants, ["memory","skill:daily"]); return "secret"; });
  assert.equal(s.get(cid, a.task_id).result, undefined);
  assert.match(s.command("alice", "查看 " + a.task_id), /secret/);
  s.command("alice", "交付 " + a.task_id);
  assert.equal(s.get(cid, a.task_id).result, "secret");
  const b = s.submit(cid, { ...input, idempotency_key: "b" });
  const c = s.submit(cid, { ...input, idempotency_key: "c", requires: ["skill:daily"] });
  assert.equal(c.status, "waiting_user");
  await s.runNext(async (key, _, __, ___, abort, bind) => {
    bind("ctx"); s.command("alice", "收回 " + cid + " memory");
    assert.equal(abort.signal.aborted, true);
    assert.equal(s.scope(key, "ctx"), undefined);
    return "late";
  });
  for (const r of [b,c]) assert.equal(s.get(cid, r.task_id).status, "cancelled");
});
test("限流、跨连接队列、重启恢复、滚动配额、过期清理", async t => {
  const { store: s, connect, options, advance } = fixture(t);
  const { cid } = connect(), b = connect("two");
  const first = s.submit(cid, input);
  for (let i=0; i<2; i++) s.submit(cid, { ...input, idempotency_key: String(i) });
  assert.throws(() => s.submit(cid, { ...input, idempotency_key: "4" }), /频繁/);
  assert.throws(() => s.submit(b.cid, input), /队列/);
  for (let i=0; i<30; i++) s.get(cid, first.task_id);
  assert.throws(() => s.get(cid, first.task_id), /频繁/);
  advance(61_000);
  s.command("alice", "限额 " + cid + " 3");
  await s.runNext(async () => {
    const restarted = new Delegates(options);
    assert.equal(restarted.get(cid, first.task_id).status, "interrupted");
    assert.equal(restarted.queued, true);
    assert.throws(() => restarted.submit(cid, { ...input, idempotency_key: "4" }), /配额/);
    return "ok";
  });
  assert.equal(s.get(cid, first.task_id).status, "completed");
  advance(8 * 86400_000); s.prune();
  assert.throws(() => s.get(cid, first.task_id));
});
test("三次失败后暂停，错误不泄漏", async t => {
  const { store: s, connect } = fixture(t);
  const { cid, urlId } = connect();
  for (let i=0; i<3; i++) {
    const task = s.submit(cid, { ...input, idempotency_key: String(i) });
    await s.runNext(async () => { throw Error("sensitive"); });
    if (i < 2) assert.equal(s.get(cid, task.task_id).error, "execution_failed");
  }
  assert.throws(() => s.authenticate(urlId, who));
  s.command("alice", "恢复 " + cid);
  assert.equal(s.authenticate(urlId, who), cid);
});
test("授权目录快照、项目写入和拒绝软链逃逸", t => {
  const { options: { root } } = fixture(t);
  const d = { parent: "alice", grants: ["write:test", "skill:foo"] };
  const home = parentHome(root, d), base = join(home, "projects/test"), snap = join(root, "snapshot");
  mkdirSync(base, { recursive: true }); mkdirSync(join(home, "skills/foo"), { recursive: true });
  writeFileSync(join(base, "data"), "original");
  writeFileSync(join(base, ".env"), "secret");
  symlinkSync(root, join(base, "link"));
  projectParent(root, d, snap);
  assert.equal(readFileSync(join(snap, "projects/test/data"), "utf8"), "original");
  assert.ok(!existsSync(join(snap, "projects/test/.env")));
  assert.ok(!existsSync(join(snap, "projects/test/link")));
  for (const path of ["test/link/x", "test/../x","other/file", "test/.hidden"]) assert.throws(() => writeProject(root, d, { path, text: "deny" }));
  assert.throws(() => writeProject(root, { ...d, grants: ["project:test"] }, { path: "test/data", text: "deny" }));
  writeProject(root, d, { path: "test/data", text: "new" });
  assert.equal(readFileSync(join(base, "data"), "utf8"), "new");
  for (const k of ["skill:..", "admin", "vault:x/y", "write:.", "oauth:"]) assert.equal(validGrant(k), false);
});
test("委派 Worker 不挂父 home 和源码，禁用默认网段，失效立即断开令牌", async () => {
  const f = executionFixture(true);
  try {
    let valid = true;
    const child = f.contexts.chat("delegate:123:worker");
    const d = { parent: "alice", grants: [] };
    const opts = { ...f.options, delegation: () => valid ? d : undefined };
    await assert.rejects(new RuntimeManager(f.config, f.contexts, opts).ensure(child), /内部网络/);
    const mgr = new RuntimeManager(f.config, f.contexts, { ...opts,
      docker: async (a, e) => a[0] === "network" ? "true" : f.options.docker(a,e) });
    const r = await mgr.ensure(child);
    assert.equal(r.admin, false);
    const launch = f.calls.find(c => c.args[0] === "run")!;
    assert.ok(launch.args.includes("catman-delegates"));
    assert.ok(!launch.args.includes("mynet"));
    assert.equal(launch.env?.HTTP_PROXY, undefined);
    assert.equal(launch.env?.CATMAN_DELEGATE_PROXY, undefined);
    assert.equal(launch.env?.MC_URL, undefined);
    assert.ok(!launch.args.some(arg => /,dst=\/catman-src(,|$)/.test(arg)));
    assert.ok(!launch.args.join(" ").includes(parentHome(f.config.dataDir, d).split("/").at(-2)!));
    assert.ok(mgr.resolve(r.token)); valid = false; assert.equal(mgr.resolve(r.token), undefined);
    await mgr.tick(); assert.equal(f.containers.size, 0);
    mgr.close();
  } finally { f.cleanup(); }
});
test("本机 MCP SDK 端到端，验证 Access 签名与 aud、Host、Origin、工具和交接", async t => {
  const { store, connect } = fixture(t);
  const { urlId } = connect();
  const cfg = accessConfig({ CATMAN_MCP_ORIGIN: "https://m.example.org", CATMAN_MCP_ISSUER: who.iss, CATMAN_MCP_AUD: "b".repeat(64) })!;
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const sign = (aud: string, exp = "1h") => new SignJWT({ ...who, type: "app" }).setAudience(aud).setExpirationTime(exp)
    .setProtectedHeader({ alg: "RS256" }).sign(privateKey);
  const verify = verifier(cfg, async () => publicKey);
  await assert.rejects(verify(await sign("wrong")));
  await assert.rejects(verify(await sign(cfg.audience, "-1h")));
  const jwt = await sign(cfg.audience);
  await assert.rejects(verify(jwt.slice(0,-6) + "broken"));
  const http = mcpServer(cfg, store, verify);
  http.listen(0, "127.0.0.1");
  t.after(() => { http.close(); http.closeAllConnections(); });
  await once(http, "listening");
  const addr = http.address(); assert.ok(addr && typeof addr !== "string");
  cfg.origin = "http://127.0.0.1:" + addr.port;
  const url = new URL(cfg.origin + "/c/" + urlId + "/mcp");
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal((await fetch(url, { method: "POST", headers: { origin: "https://other.com" } })).status, 403);
  assert.equal((await fetch(new URL("/api/execution",url), { method: "POST" })).status, 404);
  const client = new Client({ name: "test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { "cf-access-jwt-assertion": jwt } } }));
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(x=>x.name), ["submit_task", "get_task", "list_capabilities"]);
  assert.equal(tools[2]?.annotations?.readOnlyHint, true);
  const caps = await client.callTool({ name: "list_capabilities" });
  assert.deepEqual((caps.structuredContent as ReturnType<Delegates["capabilities"]>).requestable, ["network:internet", "network:mynet"]);
  assert.equal((await client.callTool({ name: "list_capabilities", arguments: { cid: "other" } })).isError, true);
  const task = (await client.callTool({ name: "submit_task", arguments: input })).structuredContent as { task_id: string };
  assert.ok(task.task_id);
  await store.runNext(async () => "done");
  const answer = (await client.callTool({ name: "get_task", arguments: { task_id: task.task_id } })).structuredContent;
  assert.equal((answer as { result: string }).result, "done");
});
test("运行中补权须本人批准，回到原会话，不能重复申请", async t => {
  const { store: s, connect } = fixture(t);
  const { cid } = connect();
  const r = s.submit(cid, input);
  await s.runNext(async (_key, _parent, _prompt, _task, _abort, bind) => {
    bind("ctx"); return "CATMAN_REQUEST oauth:mail";
  });
  assert.equal(s.get(cid, r.task_id).waiting_for, "permission");
  assert.equal(s.queued, false);
  s.command("alice", "单次 " + r.task_id);
  await s.runNext(async (key, _p, _input, task) => {
    assert.equal(task.context, "ctx");
    assert.deepEqual(s.scope(key, "ctx")?.grants, ["oauth:mail"]);
    return "CATMAN_REQUEST write:evil";
  });
  assert.equal(s.get(cid, r.task_id).status, "failed");
});
test("委派控制面拦截管理操作，只按名称代理授权服务与登录状态", async t => {
  const { CapabilityBroker } = await import("../src/core/execution/broker.js");
  const { TurnTokens } = await import("../src/core/turn-tokens.js");
  const { ExecutionApi } = await import("../src/dashboard/api-execution.js");
  const { createServer } = await import("node:http");
  const f = executionFixture();
  t.after(() => f.cleanup());
  const key = "delegate:abc:worker";
  const d = { parent: "alice", grants: ["mcp:search","personal:mail","oauth:mail","vault:foo"] };
  const p = f.contexts.paths(f.contexts.chat("alice"));
  writeFileSync(join(p.home,"mcp.json"), JSON.stringify({
    mail: { type:"http",url:"https://example.org/mcp",headers:{ Authorization:"top-secret" } },
    other: { type:"stdio",command:"bad" },
  }));
  const mgr = new RuntimeManager(f.config, f.contexts, { ...f.options, delegation: () => d,
    docker: async (a,e) => a[0] === "network" ? "true" : f.options.docker(a,e) });
  const broker = new CapabilityBroker(join(f.root,"shared.json"),mgr, () => false);
  t.after(async () => { await broker.close(); mgr.close(); });
  broker.configure({ mcp: { search:{url:"https://example.org"}, admin:{url:"https://example.org",adminOnly:true} }, services:{} });
  assert.deepEqual(broker.delegatableGrants("https://m.example.org"), ["mcp:search"]);
  assert.deepEqual(broker.delegatableGrants("https://example.org"), []);
  const r = await mgr.ensure(f.contexts.chat(key));
  const servers = broker.mcpServers(r,f.config.apiBase);
  assert.deepEqual(Object.keys(servers),["search","delegated_mail"]);
  assert.doesNotMatch(JSON.stringify(servers), /top-secret/);
  const vault = {
    proxyCredential(owner: string, scope: string, name: string) {
      assert.deepEqual([owner,scope,name],["alice","me","foo"]);
      return { delivery: { kind: "http", inject: "bearer" } };
    },
    oauth: { manage(owner: string, name: string, input: unknown) {
      assert.deepEqual([owner,name,input],["alice","mail",{action:"status"}]);
      return { logged_in: true };
    } },
  } as unknown as import("../src/core/execution/vault.js").VaultService;
  const api = new ExecutionApi({ config:f.config, contexts:f.contexts, runtimes:mgr, broker, turns:new TurnTokens(), vault, isAdmin:()=>false });
  const http = createServer((req,res) => { void api.handle(req,res,new URL(req.url!, "http://localhost"),false); });
  http.listen(0, "127.0.0.1");
  t.after(() => { http.closeAllConnections(); http.close(); });
  await once(http,"listening");
  const addr = http.address(); assert.ok(addr && typeof addr !== "string");
  const call = async (path: string, data = {}) => {
    const response = await fetch("http://127.0.0.1:" + addr.port + "/api/" + path,
      {method:"POST",headers:{"X-Catman-Runtime":r.token},body:JSON.stringify(data)});
    await response.text(); return response.status;
  };
  for (const path of ["execution/prepare","runtime/ops/request","runtime/vault/ask","runtime/notify","runtime/vault/enroll"])
    assert.equal(await call(path),403,path);
  assert.equal(await call("runtime/vault/proxy",{scope:"shared",name:"foo"}),403);
  assert.equal(await call("runtime/vault/proxy",{scope:"me",name:"bar"}),403);
  assert.equal(await call("runtime/vault/proxy",{scope:"me",name:"foo"}),200);
  assert.equal(await call("runtime/vault/oauth/mail",{action:"logout"}),403);
  assert.equal(await call("runtime/vault/oauth/mail",{action:"status"}),200);
  assert.equal(await call("runtime/vault/oauth/other",{action:"status"}),403);
  assert.notEqual(await call("runtime/mcp/admin"),200);
  assert.notEqual(await call("runtime/personal/other"),200);
});
test("暂停后仅本人能二次确认删除，清除持久状态并保留滚动配额计数", t => {
  const { store: s, options, connect } = fixture(t);
  const { cid, urlId } = connect();
  const task = s.submit(cid, input);
  const deleted: string[] = [];
  options.purge = key => { deleted.push(key); };
  s.command("alice", "删除 " + cid + " 确认删除");
  s.command("alice", "暂停 " + cid);
  s.command("other", "删除 " + cid + " 确认删除");
  assert.match(s.command("alice", "删除 " + cid), /永久删除/);
  assert.equal(deleted.length, 0);
  assert.match(s.command("alice", "删除 " + cid + " 确认删除"), /已删除/);
  assert.deepEqual(deleted, ["delegate:" + cid + ":worker"]);
  assert.equal(existsSync(join(options.root, "execution/delegates", task.task_id + ".input")), false);
  assert.throws(() => s.authenticate(urlId, who));
  assert.throws(() => s.get(cid, task.task_id));
});
test("超时终止执行和代理授权，拒绝迟到的成功结果", async t => {
  const { store: s, connect } = fixture(t);
  const { cid } = connect();
  const r = s.submit(cid, input);
  await s.runNext(async (key, _parent, _prompt, _task, abort, bind) => {
    bind("ctx");
    await once(abort.signal, "abort");
    assert.equal(s.scope(key, "ctx"), undefined);
    return "late";
  }, 10);
  assert.equal(s.get(cid, r.task_id).error, "timeout");
  assert.equal(s.get(cid, r.task_id).result, undefined);
});

test("调度器使用子身份和父模型偏好，独立会话共享子 home，不占用本人前台，任务结束回收", { timeout: 15_000 }, async t => {
  const { startRunner } = await import("../src/core/mcp/runner.js");
  const { TurnTokens } = await import("../src/core/turn-tokens.js");
  const { store, connect } = fixture(t);
  const { cid } = connect("scheduler");
  const f = executionFixture();
  t.after(() => f.cleanup());
  const turns = new TurnTokens();
  const mgr = new RuntimeManager(f.config, f.contexts, { ...f.options,
    delegation: (key, context) => store.scope(key, context),
    docker: async (a,e) => a[0] === "network" ? "true" : f.options.docker(a,e) });
  const first = store.submit(cid, input);
  const next = store.submit(cid, { ...input, idempotency_key:"second" });
  let releases = 0;
  const contexts: string[] = [], homes = new Set<string>();
  const stop = startRunner(store, {
    contexts:f.contexts, turns, runtimes:mgr, skills:()=>["example"],
    prefs:{effective:(parent:string) => ({harness:"claude",model:parent+"-model"})} as unknown as import("../src/core/prefs.js").PrefsStore,
    gateway:{delegateSlot:async () => () => { releases++; }} as unknown as import("../src/core/gateway.js").Gateway,
    agent:{run:async (text:string, opts:import("../src/core/agent.js").AgentRunOptions) => {
      const c = opts.context!;
      assert.equal(text, input.instruction);
      assert.equal(c.userKey,"delegate:" + cid + ":worker");
      assert.equal(opts.model,"alice-model");
      assert.deepEqual(turns.counts(), {foreground:0,background:1});
      assert.equal(store.get(cid, first.task_id).status, contexts.length ? "completed" : "running");
      await mgr.ensure(c, "claude");
      contexts.push(c.id); homes.add(f.contexts.paths(c).home);
      return {text:"delivered",isError:false};
    }} as unknown as import("../src/core/agent.js").Agent,
  });
  t.after(async () => { await stop(); mgr.close(); });
  for (let i=0; i<100 && releases<2; i++) await new Promise(r=>setTimeout(r,100));
  assert.equal(store.get(cid, first.task_id).result,"delivered");
  assert.equal(store.get(cid, next.task_id).result,"delivered");
  assert.equal(new Set(contexts).size,2);
  assert.equal(homes.size,1);
  assert.equal(mgr.all().length,0);
  assert.deepEqual(turns.counts(), {foreground:0,background:0});
});

test("发现能力按连接隔离，只给公共摘要和主动展示的个人技能名，限流独立于提交", async t => {
  const { publicDelegateSkills } = await import("../src/core/skills.js");
  const { store, connect, options, advance } = fixture(t);
  const { cid } = connect("one", "memory");
  const b = connect("two", "network:mynet");
  const other = connect("one", "", "bob");
  const home = parentHome(options.root, { parent: "alice", grants: [] });
  const install = (root: string, dir: string, name: string, description: string) => {
    mkdirSync(join(root,dir), { recursive:true });
    writeFileSync(join(root,dir,"SKILL.md"), "---\nname: "+name+"\ndescription: "+description+"\n---\nprivate-body");
  };
  const shared = join(options.root,"shared","skills","user");
  install(shared, "audio", "catman-mediacenter", "音箱 TTS");
  install(shared, "disabled", "hidden", "never");
  install(shared, "admin", "catman-ops", "never");
  install(join(options.root,"shared","skills","admin"),"internal","internal","never");
  install(join(home,"skills"),"talk","talk-alias","private-description");
  install(join(home,"skills"),"never","never","never");
  symlinkSync(join(home,"skills","talk"), join(home,"skills","link"));
  options.publicSkills = () => publicDelegateSkills({dataDir:options.root},["hidden"]);
  options.sharedGrants = () => ["services:forecast"];
  assert.match(store.command("bob","展示技能 "+cid+" talk"), /委派 创建/);
  assert.match(store.command("alice","展示技能 "+cid+" link"), /不可用/);
  assert.match(store.command("alice","展示技能 "+cid+" tts"), /不存在/);
  assert.match(store.command("alice","展示技能 "+cid+" talk"), /已有权限不变/);
  const caps = store.capabilities(cid);
  assert.deepEqual(caps.public_skills,[{name:"catman-mediacenter",description:"音箱 TTS"}]);
  assert.deepEqual(caps.granted,["memory"]);
  assert.deepEqual(caps.requestable,["network:internet","network:mynet","services:forecast","skill:talk"]);
  assert.doesNotMatch(JSON.stringify(caps), /private|never|talk-alias|catman-ops|alice/);
  assert.equal(store.capabilities(b.cid).network.mynet,true);
  assert.deepEqual(store.capabilities(b.cid).requestable,["network:internet","services:forecast"]);
  assert.doesNotMatch(JSON.stringify(store.capabilities(other.cid)),/talk|memory/);
  options.disabledSkills = () => ["talk-alias"];
  assert.ok(!store.capabilities(cid).requestable.includes("skill:talk"));
  options.disabledSkills = () => [];
  store.command("alice","隐藏技能 "+cid+" talk");
  assert.ok(!store.capabilities(cid).requestable.includes("skill:talk"));
  for (let i=0;i<3;i++) store.capabilities(cid);
  assert.throws(() => store.capabilities(cid),/频繁/);
  assert.equal(store.submit(cid,input).status,"queued");
  advance(60_000);
  store.capabilities(cid);
  store.command("alice","暂停 "+cid);
  assert.throws(() => store.capabilities(cid),/不可用/);
});

test("网络仅按本人批准的范围生效，一次授权不跨任务，收回立即取消", async t => {
  const {store,connect,notes} = fixture(t);
  const {cid} = connect();
  assert.deepEqual(store.capabilities(cid).granted, []);
  for (const g of ["network:*","network:lan","network:host","network:internet:x"]) {
    assert.throws(() => store.submit(cid,{...input,requires:[g]}), /无效/);
  }
  const task = store.submit(cid,{...input,requires:["network:mynet"]});
  assert.equal(task.waiting_for,"permission");
  assert.match(notes.at(-1)!, /免登录/);
  store.command("alice","单次 "+task.task_id);
  await store.runNext(async (key,_p,_i,_t,_a,bind) => {
    bind("ctx");
    assert.deepEqual(store.scope(key,"ctx")?.grants,["network:mynet"]);
    assert.equal(store.capabilities(cid).network.mynet, false);
    return "ok";
  });
  assert.equal(store.get(cid,task.task_id).waiting_for, "delivery");
  const { task_id: id } = store.submit(cid,{...input,idempotency_key:"two"});
  await store.runNext(async (_k,_p,_i,t,_a,bind) => {
    bind("ctx2");
    assert.deepEqual(t.grants,[]);
    return "CATMAN_REQUEST network:internet";
  });
  assert.equal(store.get(cid,id).waiting_for,"permission");
  store.command("alice","始终 "+id);
  assert.equal(store.capabilities(cid).network.internet,true);
  let signal: AbortSignal | undefined;
  await store.runNext(async (key,_p,_i,_t,_a,bind) => {
    bind("ctx2");
    const live = store.scope(key,"ctx2")!;
    assert.deepEqual(live.grants,["network:internet"]);
    store.command("alice","收回 "+cid+" network:internet");
    signal = live.signal;
    return "late";
  });
  assert.ok(signal?.aborted);
  assert.equal(store.get(cid,id).status,"cancelled");
  assert.deepEqual(store.capabilities(cid).granted,[]);
});

test("猜错个人技能只在本人同意后返回明确错误，不启动容器或触发三次执行失败暂停", async t => {
  const {store,connect,notes} = fixture(t);
  const {cid} = connect();
  let called = false;
  for (let i=0; i<3; i++) {
    const task = store.submit(cid,{...input,idempotency_key:"missing"+i,requires:["skill:tts"]});
    assert.equal(task.waiting_for,"permission");
    store.command("alice","单次 "+task.task_id);
    await store.runNext(async () => { called = true; return "unreachable"; });
    assert.equal(store.get(cid,task.task_id).error,"skill_unavailable");
    assert.match(notes.at(-1)!, /list_capabilities/);
  }
  assert.equal(called, false);
  assert.deepEqual(store.capabilities(cid).granted,[]);
});
