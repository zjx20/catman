import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PassThrough } from "node:stream";
import { setImmediate as flush } from "node:timers/promises";
import { AcpSession } from "../src/core/execution/acp-session.js";
import { liveTurns, modelRequest } from "../src/core/execution/turn-diagnostics.js";

const context = "c_watchdog";
function peer(t: TestContext, handshake = true) {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
  const logs: string[] = [];
  t.mock.method(console, "info", (value: string) => { logs.push(value); });
  const stdin = new PassThrough(), stdout = new PassThrough();
  let stopped = 0;
  const calls: string[] = [], prompts: number[] = [];
  const send = (msg: object) => stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const reply = (id: number, result: object) => send({ id, result });
  const update = (update: object) => send({ method: "session/update", params: { sessionId: "sid", update } });
  stdin.on("data", data => {
    const { method, id } = JSON.parse(String(data));
    calls.push(method);
    if (method === "initialize" && handshake) reply(id, { protocolVersion: 1 });
    if (method === "session/new") reply(id, { sessionId: "sid" });
    if (method === "session/prompt") prompts.push(id);
  });
  const session = new AcpSession(() => ({
    stdin, stdout, kill() {}, onError() {}, onExit() {},
  }), {
    cwd: ".", logLabel: context, steeringMethod: "session/prompt", onClose() {},
    stopAgent: async () => { stopped++; },
  });
  t.after(() => session.close());
  const controller = new AbortController();
  const run = session.run({ prompt: "SECRET_INPUT", attachments: [], signal: controller.signal });
  const snapshot = () => liveTurns.get(context)!.snapshot() as Record<string, unknown>;
  return { logs, session, run, snapshot, calls, prompts, send, reply, update, controller, stopped: () => stopped };
}

for (const phase of ["setup", "prompt", "steers"]) {
  test("ACP 无回复自动释放，先快照且不重发 " + phase, async t => {
    const p = peer(t, phase !== "setup");
    await flush();
    if (phase === "steers") {
      assert.ok(p.session.feed("SECRET_FEED", []));
      p.reply(p.prompts[0]!, { stopReason: "end_turn" });
      await flush();
      assert.ok(p.session.feed("SECRET_QUEUED", []));
      assert.equal(p.snapshot().inFlightSteers, 1);
      assert.equal(p.snapshot().followUps, 2);
    }
    assert.equal(p.snapshot().phase, phase);
    assert.equal(p.snapshot().rpcPending, 1);
    t.mock.timers.tick(90_000);
    if (phase !== "setup") {
      assert.equal(p.session.busy, true);
      t.mock.timers.tick(210_000);
    }
    await assert.rejects(p.run, /无进展/);
    assert.equal(p.session.busy, false);
    assert.equal(p.session.alive, false);
    assert.equal(p.stopped(), 1);
    assert.equal(liveTurns.has(context), false);
    assert.equal(p.prompts.length, phase === "setup" ? 0 : phase === "steers" ? 2 : 1);
    if (phase !== "setup") assert.ok(p.calls.includes("session/cancel"));
    const stalled = p.logs.findIndex(l => l.includes("acp.stall") && l.includes('"expired":true'));
    assert.ok(stalled >= 0 && stalled < p.logs.findIndex(l => l.includes("acp.end")));
    assert.doesNotMatch(p.logs.join(""), /SECRET/);
  });
}

test("长工具、授权与有效模型流量分别延长等待，日志不含正文", async t => {
  const p = peer(t);
  await flush();
  p.update({ sessionUpdate: "tool_call", toolCallId: "SECRET_ID", title: "SECRET_TITLE" });
  t.mock.timers.tick(360_000);
  assert.equal(p.snapshot().phase, "tool");
  p.update({ sessionUpdate: "tool_call_update", toolCallId: "SECRET_ID", status: "completed" });
  const live = liveTurns.get(context)!;
  live.waitingForApproval = () => true;
  t.mock.timers.tick(360_000);
  assert.equal(p.snapshot().phase, "approval");
  live.waitingForApproval = () => false;
  const failed = modelRequest(context, "gemini");
  failed.headers(429);
  failed.end("complete");
  const model = modelRequest(context, "gemini");
  model.headers(200);
  for (let i = 0; i < 4; i++) {
    model.chunk();
    t.mock.timers.tick(100_000);
    assert.equal(p.snapshot().upstreamPending, 1);
  }
  model.end("complete");
  assert.equal(p.snapshot().upstreamPending, 0);
  p.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET_OUTPUT" } });
  p.reply(p.prompts[0]!, { stopReason: "end_turn" });
  assert.equal((await p.run).text, "SECRET_OUTPUT");
  assert.match(p.logs.join(""), /possibleRetryOf/);
  assert.doesNotMatch(p.logs.join(""), /SECRET/);
});

test("追加结果不明或手工取消，均不重新交付", async t => {
  for (const abort of [false, true]) await t.test(String(abort), async t => {
    const p = peer(t);
    await flush();
    assert.ok(p.session.feed("SECRET", []));
    if (abort) p.controller.abort(new Error("用户取消"));
    else p.send({ id: p.prompts[1], error: { code: -32603, message: "SECRET" } });
    await assert.rejects(p.run, /未自动重发|用户取消/);
    assert.equal(p.stopped(), 1);
    assert.equal(p.prompts.length, 2);
    assert.doesNotMatch(p.logs.join(""), /SECRET/);
  });
});
