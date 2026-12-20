import { createServer } from "node:http";
import { TurnTokens } from "../src/core/turn-tokens.js";
import { ExecutionApi } from "../src/dashboard/api-execution.js";
import { CapabilityBroker } from "../src/core/execution/broker.js";
import { tenantId } from "../src/core/execution/contexts.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { CollaborationManager } from "../src/core/collaboration/manager.js";
import { Store, type Job } from "../src/core/collaboration/store.js";
import { executionFixture } from "./helpers/execution.js";
import type { AgentRunOptions } from "../src/core/agent.js";
import { RuntimeManager } from "../src/core/execution/runtime.js";

function setup(t:TestContext) {
  const f=executionFixture();
  const owner="user:one";
  const c=f.contexts.chat(owner);
  f.contexts.started(c.id,c.sdkSessionId,"claude");
  writeFileSync(join(f.contexts.paths(c).transcripts,c.sdkSessionId+".jsonl"),"{}\n");
  const caller={userKey:owner,contextId:c.id,harness:"claude" as const};
  const calls: AgentRunOptions[]=[];
  const wake:string[]=[],notices:string[]=[];
  let free=true, available=true;
  let manager:CollaborationManager;
  let wait:Promise<void>|undefined;
  const runtimes=new RuntimeManager(f.config,f.contexts,{...f.options,
    delegation:(key,id)=>manager.scope(key,id),
    docker:async(args,env)=>args[0]==="network" ? "true" : f.options.docker(args,env)});
  function create() {
    return new CollaborationManager({
      contexts:f.contexts,runtimes, reminderEvery:4,
      catalog:{entries:()=>[],resolveModelChoice:(name,harness)=>({ok:true,harness,model:name.split(":")[1]!,switchedHarness:false})},
      allowlist:()=>undefined,admitted:u=>u===owner,notify:async(_,text)=>{notices.push(text);},
      slot(){ if (!free) return; free=false; return Promise.resolve(()=>{free=true;}); },
      wake(ctx,text,begin) {
        if (!available || !free) return;
        assert.equal(ctx.id,c.id);
        assert.ok(begin()); wake.push(text); free=false;
        return Promise.resolve(true).finally(()=>{free=true;});
      },
      agent:{async run(text,opts={}) {
        calls.push(opts);
        opts.onModel?.(opts.model!);
        const ctx=opts.context!;
        if (opts.harness==="claude") {
          const r=await runtimes.ensure(ctx,opts.harness);
          assert.equal(r.admin,false);
          assert.deepEqual(runtimes.delegation(r)?.grants,[]);
          assert.equal(manager.scope(ctx.userKey,c.id),undefined);
        }
        f.contexts.started(ctx.id,ctx.sdkSessionId,opts.harness);
        if (wait) await wait;
        if(text==="lost") throw Error("CONTEXT_LOST");
        return {sessionId:ctx.sdkSessionId,text:"reply "+text,isError:text==="fail"};
      }},
    });
  }
  manager=create();
  t.after(()=>{manager.stop();f.cleanup();});
  const api=(path:string,input?:Record<string,unknown>,who=caller):any=>manager.api(who,input?"POST":"GET",path,input??{});
  const request={purpose:"验证假设",members:[{memberId:"A",harness:"claude",model:"one"},{memberId:"B",harness:"codex",model:"two"}]};
  const id=api("requests",request).groupId;
  const group="groups/"+id;
  const cmd=(action:string)=>manager.command(owner,action,id);
  const send=(key:string,...texts:string[])=>api(group+"/batches",{idempotencyKey:key,items:texts.map((text,i)=>({text,memberId:i?"B":"A"}))});
  const tick=async(n=1)=>{for(let i=0;i<n;i++){manager.tick();await flush();}};
  return {get manager(){return manager;},f,owner,c,caller,api,group,id,cmd,send,tick,calls,wake,notices,request,
    approve:async()=>{cmd("approveCollab");await tick();},
    mute:()=>manager.pause(c.id),enable:(v:boolean)=>{available=v;},
    gate:(v:Promise<void>)=>{wait=v;}, restart:()=>{manager.stop();manager=create();},
    pause:()=>manager.pause(c.id,true),prune:()=>manager.prune(0)};
}

