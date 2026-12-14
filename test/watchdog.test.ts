import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_THRESHOLDS,
  IGNITION_INTERVAL_MS,
  decide,
  shouldIgnite,
  type ContainerState,
  type WatchdogObservation,
} from "../src/rescue/watchdog.js";

/**
 * 看门狗的决策表。
 *
 * 它是这套系统里最危险的自动动作(在没有人的情况下换掉线上版本),所以每条规则
 * 逐条钉死。判错的看门狗比没有看门狗糟:它会在系统健康时反复回退,
 * 把一次小抖动放大成"版本一直在变"。
 */

const NOW = 10_000_000;

const OK: ContainerState = { running: true, restarts: 0, since: NOW - 3_600_000 };
const CRASHING: ContainerState = { running: false, restarts: 5, since: NOW - 60_000 };

function obs(over: Partial<WatchdogObservation> = {}): WatchdogObservation {
  return {
    primary: OK,
    courier: OK,
    currentIsStable: true,
    remainingHistory: 2,
    demotedSteps: 0,
    hasPinnedPrev: true,
    courierFellBack: false,
    diskGcRan: false,
    ...over,
  };
}

function decision(over: Partial<WatchdogObservation>) {
  const action = decide(obs(over), NOW);
  assert.ok(action.why.length > 0, action.kind);
  return action;
}

test("部署锁有效时禁止降级、切换信使和清盘，过期后恢复处理", () => {
  const { lockStaleMs } = DEFAULT_THRESHOLDS;
  assert.ok(lockStaleMs > 30 * 60_000, "部署锁必须覆盖观察期");
  for (const fault of [{ primary: CRASHING }, { courier: CRASHING }, { diskFreeMb: 500 }]) {
    const action = decision({ ...fault, lockHeartbeatAt: NOW - lockStaleMs + 1 });
    assert.equal(action.kind, "none", JSON.stringify(fault));
    assert.match(action.why, /部署锁/);
  }
  assert.equal(decision({ primary: CRASHING, lockHeartbeatAt: NOW - lockStaleMs }).kind, "demote");
});

test("信使崩溃只在主人格正常且有未尝试的 pinned-prev 时回退", () => {
  assert.equal(decision({ courier: CRASHING }).kind, "courier-fallback");
  for (const [condition, reason] of [
    [{ primary: CRASHING }, /环境问题/],
    [{ primary: { ...OK, running: false } }, /环境问题/],
    [{ hasPinnedPrev: false }, /pinned-prev/],
    [{ courierFellBack: true }, /不是版本问题/],
  ] as const) {
    const action = decision({ courier: CRASHING, ...condition });
    assert.equal(action.kind, "alert", JSON.stringify(condition));
    assert.match(action.why, reason);
  }
});

test("主人格连续崩溃逐级回退，耗尽已验证历史后只报警", () => {
  for (const demotedSteps of [0, 1]) {
    const action = decision({ primary: CRASHING, demotedSteps, currentIsStable: demotedSteps === 0 });
    assert.equal(action.kind, "demote");
    assert.equal(action.step, demotedSteps + 1);
  }
  const exhausted = decision({ primary: CRASHING, remainingHistory: 1, demotedSteps: 1 });
  assert.equal(exhausted.kind, "alert");
  assert.match(exhausted.why, /没有可退|环境问题/);
});

test("主人格正常退出，只有持续停机达到阈值才降级", () => {
  const since = NOW - DEFAULT_THRESHOLDS.cleanStoppedMs;
  const stopped = { ...OK, running: false, since };
  assert.equal(decision({ primary: { ...stopped, since: since + 1 } }).kind, "none");
  const action = decision({ primary: stopped });
  assert.equal(action.kind, "demote");
  assert.match(action.why, /干净地停着/);
});

test("读不到余量不清盘，磁盘告急优先清理一次，仍不足时报警", () => {
  assert.equal(decision({}).kind, "none");
  assert.equal(decision({ diskFreeMb: 500, courier: CRASHING }).kind, "disk-gc");
  const action = decision({ diskFreeMb: 500, diskGcRan: true });
  assert.equal(action.kind, "alert");
  assert.match(action.why, /不是旧 release/);
});

test("每周点火覆盖首次、间隔边界、部署互斥和启动冷却", () => {
  const base = {
    now: NOW, lockStaleMs: DEFAULT_THRESHOLDS.lockStaleMs,
    lastRanAt: undefined, kickedAt: undefined, lockHeartbeatAt: undefined,
  };
  assert.equal(shouldIgnite(base), true);
  assert.equal(shouldIgnite({ ...base, lastRanAt: NOW - IGNITION_INTERVAL_MS + 1 }), false);
  assert.equal(shouldIgnite({ ...base, lastRanAt: NOW - IGNITION_INTERVAL_MS }), true);
  assert.equal(shouldIgnite({ ...base, lockHeartbeatAt: NOW - 60_000 }), false);
  assert.equal(shouldIgnite({ ...base, kickedAt: NOW - 60_000 }), false);
  assert.equal(shouldIgnite({ ...base, kickedAt: NOW - IGNITION_INTERVAL_MS / 24 }), true);
});
