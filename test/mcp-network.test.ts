import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RuntimeManager } from "../src/core/execution/runtime.js";
import { networkPeers, networkTarget, openNetwork } from "../src/core/mcp/network.js";
import { executionFixture } from "./helpers/execution.js";

const internet = ["network:internet"], local = ["network:internal"];
test("公网域名仅交给出口解析，拒绝私网地址、网关和非成员，内网仍复核 DNS", async () => {
  const peers = networkPeers("audio 172.18.0.9/16\ncatman 172.18.0.2/16\ncatwalk 172.18.0.3/16\nctrl 172.18.0.4/16", "ctrl");
  assert.deepEqual([...peers], [["audio","172.18.0.9"]]);
  const check = (url: string, grants: string[], answers: string[] = []) =>
    networkTarget(new URL(url), grants, peers, async () => answers);
  assert.deepEqual(await networkTarget(new URL("https://docs.google.com"),internet,peers,
    async () => assert.fail("公网域名不能由本机解析")), {kind:"internet",authority:"docs.google.com:443"});
  assert.deepEqual(await check("http://1.1.1.1", internet), {kind:"internet",authority:"1.1.1.1:80"});
  assert.deepEqual(await check("http://audio:8080", local, ["172.18.0.9"]), {kind:"internal",host:"172.18.0.9",port:8080});
  for (const url of ["http://localhost","http://127.1","http://[::1]","http://[::ffff:10.0.0.1]",
    "https://192.168.1.2","http://172.18.0.9", "http://169.254.169.254", "https://100.64.0.1",
    "http://catwalk:1088","http://catman","https://example.org:8080","ftp://example.org",
    "http://catwalk.","https://host.docker.internal","https://x.localhost.","http://router.lan","https://printer.local",
    "https://host.home.arpa","http://bad..example.org","http://user@example.org","https://[2001::1]"]) {
    await assert.rejects(check(url,[...local,...internet],["1.1.1.1"]));
  }
  await assert.rejects(check("https://docs.google.com", local));
  await assert.rejects(check("http://audio", local, ["172.18.0.8"]));
  await assert.rejects(check("http://audio", internet, ["172.18.0.9"]));
  await assert.rejects(check("http://example.org", local, ["1.1.1.1"]));
  await assert.rejects(check("https://example.org", [], ["1.1.1.1"]));
});