test("审批限定 owner，拒绝伪造角色、跨会话访问和幂等键冲突",async t=>{
  const h=setup(t);
  assert.match(h.notices[0]!,/批准协作/);
  assert.equal(h.api("requests",h.request).groupId,h.id);
  assert.throws(()=>h.send("one","q"));
  assert.throws(()=>h.api(h.group+"/approve",{}));
  const other=h.f.contexts.chat(h.owner);
  assert.throws(()=>h.api(h.group,undefined,{...h.caller,contextId:other.id}));
  await h.approve();
  assert.equal(h.wake.length,1);
  const r=h.send("one","q");
  assert.deepEqual(h.send("one","q"),r);
  assert.throws(()=>h.send("one","changed"),/幂等/);
  await h.tick(4);
  assert.equal(h.calls.length,1);
  assert.equal(h.wake.length,2);
  assert.equal(h.api(h.group+"/messages/"+r.messages[0].messageId).text,"reply q");
});

test("单名额异构 all、部分失败、休眠与重启后恢复，超过 8 次派单和 3 次唤醒仍继续",async t=>{
  const h=setup(t);
  await h.approve();
  h.send("one","A1","fail");
  await h.tick();
  assert.equal(h.wake.length,1);
  await h.tick(2);
  assert.match(h.wake[1]!,/reply A1/); assert.match(h.wake[1]!,/failed/);
  assert.deepEqual(h.calls.map(o=>o.harness),["claude","codex"]);
  assert.equal(h.f.containers.size,0);
  const run=h.f.calls.find(c=>c.args[0]==="run")!;
  assert.ok(run.args.includes("catman-delegates"));
  assert.equal(run.env?.CATMAN_COLLAB_MEMBER,"1");
  assert.ok(!run.args.some(arg => /,dst=\/catman-src(?:,|$)/.test(arg)));
  assert.ok(!run.args.some(arg=>arg.includes("/tenants/"+tenantId(h.owner)+"/")));
  h.restart();
  for(let i=0;i<10;i++) { h.send("next"+i,"followup"); await h.tick(2); }
  assert.equal(h.calls.length,12);
  assert.equal(h.wake.length,12);
  assert.equal(h.calls.at(-1)?.resumeSessionId,h.calls[0]?.context?.sdkSessionId);
  assert.equal(h.api(h.group).rounds,24);
  assert.equal(h.api(h.group).members[0].verification,"confirmed");
  assert.equal(h.notices.length,7);
  assert.equal(h.api(h.group+"/events").length,12);
});

test("主动回收暂停唤醒，重启不丢结果，manual 不唤醒，关闭后不复活",async t=>{
  const h=setup(t); await h.approve();
  h.send("first","original"); h.mute(); await h.tick(3);
  h.restart(); await h.tick(2); assert.equal(h.wake.length,1);
  h.cmd("resumeCollab"); await h.tick(3); assert.match(h.wake[1]!,/original/);
  h.api(h.group+"/batches",{idempotencyKey:"manual",wake:"manual",items:[{memberId:"B",text:"quiet"}]});
  await h.tick(3); assert.equal(h.wake.length,2);
  h.send("last","pending"); h.cmd("endCollab"); await h.tick(2);
  assert.throws(()=>h.send("again","q")); assert.equal(h.calls.length,2);
  h.prune(); assert.equal(h.f.contexts.all().length,1);
});

test("取消抢先提交终态，迟到回复不能覆盖，丢失历史后拒绝新请求",async t=>{
  const h=setup(t); await h.approve();
  let done!:()=>void;
  h.gate(new Promise(resolve=>{done=resolve;}));
  const m=h.send("a","slow").messages[0].messageId;
  await h.tick();
  assert.equal(h.api(h.group+"/messages/"+m).state,"running");
  h.pause(); done(); await h.tick(3);
  assert.equal(h.api(h.group+"/messages/"+m).state,"cancelled");
  assert.equal(h.wake.length,1);
  h.cmd("resumeCollab");await h.tick();
  h.send("b","lost");await h.tick(2);
  assert.throws(()=>h.send("c","new"),/参数无效|CONTEXT_LOST/);
});

test("崩溃恢复只中断已领取的请求，不重跑未知操作，保留未开始的队列", t=>{
  const h=setup(t);
  h.cmd("approveCollab");h.send("batch","a","b");
  const a=new Store(h.f.config.dataDir);
  const [first]=a.rows<Job>("SELECT * FROM jobs ORDER BY rowid");
  assert.ok(a.claim(first!)); a.db.close();
  const b=new Store(h.f.config.dataDir);
  assert.deepEqual(b.rows<Job>("SELECT status FROM jobs ORDER BY rowid").map(j=>j.status),["interrupted","queued"]);
  assert.equal(b.unread(b.get(h.id)!).length,0);
  b.db.close();
});

