import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VERIFY_GRACE_MS,
  decideMemAction,
  parseAnonBytes,
  parseOomKills,
  abortNoticeText,
  memAbortError,
  readMemAbort,
  priorAbortPrefix,
  type MemObservation,
} from "../src/core/mem-watchdog.js";

const base: MemObservation = {
  anonBytes: 0,
  limitBytes: 700 * 1024 * 1024,
  kernelOomKills: 0,
  warned: false,
  procKilled: false,
  msSinceProcKill: 0,
};

/** 按占比造一个观测,免得每条用例都手算字节数。 */
const at = (ratio: number, over: Partial<MemObservation> = {}): MemObservation => ({
  ...base,
  ...over,
  anonBytes: Math.round(base.limitBytes * ratio),
});

test("内存动作覆盖各档边界、重复告警和内核 OOM 优先级", () => {
  for (const [pct, state, expected, reason] of [
    [99, { limitBytes: 0 }, "none"],
    [79, {}, "none"],
    [80, {}, "warn"],
    [80, { warned: true }, "none"],
    [90, {}, "kill-process"],
    [95, {}, "kill-container", "threshold"],
    [50, { kernelOomKills: 1 }, "kill-container", "kernel-oom"],
    [99, { kernelOomKills: 2 }, "kill-container", "kernel-oom"],
  ] as const) {
    const action = decideMemAction(at(pct / 100, state));
    const label = pct + "% " + JSON.stringify(state);
    assert.equal(action.kind, expected, label);
    if (reason) assert.equal(action.kind === "kill-container" && action.reason, reason, label);
  }
});

test("终止进程后先等待，宽限期结束仍无改善才升级", () => {
  const check = (msSinceProcKill: number) => decideMemAction(at(0.9, { procKilled: true, msSinceProcKill }));
  assert.equal(check(VERIFY_GRACE_MS - 1).kind, "none");
  const action = check(VERIFY_GRACE_MS);
  assert.equal(action.kind, "kill-container");
  assert.equal(action.reason, "no-relief");
});

test("cgroup 只统计匿名内存，缺字段不视为零内存", () => {
  const stat = ["anon 123456", "file 999999999", "kernel 4096"].join("\n");
  assert.equal(parseAnonBytes(stat), 123456);
  assert.equal(parseAnonBytes("file 100\nkernel 200"), undefined);
  assert.equal(parseAnonBytes("anon 不是数字"), undefined);
  assert.equal(parseOomKills("low 0\nhigh 0\nmax 3\noom 1\noom_kill 2"), 2);
  assert.equal(parseOomKills("low 0\nhigh 0"), 0);
});

test("中止通知区分用户取消、内存超限与内核 OOM，提示可继续会话", () => {
  const step = "grep 大文件";
  for (const reason of [undefined, "threshold", "kernel-oom", "no-relief"] as const) {
    const text = abortNoticeText(reason && { reason, step, pct: 97, limit: "700m" });
    assert.match(text, /会话没丢/, String(reason));
    assert.match(text, /接着说/, String(reason));
    if (!reason) {
      assert.match(text, /按你的要求/);
      assert.doesNotMatch(text, /内存/);
    } else {
      assert.match(text, /内存/);
      assert.match(text, /grep 大文件/);
      assert.match(text, /重发/);
      if (reason === "kernel-oom") assert.match(text, /内核/);
    }
  }
});

test("中止凭据能被认出来,而普通错误认不出", () => {
  // 网关靠它分岔。认错的后果是把内存中止说成"你取消了",用户会直接重发再死一次。
  const info = { reason: "threshold" as const, step: "X", pct: 96, limit: "700m" };
  assert.deepEqual(readMemAbort(memAbortError(info)), info);
  assert.equal(readMemAbort(new Error("别的错")), undefined);
  assert.equal(readMemAbort(undefined), undefined);
  assert.equal(readMemAbort("字符串"), undefined);
});

test("前情注入:说清上一回合怎么死的,并点名那个悬空的工具调用", () => {
  // 被硬杀之后 transcript 末尾留下一个有调用、没结果的 tool_use。resume 上去的
  // 大脑看到的是一个没有下文的调用 —— 而用户往往只回一句"继续"。
  // 没有这段前情,它大概率原样再撞一次。
  const p = priorAbortPrefix({ reason: "threshold", step: "Bash: grep 大文件", pct: 97, limit: "700m" });
  assert.match(p, /上一回合/);
  assert.match(p, /grep 大文件/);
  assert.match(p, /再死一次/);       // 话要说硬,不然"继续"两个字就把它带回坑里
  assert.ok(p.endsWith("\n\n"));     // 是前缀,后面要接用户原话
});