test("公网 HTTP 和 CONNECT 只经固定代理，过滤认证头，代理拒绝及断开不回退直连", {timeout:8000}, async t => {
  const dir = mkdtempSync(join(tmpdir(),"mcp-out-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const received: {url?:string; host?:string; leaked:boolean}[] = [];
  const observe = (req: import("node:http").IncomingMessage) => received.push({
    url:req.url,host:req.headers.host,
    leaked:!!(req.headers["proxy-authorization"] || req.headers["x-catman-runtime"]),
  });
  const proxy = createServer((req,res) => { observe(req); res.end("proxy"); });
  proxy.on("connect",(req,socket) => {
    observe(req);
    if (req.url === "deny.invalid:443") {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\nhello");
    socket.on("data", data=>socket.write(data));
  });
  proxy.listen(0,"127.0.0.1");
  await once(proxy,"listening");
  const addr = proxy.address(); assert.ok(addr && typeof addr !== "string");
  const abort = new AbortController();
  const scope = {parent:"alice",grants:internet,signal:abort.signal};
  const stop = await openNetwork(dir,scope,new Map(),()=>scope,undefined,{host:addr.address,port:addr.port});
  t.after(()=>{ stop(); proxy.closeAllConnections(); proxy.close(); });
  const socketPath = join(dir,"network.sock");
  const get = (path:string) => new Promise<[number|undefined,string]>((resolve,reject) => {
    request({socketPath,path,agent:false,headers:{host:"wrong","proxy-authorization":"fake","x-catman-runtime":"fake"}},
      res=>{ let body=""; res.on("data",b=>body+=b).on("end",()=>resolve([res.statusCode,body])); })
      .on("error",reject).end();
  });
  async function tunnel(authority:string, until:string) {
    const client=connect(socketPath);
    t.after(()=>{client.destroy();});
    client.write("CONNECT "+authority+" HTTP/1.1\r\nHost: wrong\r\nProxy-Authorization: fake\r\nX-Catman-Runtime: fake\r\n\r\nprobe");
    let message="";
    while (!message.includes(until)) message += (await once(client,"data"))[0].toString();
    return {client,message};
  }
  assert.equal((await get("http://127.0.0.1/"))[0],403);
  assert.match((await tunnel("private.local:443","\r\n\r\n")).message,/^HTTP\/1.1 403/);
  assert.equal(received.length,0);
  const path="http://public.invalid/doc?a=1&b=%2F";
  assert.deepEqual(await get(path),[200,"proxy"]);
  assert.match((await tunnel("deny.invalid:443","\r\n\r\n")).message,/^HTTP\/1.1 502/);
  const result=await tunnel("docs.google.com:443","probe");
  assert.match(result.message,/^HTTP\/1.1 200 .*\r\n\r\nhelloprobe$/);
  assert.deepEqual(received,[
    {url:path,host:"public.invalid",leaked:false},
    {url:"deny.invalid:443",host:"deny.invalid:443",leaked:false},
    {url:"docs.google.com:443",host:"docs.google.com:443",leaked:false},
  ]);
  proxy.close();
  assert.equal((await get(path))[0],502);
  assert.match((await tunnel("public.invalid:443","\r\n\r\n")).message,/^HTTP\/1.1 502/);
  const done=once(result.client,"close");
  abort.abort();
  await done;
});

test("任务独享代理转发 HTTP 和 CONNECT，收回时切断在途连接", { timeout: 8000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(),"mcp-net-"));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const upstream = createServer((req,res) => {
    res.end(JSON.stringify({host:req.headers.host, path:req.url, proxy:req.headers["proxy-authorization"]}));
  });
  upstream.listen(0,"127.0.0.1");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  await once(upstream,"listening");
  const addr = upstream.address(); assert.ok(addr && typeof addr !== "string");
  const authority = "localhost:" + addr.port;
  const abort = new AbortController();
  const scope = {parent:"a", grants:local, signal:abort.signal};
  const close = await openNetwork(dir, scope, new Map([["localhost","127.0.0.1"]]), () => scope);
  t.after(close);
  const socketPath = join(dir,"network.sock");
  const get = (path: string) => new Promise<{status?:number; body:string}>((resolve,reject) => {
    request({socketPath,path, agent:false, headers: { host:"wrong", "proxy-authorization": "secret" }}, res => {
      let body = "";
      res.on("data", b => body += b).on("end", () => resolve({status:res.statusCode,body}));
    }).on("error", reject).end();
  });
  assert.equal((await get("http://127.0.0.1/")).status,403);
  const result = await get("http://" + authority + "/test?a=1");
  assert.equal(result.status,200);
  assert.deepEqual(JSON.parse(result.body),{host:authority,path:"/test?a=1"});
  const socket = connect(socketPath);
  t.after(() => { socket.destroy(); });
  socket.write("CONNECT " + authority + " HTTP/1.1\r\nHost: "+authority+"\r\n\r\n");
  assert.match(String((await once(socket,"data"))[0]), /200 Connection Established/);
  const done = once(socket,"close");
  abort.abort();
  await done;
  assert.equal(existsSync(socketPath),false);
});

test("批准联网依然只挂内部网络，按任务注入代理和音箱适配，结束即清理", async t => {
  const f = executionFixture();
  t.after(() => f.cleanup());
  let grants = internet;
  const mgr = new RuntimeManager(f.config, f.contexts, {...f.options, delegation: () => ({parent:"a",grants}),
    docker: async (args, env) => args[0] === "network" ?
      (args.at(-1) === "mynet" ? "mediacenter 172.18.0.9/16" : "true") : f.options.docker(args,env) });
  t.after(() => mgr.close());
  for (grants of [internet,local,[...local,...internet],["service:mediacenter"]]) {
    const child = f.contexts.chat("delegate:123:worker");
    const r = await mgr.ensure(child);
    const launch = f.calls.filter(c => c.args[0] === "run").at(-1)!;
    assert.ok(launch.args.includes("catman-delegates"));
    assert.ok(!launch.args.includes("mynet") && !launch.args.includes("--add-host"));
    const media = grants.includes("service:mediacenter");
    assert.equal(launch.env?.HTTP_PROXY,media ? undefined : "http://127.0.0.1:18792");
    assert.equal(launch.env?.HTTPS_PROXY,launch.env?.HTTP_PROXY);
    assert.equal(launch.env?.MC_URL,media ? "http://127.0.0.1:18792" : undefined);
    if (!media) assert.ok(launch.env?.NO_PROXY?.split(",").includes("catman"));
    const socket = join(f.config.dataDir,"execution/projections",child.id,r.container.slice(-16),"network.sock");
    assert.ok(existsSync(socket));
    await mgr.stop(child.id,"done", true);
    assert.ok(!existsSync(socket));
  }
});

test("音箱客户端关闭系统代理时，MC_URL 仍通过 Worker 回环及任务 socket 到达获准的服务", { timeout:8000 }, async t => {
  const { startDelegateProxy, proxyPort } = await import("../src/core/execution/worker-network.js");
  const dir = mkdtempSync(join(tmpdir(),"mc-proxy-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const backend = createServer((req,res) => {
    if (req.url === "/redirect") { res.writeHead(302,{location:otherUrl}); res.end(); return; }
    let body = "";
    req.on("data", b => body += b);
    req.on("end", () => res.end(JSON.stringify({host:req.headers.host,body,path:req.url,method:req.method})));
  });
  backend.listen(0,"127.0.0.1");
  t.after(() => { backend.closeAllConnections(); backend.close(); });
  await once(backend,"listening");
  const addr = backend.address(); assert.ok(addr && typeof addr !== "string");
  let otherHits = 0;
  const other = createServer((_req,res) => { otherHits++; res.end(); });
  other.listen(0,"127.0.0.1"); await once(other,"listening");
  t.after(() => { other.closeAllConnections(); other.close(); });
  const oa = other.address(); assert.ok(oa && typeof oa !== "string");
  const otherUrl = "http://127.0.0.1:" + oa.port;
  const {CapabilityBroker} = await import("../src/core/execution/broker.js");
  const scope = {parent:"a", grants:["service:mediacenter"], bindings:{} as Record<string,string>};
  const broker = new CapabilityBroker(join(dir,"tools.json"),
    {delegation:()=>scope} as unknown as RuntimeManager,()=>false);
  t.after(async () => {await broker.close();});
  broker.configure({mcp:{}, services:{mediacenter:{url:"http://127.0.0.1:"+addr.port}, other:{url:otherUrl}}});
  scope.bindings["service:mediacenter"] = broker.delegatedVersion("a","service:mediacenter")!;
  const runtime = {userKey:"delegate:a:worker"} as import("../src/core/execution/runtime.js").RuntimeRecord;
  const close = await openNetwork(dir,scope,new Map(),() => scope,(req,res,path) => broker.proxy(req,res,runtime,path));
  t.after(close);
  const worker = await startDelegateProxy(join(dir,"network.sock"),0);
  t.after(() => { worker.close(); });
  const at = worker.address(); assert.ok(at && typeof at !== "string");
  const body = JSON.stringify({text:"测试"});
  const reply = await new Promise<string>((resolve,reject) => {
    request({host:"127.0.0.1",port:at.port,method:"POST",path:"/api/tts/speak",agent:false,
      headers:{host:"127.0.0.1:"+proxyPort,"content-type":"application/json"}}, res => {
      let content = "";
      res.on("data", b => content += b).on("end", () => resolve(content));
    }).on("error",reject).end(body);
  });
  assert.deepEqual(JSON.parse(reply),{host:"127.0.0.1:"+addr.port,body,path:"/api/tts/speak",method:"POST"});
  const blocked = (path:string) => new Promise<number|undefined>((resolve,reject) => {
    request({host:"127.0.0.1",port:at.port,path,agent:false,headers:{host:"127.0.0.1:"+proxyPort}},res=>{
      res.resume(); resolve(res.statusCode);
    }).on("error",reject).end();
  });
  assert.equal(await blocked(otherUrl+"/status"),403);
  assert.equal(await blocked("/redirect"),403);
  broker.configure({mcp:{},services:{mediacenter:{url:otherUrl}}});
  assert.equal(await blocked("/changed"),403);
  assert.equal(otherHits,0);
});