test("运行时 API 只接受主聊天正在执行的回合，HTTP 无审批权，旧令牌失效",async t=>{
  const h=setup(t);
  const turns=new TurnTokens();
  const {config,contexts,runtimes}=h.f;
  const broker=new CapabilityBroker(join(config.dataDir,"execution/shared-tools.json"),runtimes,()=>false);
  const api=new ExecutionApi({config,contexts,runtimes,broker,turns,collab:h.manager,isAdmin:()=>false});
  const server=createServer((req,res)=>{void api.handle(req,res,new URL(req.url!,"http://localhost"),false);});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const addr=server.address();assert.ok(addr && typeof addr!=="string");
  const r=await runtimes.ensure(h.c,"claude");
  const call=(route:string,method="GET")=>fetch("http://127.0.0.1:"+addr.port+"/api/runtime/collab/"+route,
    {headers:{"X-Catman-Runtime":r.token},method});
  try {
    assert.equal((await call("groups")).status,403);
    const turn=turns.mint(h.owner);
    turn.ctx.contextId=h.c.id;turn.ctx.progress.running=Date.now();
    assert.equal((await call(h.group)).status,200);
    assert.equal((await call("requests/"+h.id+"/approve","POST")).status,404);
    assert.equal((await call(h.group+"/batches","POST")).status,403);
    assert.equal(h.api(h.group).state,"pending");
    turn.revoke();
    await runtimes.reclaim(h.owner,h.c.id);
    assert.equal((await call("groups")).status,401);
  } finally {server.closeAllConnections();server.close();await broker.close();}
});

test("each 逐个投递，manual 静默，重试同一幂等键不会多计费",async t=>{
  const h=setup(t);await h.approve();
  const batch={idempotencyKey:"each",wake:"each",items:[{memberId:"B",text:"r1"},{memberId:"A",text:"r2"}]};
  h.api(h.group+"/batches",batch);
  await h.tick(5);
  assert.equal(h.wake.length,3);
  assert.match(h.wake[1]!,/r1/);assert.doesNotMatch(h.wake[1]!,/r2/);
  assert.match(h.wake[2]!,/r2/);
  h.api(h.group+"/batches",batch);
  await h.tick(3);assert.equal(h.calls.length,2);
});

test("运行时容量耗尽时排队，取消与关闭不启动容器",async t=>{
  const h=setup(t);await h.approve();
  const before=h.f.config.maxActiveRuntimes;
  h.f.config.maxActiveRuntimes=0;
  const msg=h.send("block","pending").messages[0].messageId;
  await h.tick(2);
  assert.equal(h.api(h.group).members[0].waitingFor,"runtime");
  h.api(h.group+"/messages/"+msg+"/cancel",{});
  h.f.config.maxActiveRuntimes=before;
  await h.tick(2);assert.equal(h.calls.length,0);
  assert.match(h.wake.at(-1)!,/cancelled/);
  h.api(h.group+"/members/B/close",{});
  assert.throws(()=>h.send("again","a","b"));
  assert.equal(h.api(h.group).members[0].queued,0);
});

test("显式截止时间只终止目标批次，长推理和全天讨论没有隐含截止时间",async t=>{
  const h=setup(t);await h.approve();
  let done!:()=>void;
  h.gate(new Promise(resolve=>{done=resolve;}));
  h.send("long","slow");
  await h.tick();
  const clock=Date.now;
  const later=clock()+86400_000;
  try {
    const batch=h.api(h.group+"/batches",{idempotencyKey:"expires",items:[{memberId:"B",text:"due"}],deadlineAt:new Date(clock()+60000).toISOString()});
    Date.now=()=>later;
    await h.tick(2);
    assert.equal(h.api(h.group+"/messages/"+batch.messages[0].messageId).state,"timed_out");
    assert.equal(h.calls[0]!.abortController!.signal.aborted,false);
    assert.equal(h.api(h.group).state,"active");
    assert.equal(h.notices.filter(text=>text.includes("暂无新进展")).length,1);
  } finally {Date.now=clock;done();await flush();}
});

test("拒绝、过期和原主会话重绑均阻止派单",async t=>{
  const h=setup(t);
  h.cmd("denyCollab");assert.throws(()=>h.send("no","q"));
  const next=h.api("requests",h.request);
  const clock=Date.now;
  try {
    Date.now=()=>clock()+301000;
    h.manager.command(h.owner,"approveCollab",next.groupId);
    assert.equal(h.api("groups/"+next.groupId).state,"expired");
  } finally { Date.now=clock; }
  const last=h.api("requests",h.request);
  h.manager.command(h.owner,"approveCollab",last.groupId);
  h.f.contexts.rebindHarness(h.c.id,"codex");
  await h.tick(2);
  assert.equal(h.calls.length,0);
  assert.throws(()=>h.api("groups/"+last.groupId));
});
