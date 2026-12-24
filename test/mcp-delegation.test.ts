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
import { publicDelegateSkills, skillEntry } from "../src/core/skills.js";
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
  function create(name = "one", grants = "", parent = "alice") {
    if (grants.includes("memory")) mkdirSync(join(parentHome(root,{parent,grants:[]}),"memory"),{recursive:true});
    const created = store.command(parent, "创建 " + name + " " + grants);
    assert.match(created, /自动绑定/);
    return { cid: created.match(/`([a-f0-9]{16})`/)![1]!, urlId: created.match(/\/c\/([a-f0-9]{48})\//)![1]! };
  }
  function connect(name = "one", grants = "", parent = "alice") {
    const c = create(name, grants, parent);
    assert.equal(store.authenticate(c.urlId, who), c.cid);
    return c;
  }
  return { store, create, connect, notes, options, advance: (n: number) => { now += n; } };
}
test("首次请求自动绑定，仅通知连接所有者一次，重启与暂停恢复均保留身份", t => {
  const {store, create, options, notes} = fixture(t);
  const {cid, urlId} = create("Gemini");
  options.notify = async (owner, text) => { assert.equal(owner, "alice"); notes.push(text); };
  assert.match(store.command("alice", "列表"), /待首次连接/);
  for (const change of [{iss:""}, {sub:""}, {email:""}]) assert.throws(() => store.authenticate(urlId, {...who,...change}));
  options.allowed = () => false;
  assert.throws(() => store.authenticate(urlId, who));
  options.allowed = () => true;
  assert.equal(notes.length, 0);
  assert.equal(store.authenticate(urlId, who), cid);
  assert.match(notes[0]!, /Gemini/);
  assert.match(notes[0]!, /自动绑定.*a@example\.com/);
  assert.ok(notes[0]!.includes("/委派 暂停 " + cid));
  assert.ok(!notes[0]!.includes(urlId));
  assert.doesNotMatch(notes[0]!, /配对|重新连接/);
  assert.doesNotMatch(store.command("other", "列表"), /a@example\.com/);
  const fresh = new Delegates(options);
  const other = {...who,sub:"different"};
  assert.throws(() => fresh.authenticate(urlId, other));
  assert.equal(fresh.authenticate(urlId, who), cid);
  fresh.command("alice", "暂停 " + cid);
  assert.match(fresh.command("alice", "列表"), /暂停.*已绑定.*a@example\.com/);
  assert.throws(() => fresh.authenticate(urlId, who));
  fresh.command("alice", "恢复 " + cid);
  assert.throws(() => fresh.authenticate(urlId, other));
  assert.equal(fresh.authenticate(urlId, who), cid);
  assert.equal(notes.length, 1);
  const rotated = fresh.command("alice", "换址 " + cid).match(/\/c\/([a-f0-9]{48})\//)![1]!;
  assert.notEqual(rotated, urlId);
  assert.throws(() => fresh.authenticate(urlId, who));
  assert.equal(fresh.authenticate(rotated, other), cid);
  assert.throws(() => fresh.authenticate(rotated, who));
  assert.throws(() => fresh.confirm(cid, urlId, other));
  assert.equal(notes.length, 2);
  fresh.command("alice", "撤销 " + cid);
  assert.throws(() => fresh.authenticate(rotated, other));
});
test("旧待配对记录不能自动取得身份，废弃配对指令不能改变绑定", t => {
  const {create, options, notes} = fixture(t);
  const {cid,urlId} = create();
  const file = join(options.root, "execution", "delegates", "state.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  const old = {...who,sub:"old",email:"old@example.com"};
  state.connections[0].pending = {who:old, id:"1234567890abcdef", expires:600_000};
  writeFileSync(file, JSON.stringify(state));
  const fresh = new Delegates(options);
  assert.ok(!("pending" in JSON.parse(readFileSync(file, "utf8")).connections[0]));
  fresh.command("alice", "配对 1234567890abcdef");
  assert.match(fresh.command("alice", "列表"), /待首次连接/);
  assert.equal(notes.length, 0);
  assert.equal(fresh.authenticate(urlId, who), cid);
  assert.throws(() => fresh.authenticate(urlId, old));
  assert.equal(notes.length, 1);
});
test("绑定签发方和主体，跨连接不可查询，幂等校验与令牌轮换", async t => {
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
    return "CATMAN_SAFE\nanswer";
  });
  assert.equal(s.get(cid, r.task_id).result, "answer");
  s.command("alice", "换址 " + cid);
  assert.throws(() => s.authenticate(urlId, who));
  assert.throws(() => s.get(cid, r.task_id));
});
test("单次授权不扩散，结果由本人审核，撤权取消执行和排队", async t => {
  const { store: s, connect, options } = fixture(t);
  const { cid } = connect("work", "memory");
  s.command("alice","审核 "+cid+" 开");
  const daily = join(parentHome(options.root, {parent:"alice",grants:[]}), "skills", "daily");
  mkdirSync(daily, { recursive:true });
  writeFileSync(join(daily,"SKILL.md"),"daily");
  s.command("alice","需审批 "+cid+" skill:daily");
  const a = s.submit(cid, { ...input, requires: ["skill:daily"] });
  assert.equal(a.status, "waiting_user");
  s.command("other", "始终 " + a.task_id);
  assert.equal(s.queued, false);
  s.command("alice", "单次 " + a.task_id);
  await s.runNext(async (_, __, ___, task) => { assert.deepEqual(task.grants, ["skill:daily"]); return "secret"; });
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
    return "CATMAN_SAFE\nok";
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
test("提交格式错误具体到字段，不回显输入或占用任务配额，能力不可用仍统一拒绝", t => {
  const {store,connect,notes} = fixture(t);
  const {cid} = connect();
  const before = notes.length;
  const invalid: [Record<string,unknown>,string][] = [
    [{title:"   "},"title"], [{title:"x".repeat(101)},"title"],
    [{instruction:""},"instruction"], [{instruction:"音".repeat(21846)},"instruction"],
    [{idempotency_key:undefined},"idempotency_key"], [{idempotency_key:"私人 密钥"},"idempotency_key"],
    [{idempotency_key:"a".repeat(129)},"idempotency_key"],
    [{uses:'["public:example"]'},"uses"], [{requires:null},"requires"],
    [{uses:["public:example","service:私人"]},"uses[1]"], [{requires:["私人 密钥"]},"requires[0]"],
    [{uses:Array(12).fill("example"),requires:["memory"]},"arguments"],
    [{requires:Array(13).fill("memory")},"requires"], [{uses:Array(13).fill("example")},"uses"],
    [{unknown_secret:"私人"},"arguments"],
  ];
  for (const [patch,field] of invalid) {
    assert.throws(() => store.submit(cid, {...input,...patch}), (error: Error) => {
      assert.match(error.message,/提交参数无效/);
      assert.ok(error.message.includes(field), error.message);
      assert.doesNotMatch(error.message,/私人|unknown_secret|授权 xyz/);
      return true;
    });
  }
  assert.equal(store.queued,false);
  assert.equal(store.command("alice","任务"),"没有任务。");
  assert.equal(notes.length,before);
  assert.throws(() => store.submit(cid,{...input,uses:["public:unknown"]}),/能力不可用/);
  assert.equal(store.submit(cid,input).status,"queued");
});

test("本机 MCP SDK 端到端，验证 Access 签名与 aud、Host、Origin、工具和交接", async t => {
  const { store, create, options, notes } = fixture(t);
  options.publicSkills = () => [{dirName:"format",canonicalName:"format",requires:[]}, manifest("catman-mediacenter","")];
  options.binding = (_,g) => g === "service:mediacenter" ? "local-only" : undefined;
  options.defaults = ["public:format"];
  const { urlId } = create("Gemini");
  const cfg = accessConfig({ CATMAN_MCP_ORIGIN: "https://m.example.org", CATMAN_MCP_ISSUER: who.iss, CATMAN_MCP_AUD: "b".repeat(64) })!;
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const sign = (aud: string, exp = "1h", sub = who.sub) => new SignJWT({ ...who, sub, type: "app" }).setAudience(aud).setExpirationTime(exp)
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
  const post = async (url: URL, token: string, body: object, accept = "application/json, text/event-stream") => {
    const res = await fetch(url, { method: "POST", headers: { "cf-access-jwt-assertion": token, accept,
      "content-type": "application/json" }, body: JSON.stringify(body) });
    await res.text();
    return res.status;
  };
  const list = {jsonrpc:"2.0",id:1,method:"tools/list"};
  const other = await sign(cfg.audience, "1h", "other");
  assert.equal(await post(url, await sign("wrong"), list), 401);
  assert.equal(await post(url, await sign(cfg.audience, "-1h"), list), 401);
  for (const bad of [{}, {...list,method:"initialize"}, {jsonrpc:"2.0",method:"notifications/initialized"}]) {
    assert.equal(await post(url, other, bad), 400);
  }
  assert.equal(await post(url, other, list, "*/*"), 406);
  assert.equal(notes.length, 0);
  const client = new Client({ name: "test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { "cf-access-jwt-assertion": jwt } } }));
  assert.equal(notes.length, 1);
  assert.equal(await post(url, other, list), 403);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(x=>x.name), ["submit_task", "get_task", "list_capabilities"]);
  assert.equal(tools[2]?.annotations?.readOnlyHint, true);
  const caps = await client.callTool({ name: "list_capabilities" });
  const catalog = caps.structuredContent as ReturnType<Delegates["capabilities"]>;
  assert.deepEqual(catalog.requestable, ["network:internal", "network:internet","public:catman-mediacenter"]);
  const audio = catalog.skills.find(s => s.id === "public:catman-mediacenter")!;
  assert.equal(audio.status, "approval_required");
  const malformed = await client.callTool({ name:"submit_task", arguments:{ ...input, uses:[audio.id], idempotency_key:"私人 密钥" } });
  assert.equal(malformed.isError,true);
  const failure = JSON.parse((malformed.content as {text:string}[])[0]!.text);
  assert.equal(failure.field, "idempotency_key");
  assert.match(failure.error, /idempotency_key/);
  assert.doesNotMatch(failure.error, /私人|授权 xyz/);
  assert.equal((await client.callTool({ name: "list_capabilities", arguments: { cid: "other" } })).isError, true);
  const invalid = await client.callTool({ name: "submit_task", arguments:{...input,uses:["hidden"]} });
  assert.equal(invalid.isError,true);
  const task = (await client.callTool({ name: "submit_task", arguments: {...input,uses:["format"]} })).structuredContent as { task_id: string };
  assert.ok(task.task_id);
  await store.runNext(async (_key,_parent,_text,task) => task.grants.join() === "public:format" ? "CATMAN_SAFE\ndone" : "unexpected");
  const answer = (await client.callTool({ name: "get_task", arguments: { task_id: task.task_id } })).structuredContent;
  assert.equal((answer as { result: string }).result, "done");
  assert.equal(notes.length, 3);
  assert.match(notes[2]!, /任务已完成[\s\S]*done/);

  const handoff = await client.callTool({ name:"submit_task", arguments:{
    title:"音箱状态", instruction:"仅查询状态", idempotency_key:"speaker-status-001", uses:[audio.id],
  } });
  const receipt = handoff.structuredContent as ReturnType<Delegates["submit"]>;
  assert.equal(receipt.status,"waiting_user");
  assert.equal(receipt.waiting_for,"permission");
  assert.match(notes.at(-1)!, /public:catman-mediacenter.*service:mediacenter/);

  // 两个有效 Access 身份同时首次访问，只有一个能绑定。后续请求仍逐次校验。
  const race = new URL("/c/" + create("race").urlId + "/mcp", url);
  const compete = () => Promise.all([jwt, other].map(token => post(race, token, list)));
  const first = await compete();
  assert.deepEqual([...first].sort(), [200,403]);
  assert.deepEqual(await compete(), first);
  assert.equal(notes.length, 5);
});
test("运行中补权须本人批准，回到原会话，不能重复申请", async t => {
  const { store: s, connect, options, notes } = fixture(t);
  const { cid } = connect();
  options.binding = (_,g) => g === "oauth:mail" ? "rev" : undefined;
  s.command("alice","需审批 "+cid+" oauth:mail");
  const r = s.submit(cid, input);
  await s.runNext(async (_key, _parent, _prompt, _task, _abort, bind) => {
    bind("ctx"); return "CATMAN_REQUEST oauth:mail";
  });
  assert.equal(s.get(cid, r.task_id).waiting_for, "permission");
  assert.match(notes.at(-1)!, /执行中申请补权/);
  assert.ok(notes.at(-1)!.includes(input.instruction));
  assert.ok(notes.at(-1)!.includes("/委派 始终 "+r.task_id));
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
  const d = { parent: "alice", bindings: {"vault:foo":"v1"}, grants: ["mcp:search","personal:mail","oauth:mail","vault:foo"] };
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
  assert.ok(broker.delegatedVersion("alice","mcp:search"));
  assert.equal(broker.delegatedVersion("alice","mcp:admin"),undefined);
  const r = await mgr.ensure(f.contexts.chat(key));
  const servers = broker.mcpServers(r,f.config.apiBase);
  assert.deepEqual(Object.keys(servers),["search","delegated_mail"]);
  assert.doesNotMatch(JSON.stringify(servers), /top-secret/);
  const vault = {
    proxyCredential(owner: string, scope: string, name: string) {
      assert.deepEqual([owner,scope,name],["alice","me","foo"]);
      return { revision: "v1", delivery: { kind: "http", inject: "bearer" } };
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
  for (const path of ["runtime/history","execution/prepare","runtime/ops/request","runtime/vault/ask","runtime/notify","runtime/vault/enroll"])
    assert.equal(await call(path),403,path);
  assert.equal(await call("runtime/vault/proxy",{scope:"shared",name:"foo"}),403);
  assert.equal(await call("runtime/vault/proxy",{scope:"me",name:"bar"}),403);
  assert.equal(await call("runtime/vault/proxy",{scope:"me",name:"foo"}),200);
  d.bindings["vault:foo"] = "stale";
  assert.equal(await call("runtime/vault/proxy",{scope:"me",name:"foo"}),403);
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
    contexts:f.contexts, turns, runtimes:mgr,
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
      assert.match(opts.ambient!, /CATMAN_SAFE/);
      assert.match(opts.ambient!, /CATMAN_REVIEW/);
      assert.match(opts.ambient!, /令牌、Cookie/);
      return {text:"CATMAN_SAFE\ndelivered",isError:false};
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
  const { store, connect, options, advance } = fixture(t);
  const { cid } = connect("one", "memory");
  const b = connect("two", "network:internal");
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
  options.binding = (_,g) => g === "service:forecast" ? "v1" : undefined;
  store.command("alice","需审批 "+cid+" service:forecast");
  assert.match(store.command("bob","展示技能 "+cid+" talk"), /委派 创建/);
  assert.match(store.command("alice","展示技能 "+cid+" link"), /不可用/);
  assert.match(store.command("alice","展示技能 "+cid+" tts"), /不可用/);
  assert.match(store.command("alice","展示技能 "+cid+" talk"), /已更新/);
  const caps = store.capabilities(cid);
  assert.deepEqual(caps.skills.map(sk=>sk.id),["public:audio","skill:talk"]);
  assert.equal(caps.skills[0]?.description,"音箱 TTS");
  assert.deepEqual(caps.granted,["memory"]);
  assert.deepEqual(caps.requestable,["network:internal","network:internet","public:audio","service:forecast","skill:talk"]);
  assert.doesNotMatch(JSON.stringify(caps), /private-body|never|catman-ops|alice/);
  assert.deepEqual(store.capabilities(b.cid).granted,["network:internal"]);
  assert.deepEqual(store.capabilities(b.cid).requestable,["network:internet","public:audio"]);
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
  const task = store.submit(cid,{...input,requires:["network:internal"]});
  assert.equal(task.waiting_for,"permission");
  assert.match(notes.at(-1)!, /免登录/);
  store.command("alice","单次 "+task.task_id);
  await store.runNext(async (key,_p,_i,_t,_a,bind) => {
    bind("ctx");
    assert.deepEqual(store.scope(key,"ctx")?.grants,["network:internal"]);
    assert.equal(store.capabilities(cid).granted.includes("network:internal"), false);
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
  assert.equal(store.capabilities(cid).granted.includes("network:internet"),true);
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

test("猜测隐藏或不存在的资源统一拒绝，不发申请，不创建任务", t => {
  const {store,connect,notes} = fixture(t);
  const {cid} = connect();
  const n = notes.length;
  for (const id of ["skill:tts","service:mediacenter","vault:mail"]) {
    assert.throws(() => store.submit(cid,{...input,requires:[id]}), /能力不可用/);
  }
  assert.equal(notes.length,n);
  assert.equal(store.command("alice","任务 "+cid),"没有任务。");
});

function manifest(name: string, block: string) {
  return skillEntry(name, "---\nname: " + name + "\ndescription: sample\n" + block + "\n---\nbody")!;
}

test("委派 webgrab 自动申请公网，公众号只申请本人的 HTTP 绑定，两者不共享授权", async t => {
  const {store,connect,options,notes} = fixture(t);
  const dir = join(options.root,"shared","skills","user","wechat-article");
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,"SKILL.md"),"---\nname: wechat-article\ncatman:\n  requires:\n    - vault:wechat-article\n---\n");
  options.publicSkills = () => publicDelegateSkills({dataDir:options.root,releaseDir:process.cwd()},[]);
  options.binding = (parent,id) => parent === "alice" && id === "vault:wechat-article" ? "revision-1" : undefined;
  const {cid} = connect();
  const other = connect("other","","bob");
  assert.ok(!store.capabilities(other.cid).requestable.includes("public:wechat-article"));
  const web = store.submit(cid,{...input,uses:["webgrab"]});
  assert.equal(web.waiting_for,"permission");
  assert.match(notes.at(-1)!,/public:webgrab.*network:internet/);
  store.command("alice","始终 "+web.task_id);
  assert.deepEqual(store.capabilities(cid).granted,["public:webgrab"]);
  const run = () => store.runNext(async (_k,_p,_i,task) => {
    actual.push(task.grants);
    return "CATMAN_SAFE\nok";
  });
  const actual: string[][] = [];
  await run();
  const draft = store.submit(cid,{...input,idempotency_key:"draft",uses:["wechat-article"]});
  assert.equal(draft.waiting_for,"permission");
  assert.match(notes.at(-1)!,/public:wechat-article.*vault:wechat-article/);
  store.command("alice","单次 "+draft.task_id);
  await run();
  assert.deepEqual(actual,[["public:webgrab","network:internet"],["public:wechat-article","vault:wechat-article"]]);
  assert.throws(()=>store.submit(cid,{...input,idempotency_key:"direct",requires:["vault:wechat-article"]}),/不可用/);
  store.command("alice","隐藏 "+cid+" network:internet");
  assert.ok(!store.capabilities(cid).skills.some(s => s.id === "public:webgrab"));
});

test("技能依赖递归解析并去重，批准入口不批准底层资源，空任务不继承", async t => {
  const {store,connect,options,notes} = fixture(t);
  options.publicSkills = () => [
    manifest("music","catman:\n  requires:\n    - public:audio\n    - service:player"),
    manifest("audio","catman:\n  requires: [service:player]"),
  ];
  options.binding = (_,g) => g === "service:player" ? "v1" : undefined;
  const {cid} = connect();
  const select = { ...input, uses:["music"] };
  assert.match(store.command("alice","预览 "+cid+" public:music"),/public:audio.*→.*service:player/);
  const first = store.submit(cid,select);
  assert.equal(first.waiting_for,"permission");
  assert.match(store.command("alice","查看 "+first.task_id), /public:music public:audio service:player/);
  assert.match(store.command("alice","始终 "+first.task_id),/长期授权.*已排队/);
  assert.deepEqual(store.capabilities(cid).granted,["public:music"]);
  assert.doesNotMatch(JSON.stringify(store.capabilities(cid)),/service:player/);
  let actual: string[][] = [];
  const run = () => store.runNext(async (_key,_parent,_prompt,task) => {actual.push(task.grants); return "ok";});
  await run();
  store.command("alice","交付 "+first.task_id);
  const before = notes.length;
  assert.throws(()=>store.submit(cid,{...input,idempotency_key:"direct",requires:["service:player"]}),/不可用/);
  assert.equal(notes.length,before);
  assert.throws(()=>store.submit(cid,{...input,uses:["audio"]}),/幂等/);
  assert.equal(store.submit(cid,{...select,idempotency_key:"again"}).status,"queued");
  await run();
  const fresh = new Delegates(options);
  assert.deepEqual(fresh.capabilities(cid).granted,["public:music"]);
  const noSkills = fresh.submit(cid,{...input,idempotency_key:"plain"});
  await fresh.runNext(async (_k,_p,_i,t) => {actual.push(t.grants);return "ok";});
  assert.equal(fresh.get(cid,noSkills.task_id).waiting_for,"delivery");
  const grants = ["public:music","public:audio","service:player"];
  assert.deepEqual(actual,[grants,grants,[]]);
  fresh.command("alice","隐藏 "+cid+" service:player");
  assert.equal(fresh.capabilities(cid).skills.length,0);
  assert.throws(()=>fresh.submit(cid,{...select,idempotency_key:"hidden"}),/不可用/);
  fresh.command("alice","默认 "+cid+" service:player");
  assert.deepEqual(fresh.capabilities(cid).granted,["public:music"]);
  assert.ok(!fresh.capabilities(cid).requestable.includes("service:player"));
});

test("审批快照覆盖依赖和服务目标，排队时变更不会静默扩权", async t => {
  const {store,connect,options} = fixture(t);
  let version = "v1", extra = "";
  options.publicSkills = () => [manifest("audio","catman:\n  requires: [service:player"+extra+"]")];
  options.binding = () => version;
  const {cid} = connect();
  const args = {...input,uses:["public:audio"]};
  const task = store.submit(cid,args);
  extra = ", network:internet";
  assert.match(store.command("alice","单次 "+task.task_id),/变化/);
  assert.equal(store.queued,false);
  store.command("alice","拒绝 "+task.task_id);
  const task2 = store.submit(cid,{...args,idempotency_key:"again"});
  store.command("alice","始终 "+task2.task_id);
  assert.deepEqual(store.capabilities(cid).granted,["public:audio"]);
  version = "v2";
  let started = false;
  await store.runNext(async () => {started=true; return "bad";});
  assert.equal(started,false);
  assert.equal(store.get(cid,task2.task_id).error,"capabilities_changed");
  assert.deepEqual(store.capabilities(cid).granted,[]);
  assert.equal(store.submit(cid,{...args,idempotency_key:"updated"}).waiting_for,"permission");
});

test("管理员白名单只给显式空依赖免审，旧技能、缺失、禁用、循环和错误声明不能自动获得权限", t => {
  const {store,connect,options} = fixture(t);
  options.publicSkills = () => [
    manifest("safe","catman:\n  requires: []"), manifest("legacy",""),
    manifest("web","catman:\n  requires: [network:internet]"),
    manifest("missing","catman:\n  requires: [service:none]"),
    manifest("broken","catman:\n  requires: true"), manifest("no","catman:\n  requires: []"),
    manifest("cycle","catman:\n  requires: [public:cycle]"),
    manifest("bad","catman:\n  requires: [network:mynet]"),
  ];
  options.deny = ["public:no"];
  options.defaults = options.publicSkills().map(s=>"public:"+s.dirName);
  const {cid}=connect();
  assert.deepEqual(store.capabilities(cid).granted,["public:safe"]);
  assert.deepEqual(store.capabilities(cid).skills.map(s=>s.id),["public:legacy","public:safe","public:web"]);
  store.command("alice","需审批 "+cid+" public:safe");
  assert.deepEqual(store.capabilities(cid).granted,[]);
  store.command("alice","隐藏 "+cid+" public:safe");
  assert.throws(()=>store.submit(cid,{...input,uses:["safe"]}),/不可用/);
  assert.match(store.command("alice","授权 "+cid+" public:no"),/不可用/);
});

test("旧版未完成任务不能复用整包权限，保留已绑定身份并重新审批旧授权", t => {
  const {store,connect,options} = fixture(t);
  const {cid,urlId} = connect();
  const task = store.submit(cid,input);
  const file = join(options.root,"execution","delegates","state.json");
  const state = JSON.parse(readFileSync(file,"utf8"));
  delete state.tasks[0].plan;
  state.tasks[0].grants = state.connections[0].grants = ["network:mynet"];
  writeFileSync(file,JSON.stringify(state));
  const fresh = new Delegates(options);
  assert.equal(fresh.authenticate(urlId,who),cid);
  assert.equal(fresh.get(cid,task.task_id).status,"interrupted");
  assert.deepEqual(fresh.capabilities(cid).granted,[]);
  assert.ok(fresh.capabilities(cid).requestable.includes("network:internal"));
});

test("物理投影只挂载本次选中的公共技能，既不挂整组，也不挂同组隐藏目录", async t => {
  const f = executionFixture();
  t.after(()=>f.cleanup());
  const shared = join(f.config.dataDir,"shared/skills/user");
  for (const name of ["audio","private"]) {
    mkdirSync(join(shared,name), {recursive:true});
    writeFileSync(join(shared,name,"SKILL.md"),"---\nname: "+name+"\n---\nbody");
  }
  const mgr = new RuntimeManager(f.config,f.contexts,{...f.options,
    docker:async (args,env)=>args[0] === "network" ? "true" : f.options.docker(args,env),
    delegation:()=>({parent:"a",grants:["public:audio"],skills:{"public:audio":"audio"}})});
  t.after(()=>mgr.close());
  const child = f.contexts.chat("delegate:123:worker");
  await mgr.ensure(child);
  const mounts=f.calls.find(c=>c.args[0]==="run")!.args.filter(a=>a.includes("dst=/runtime/skills/"));
  assert.equal(mounts.length,1);
  assert.match(mounts[0]!,/\/audio,dst=\/runtime\/skills\/shared-user\/audio,readonly/);
  await mgr.stop(child.id,"done",true);
});

test("旧共享音箱只补充命名服务，直接申请和运行中补权都不能绕开独立入口策略", async t => {
  const {store,connect,options,notes} = fixture(t);
  options.publicSkills = () => [manifest("catman-mediacenter","")];
  options.binding = (_,g) => g === "service:mediacenter" ? "fixed" : undefined;
  const {cid} = connect("audio","public:catman-mediacenter");
  const first = store.submit(cid, {...input,uses:["catman-mediacenter"]});
  assert.equal(first.status,"queued");
  let actual: string[] = [];
  await store.runNext(async (key,_p,_i,_t,_a,bind) => {
    bind("audio");
    actual = store.scope(key,"audio")!.grants;
    return "done";
  });
  assert.deepEqual(actual,["public:catman-mediacenter","service:mediacenter"]);
  const n = notes.length;
  assert.throws(()=>store.submit(cid,{...input,idempotency_key:"direct",uses:["catman-mediacenter"],
    requires:["service:mediacenter"]}),/不可用/);
  assert.equal(notes.length,n);
  const plain = store.submit(cid,{...input,idempotency_key:"plain"});
  await store.runNext(async (_k,_p,_i,_t,_a,bind) => { bind("plain"); return "CATMAN_REQUEST service:mediacenter"; });
  assert.equal(store.get(cid,plain.task_id).error,"capability_unavailable");
  assert.doesNotMatch(notes.at(-1)!,/委派 查看/);
});

test("个人技能公开摘要由本人控制，配置缺失时拒绝，新增依赖后重新审批", async t => {
  const {store,connect,options} = fixture(t);
  const {cid} = connect();
  const dir = join(parentHome(options.root,{parent:"alice",grants:[]}),"skills","writer");
  mkdirSync(dir,{recursive:true});
  const set = (resource:string) => writeFileSync(join(dir,"SKILL.md"),
    "---\nname: writer-alias\ndescription: 写稿\ncatman:\n  requires:\n    - "+resource+"\n---\n正文不可公开");
  set("oauth:work");
  assert.match(store.command("alice","需审批 "+cid+" skill:writer"),/不可用/);
  options.binding = (_,g) => g === "oauth:work" ? "ok" : undefined;
  assert.equal(store.capabilities(cid).skills.length,0);
  store.command("alice","授权 "+cid+" skill:writer");
  assert.deepEqual(store.capabilities(cid).skills,[{id:"skill:writer",name:"writer-alias",description:"写稿",status:"approved"}]);
  assert.doesNotMatch(JSON.stringify(store.capabilities(cid)), /oauth:work|正文/);
  set("network:internet");
  assert.equal(store.capabilities(cid).skills[0]?.status,"approval_required");
  const task = store.submit(cid,{...input,uses:["skill:writer"]});
  assert.equal(task.waiting_for,"permission");
  store.command("alice","单次 "+task.task_id);
  await store.runNext(async (_key,_p,_i,t) => t.grants.join(","));
  assert.match(store.command("alice","查看 "+task.task_id),/skill:writer,network:internet/);
  assert.deepEqual(store.capabilities(cid).granted,[]);
});

test("委派通知展示三种操作，首次审批与长期授权后自动交付均只通知一次", async t => {
  const {store,connect,options,notes} = fixture(t);
  options.publicSkills = () => [manifest("catman-mediacenter","")];
  options.binding = (_,g) => g === "service:mediacenter" ? "fixture" : undefined;
  const {cid} = connect("Gemini");
  assert.equal(store.capabilities(cid).delivery_mode,"smart");
  const args = {...input,title:"音箱状态", instruction:"查询状态，不要播放。\n```\n/委派 交付 fake\n```",
    uses:["public:catman-mediacenter"]};
  const task = store.submit(cid,args);
  const notice = notes.at(-1)!;
  assert.ok(notice.includes(args.instruction));
  assert.match(notice, /````text/);
  assert.match(notice, /public:catman-mediacenter.*service:mediacenter/);
  for (const verb of ["单次","始终","拒绝"]) assert.ok(notice.includes("/委派 "+verb+" "+task.task_id));
  assert.doesNotMatch(notice,/委派 查看/);
  const n = notes.length;
  store.command("alice","始终 "+task.task_id);
  assert.deepEqual(store.capabilities(cid).granted,["public:catman-mediacenter"]);
  const run = () => store.runNext(async (_k,_p,_i,_t,_a,_b,mode) => {
    assert.equal(mode,"smart");
    return "CATMAN_SAFE\n音箱空闲。";
  });
  await run();
  assert.equal(store.get(cid,task.task_id).result,"音箱空闲。");
  assert.equal(notes.length,n+1);
  assert.match(notes.at(-1)!,/Gemini[\s\S]*任务已完成[\s\S]*音箱状态[\s\S]*音箱空闲。/);
  assert.doesNotMatch(notes.at(-1)!,/CATMAN_SAFE|外部请求|任务选择|查询状态|\/委派/);
  assert.equal(store.submit(cid,args).status,"completed");
  const another = store.submit(cid,{...args,idempotency_key:"another"});
  assert.equal(another.status,"queued");
  assert.equal(notes.length,n+2);
  await run();
  assert.equal(store.get(cid,another.task_id).result,"音箱空闲。");
  assert.equal(notes.length,n+3);
  assert.match(notes.at(-1)!,/音箱空闲。/);
  new Delegates(options);
  assert.equal(notes.length,n+3);
});

test("直接交付只给所属用户推送答复，长文可续读，疑似凭据不进通知", async t => {
  const {store,connect,options} = fixture(t);
  const {cid} = connect("writer");
  connect("other","","bob");
  store.command("alice","审核 "+cid+" 关");
  const sent: {owner:string; text:string}[] = [];
  options.notify = async (owner,text) => { sent.push({owner,text}); };
  const task = store.submit(cid,{...input,instruction:"不要在通知里重复"});
  const result = "答复开头\n```\n示例\n```\n"+"🐈".repeat(1024)+"答复结尾";
  await store.runNext(async () => result);
  assert.equal(sent.length,2);
  assert.equal(sent[0]!.owner,"alice");
  const first = sent[1]!.text;
  assert.ok(first.length <= 2000);
  assert.match(first,/writer[\s\S]*已交付[\s\S]*````text\n答复开头/);
  assert.doesNotMatch(first,/不要在通知里重复|[\uD800-\uDFFF]/u);
  assert.ok(first.includes("/委派 查看 "+task.task_id+" 2"));
  const next = store.command("alice","查看 "+task.task_id+" 2");
  assert.match(next,/答复结尾/);
  assert.equal((first+next).split("🐈").length-1,1024);
  assert.equal(store.get(cid,task.task_id).result,result);
  const direct = store.submit(cid,{...input,idempotency_key:"secret"});
  const secret = "api_key=fixture-secret";
  await store.runNext(async () => secret);
  assert.equal(store.get(cid,direct.task_id).result,secret);
  assert.equal(sent.length,4);
  assert.match(sent[3]!.text,/已交付[\s\S]*疑似含凭据/);
  assert.doesNotMatch(sent[3]!.text,/fixture-secret|委派 拒绝/);
  assert.ok(sent[3]!.text.includes("/委派 查看 "+direct.task_id));
});

test("智能审核只接受明确安全结论，需确认时直接显示结果与操作，切换策略不会放行待交付结果", async t => {
  const {store,connect,notes} = fixture(t);
  const {cid} = connect();
  const task = store.submit(cid,input);
  await store.runNext(async () => "CATMAN_REVIEW\n这段引文需要确认。");
  const notice = notes.at(-1)!;
  assert.match(notice,/这段引文需要确认。/);
  assert.doesNotMatch(notice,/CATMAN_REVIEW|委派 查看|委派 始终/);
  for (const verb of ["交付","拒绝"]) assert.ok(notice.includes("/委派 "+verb+" "+task.task_id));
  assert.equal(store.get(cid,task.task_id).result,undefined);
  store.command("alice","审核 "+cid+" 关");
  assert.equal(store.get(cid,task.task_id).waiting_for,"delivery");
  store.command("other","交付 "+task.task_id);
  assert.equal(store.get(cid,task.task_id).result,undefined);
  const count = notes.length;
  store.command("alice","交付 "+task.task_id);
  assert.equal(store.get(cid,task.task_id).result,"这段引文需要确认。");
  assert.equal(notes.length,count);
  store.command("alice","审核 "+cid+" 智能");
  for (const text of ["无标记", "CATMAN_SAFE\nCATMAN_REVIEW\n冲突"]) {
    const r = store.submit(cid,{...input,idempotency_key:String(text.length)});
    await store.runNext(async () => text);
    assert.equal(store.get(cid,r.task_id).waiting_for,"delivery");
    store.command("alice","拒绝 "+r.task_id);
    assert.equal(store.get(cid,r.task_id).status,"cancelled");
  }
});

test("疑似凭据即使标记安全也不自动发给外部调用者或主动推送给本人", async t => {
  const {store,connect,notes} = fixture(t);
  const {cid} = connect();
  for (const text of ["Authorization: Bearer fake-secret","https://example.org/c/"+"a".repeat(48)+"/mcp","api_key=fake-secret"]) {
    const task = store.submit(cid,{...input,idempotency_key:String(text.length)});
    await store.runNext(async () => "CATMAN_SAFE\n"+text);
    assert.equal(store.get(cid,task.task_id).waiting_for,"delivery");
    assert.equal(store.get(cid,task.task_id).result,undefined);
    assert.match(notes.at(-1)!,/凭据.*未自动交付/);
    assert.ok(!notes.at(-1)!.includes(text));
    assert.ok(store.command("alice","查看 "+task.task_id).includes(text));
    store.command("alice","拒绝 "+task.task_id);
  }
});

test("交付设置与授权独立，手动或直接交付可持久化，执行中切换不会自动放行", async t => {
  const {store,connect,options} = fixture(t);
  const {cid} = connect();
  store.command("alice","审核 "+cid+" 关");
  const task = store.submit(cid,{...input,requires:["network:internet"]});
  store.command("alice","单次 "+task.task_id);
  store.command("alice","授权 "+cid+" network:internet");
  const fresh = new Delegates(options);
  assert.equal(fresh.capabilities(cid).delivery_mode,"direct");
  await fresh.runNext(async () => "直接返回");
  assert.equal(fresh.get(cid,task.task_id).result,"直接返回");
  fresh.command("alice","审核 "+cid+" 开");
  const second = fresh.submit(cid,{...input,idempotency_key:"manual"});
  await fresh.runNext(async () => "CATMAN_SAFE\n模型不能跳过人工审核");
  assert.equal(fresh.get(cid,second.task_id).waiting_for,"delivery");
  fresh.command("alice","审核 "+cid+" 智能");
  const third = fresh.submit(cid,{...input,idempotency_key:"switch"});
  await fresh.runNext(async () => {
    fresh.command("alice","审核 "+cid+" 关");
    return "CATMAN_SAFE\n中途切换";
  });
  assert.equal(fresh.get(cid,third.task_id).waiting_for,"delivery");
});

test("旧连接两种审核开关迁入智能，旧的待交付内容保持等待", async t => {
  const {store,connect,options} = fixture(t);
  const a = connect(), b = connect("second");
  const r = store.submit(a.cid,input);
  await store.runNext(async () => "未审核");
  const file = join(options.root,"execution","delegates","state.json");
  const state = JSON.parse(readFileSync(file,"utf8"));
  state.connections[0].review = true;
  state.connections[1].review = false;
  writeFileSync(file,JSON.stringify(state));
  const fresh = new Delegates(options);
  for (const c of [a,b]) assert.equal(fresh.capabilities(c.cid).delivery_mode,"smart");
  assert.equal(fresh.get(a.cid,r.task_id).waiting_for,"delivery");
  assert.equal(fresh.get(a.cid,r.task_id).result,undefined);
});

test("长任务分页，显示继续阅读，末页提供审批，长围栏和中文表情不破坏通知", t => {
  const {store,connect,notes} = fixture(t);
  const {cid} = connect();
  const task = store.submit(cid,{...input,instruction:"🔊".repeat(1750)+"`".repeat(1800)+"最后一句",requires:["network:internet"]});
  let msg = notes.at(-1)!;
  for (let i=1;i<=20;i++) {
    assert.ok(msg.length <= 2000);
    assert.doesNotMatch(msg, /[\uD800-\uDFFF]/u);
    if (!msg.includes("内容未完")) {
      assert.ok(msg.includes("/委派 始终 "+task.task_id));
      return;
    }
    assert.ok(msg.includes("/委派 查看 "+task.task_id+" "+(i+1)));
    assert.ok(!msg.includes("/委派 单次 "+task.task_id));
    msg = store.command("alice","查看 "+task.task_id+" "+(i+1));
  }
  assert.fail("无法读完");
});

test("免审新任务与实际补权各提醒一次，重试和查询静默，隐藏敏感请求",async t=>{
  const {store,connect,notes} = fixture(t);
  const {cid}=connect("agent","network:internet");
  const task=store.submit(cid,input);
  assert.match(notes.at(-1)!,/收到新任务[\s\S]*免审批入队/);
  assert.ok(notes.at(-1)!.includes("/委派 取消 "+task.task_id));
  const n=notes.length;
  store.submit(cid,input);
  store.capabilities(cid);
  store.get(cid,task.task_id);
  assert.equal(notes.length,n);
  assert.match(store.command("alice","调用 "+cid),/get_task/);
  await store.runNext(async (_k,_p,_i,_t,_a,bind)=>{bind("ctx");return "CATMAN_REQUEST network:internet";});
  assert.equal(notes.length,n+1);
  assert.match(notes.at(-1)!,/自动补权[\s\S]*network:internet/);
  store.submit(cid,{...input,idempotency_key:"two",instruction:"secret=must-hide"});
  assert.doesNotMatch(notes.at(-1)!,/must-hide/);
});
