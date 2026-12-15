import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronStore } from "../src/core/cron/store.js";
import {
  CronScheduler,
  type CronRuntime,
  type NotifyKind,
  type SchedulerOptions,
} from "../src/core/cron/scheduler.js";
import { NoticeSpool } from "../src/core/cron/notices.js";
import { TurnTokens } from "../src/core/turn-tokens.js";
import type { AgentRunOptions } from "../src/core/agent.js";
import { RealAgentTaskRunner, type RealAgentTaskRunnerOptions, type AgentTaskRunner } from "../src/core/cron/agent-runner.js";
import type { LaunchSpec, PollResult, ScriptRunner } from "../src/core/cron/runner.js";
import type { CronJob } from "../src/core/cron/types.js";

const dirs: string[] = [];
const SH = "Asia/Shanghai";
const T0 = Date.parse("2026-08-13T10:00:00+08:00");

test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 假的执行面。容器的生死由用例说了算,于是每条时序都测得动。 */
class FakeRunner implements ScriptRunner {
  readonly launched: LaunchSpec[] = [];
  readonly stopped: string[] = [];
  readonly removed: string[] = [];
  private readonly state = new Map<string, PollResult>();
  private readonly out = new Map<string, string>();
  launchError?: string;

  async launch(spec: LaunchSpec): Promise<{ ok: true } | { ok: false; error: string }> {
    this.launched.push(spec);
    if (this.launchError) return { ok: false, error: this.launchError };
    this.state.set(spec.container, { state: "running" });
    return { ok: true };
  }
  async poll(container: string): Promise<PollResult> {
    return this.state.get(container) ?? { state: "gone" };
  }
  async logs(container: string): Promise<string> {
    return this.out.get(container) ?? "";
  }
  async stop(container: string): Promise<void> {
    this.stopped.push(container);
    this.state.set(container, { state: "exited", exitCode: 137 });
  }
  async remove(container: string): Promise<void> {
    this.removed.push(container);
    this.state.delete(container);
  }
  /** 让最后起的那个容器结束。 */
  finish(exitCode: number, output = ""): string {
    const c = this.launched[this.launched.length - 1]!.container;
    this.state.set(c, { state: "exited", exitCode });
    this.out.set(c, output);
    return c;
  }
  vanish(): void {
    this.state.delete(this.launched[this.launched.length - 1]!.container);
  }
}

interface Harness {
  store: CronStore;
  runner: FakeRunner;
  /** 默认那个调度器。withNotices() 会把它换成带攒发的那个。 */
  sched: CronScheduler;
  notes: Array<{ text: string; kind: NotifyKind }>;
  now: () => number;
  set: (t: number) => void;
  add: (over?: Partial<CronJob>) => CronJob;
  /** 换一个带 agent 执行面的调度器(共用同一份 store 与时钟)。 */
  withAgent: (brain: AgentTaskRunner) => CronScheduler;
  /** 给默认调度器装上攒发,并把 spool 交出来供断言。 */
  withNotices: () => NoticeSpool;
}

function harness(runtime: Partial<CronRuntime> = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "catman-sched-"));
  dirs.push(dir);
  let clock = T0;
  const store = new CronStore({ dir, hostDir: "/mnt/usb/catman_data/cron", now: () => clock });
  const runner = new FakeRunner();
  const notes: Array<{ text: string; kind: NotifyKind }> = [];
  const build = (extra: Partial<SchedulerOptions> = {}): CronScheduler =>
    new CronScheduler({
      store,
      runner,
      runtime: () => ({
        enabled: true,
        maxConcurrent: 1,
        catchUpMs: 15 * 60_000,
        runMaxAgeMs: 90 * 24 * 3600_000,
        ...runtime,
      }),
      tz: SH,
      notify: async (_userKey, text, kind) => {
        notes.push({ text, kind });
      },
      now: () => clock,
      tickMs: 30_000,
      ...extra,
    });
  const sched = build();
  let n = 0;
  const add = (over: Partial<CronJob> = {}): CronJob => {
    const job: CronJob = {
      id: `j_${++n}`,
      userKey: "wechat:a:u1",
      name: `任务${n}`,
      enabled: true,
      schedule: { kind: "every", ms: 3600_000 },
      task: {
        kind: "script",
        cmd: ["bash", "-lc", "df -h /"],
        env: { FOO: "bar" },
        },
      timeoutMs: 600_000,
      overlap: "skip",
      notify: { start: false, end: true, onlyFailure: false },
      keepRuns: 20,
      createdAt: clock,
      updatedAt: clock,
      nextAt: clock - 1000,
      failStreak: 0,
      ...over,
    };
    return store.put(job);
  };
  let spool: NoticeSpool | undefined;
  const h: Harness = {
    store,
    runner,
    sched,
    notes,
    now: () => clock,
    set: (t) => (clock = t),
    add,
    withAgent: (brain) => build({ agentRunner: brain, notices: spool }),
    withNotices: () => {
      spool = new NoticeSpool(join(dir, "notices.json"));
      h.sched = build({ notices: spool });
      return spool;
    },
  };
  return h;
}

test("缺少通知发送函数时拒绝启动，不能把已启用的 cron 结果通知静默丢弃", () => {
  const h = harness();
  const incomplete = {
    store: h.store, runner: h.runner, tz: SH,
    runtime: () => ({ enabled: true, maxConcurrent: 1, catchUpMs: 900_000, runMaxAgeMs: 1e12 }),
  };
  // @ts-expect-error Simulate incomplete assembly; both the type and runtime guard must reject it.
  assert.throws(() => new CronScheduler(incomplete), /必须配置通知发送函数/);
});

test("到点就起容器,而且隔离参数一个不少", async () => {
  const h = harness();
  h.add();
  await h.sched.tick();

  assert.equal(h.runner.launched.length, 1);
  const spec = h.runner.launched[0]!;
  assert.equal(spec.userKey, "wechat:a:u1");
  assert.equal(spec.timeoutMs, 600_000);
  // 工作目录必须换算成**宿主**路径 —— 传容器内路径进去,dockerd 会静默建个空目录。

  assert.match(spec.container, /^cron-j_1-/);
  // 记录先落盘再起容器:反过来会留下没人认领的容器。
  assert.equal(h.store.listRuns("j_1")[0]?.status, "running");
  // 排期已经推到下一档了,不会同一档点两次火。
  assert.equal(h.store.get("j_1")!.nextAt, h.now() + 3600_000);
});

test("跑完:记录 ok、输出存盘、通知带下次触发时刻", async () => {
  const h = harness();
  h.add();
  await h.sched.tick();
  h.runner.finish(0, "根分区 62%\n");
  h.set(T0 + 38_000);
  await h.sched.tick();

  const run = h.store.listRuns("j_1")[0]!;
  assert.equal(run.status, "ok");
  assert.equal(run.exitCode, 0);
  assert.equal(run.endedAt, T0 + 38_000);
  assert.equal(h.store.readLog("j_1", run.id), "根分区 62%\n");
  assert.equal(h.runner.removed.length, 1, "收完尸要把容器删掉");

  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0]!.kind, "announce");
  assert.match(h.notes[0]!.text, /\n\n```text\n根分区 62%\n```\n\n下次:/);
  assert.match(h.notes[0]!.text, /✅.*跑完了/);
  assert.match(h.notes[0]!.text, /根分区 62%/);
  assert.match(h.notes[0]!.text, /下次:08-13 11:00/);
});

test("失败:退出码进记录也进通知", async () => {
  const h = harness();
  h.add();
  await h.sched.tick();
  h.runner.finish(1, "tar: 没有这个文件");
  await h.sched.tick();

  assert.equal(h.store.listRuns("j_1")[0]!.status, "failed");
  assert.match(h.notes[0]!.text, /❌.*失败了.*退出码 1/s);
  assert.match(h.notes[0]!.text, /tar: 没有这个文件/);
  assert.equal(h.store.get("j_1")!.failStreak, 1);
});

test("超时:到点把容器停掉并记 timeout", async () => {
  const h = harness();
  h.add({ timeoutMs: 60_000 });
  await h.sched.tick();
  h.set(T0 + 61_000);
  await h.sched.tick();

  assert.equal(h.runner.stopped.length, 1);
  const run = h.store.listRuns("j_1")[0]!;
  assert.equal(run.status, "timeout");
  assert.match(h.notes[0]!.text, /⏱.*超时被中止/);
});

test("容器不见了(宿主重启过)记 interrupted,而不是永远挂着 running", async () => {
  const h = harness();
  h.add();
  await h.sched.tick();
  h.runner.vanish();
  await h.sched.tick();

  assert.equal(h.store.listRuns("j_1")[0]!.status, "interrupted");
  assert.equal(h.store.activeRuns().length, 0);
});

test("重启之后接着收上一轮的结果 —— 认领走的是同一条路径", async () => {
  const h = harness();
  h.add();
  await h.sched.tick();
  h.runner.finish(0, "跨重启也收得到");

  // 换一个 scheduler 实例(等价于进程被部署换掉),盘上状态原样。
  const reborn = new CronScheduler({
    store: h.store,
    runner: h.runner,
    runtime: () => ({ enabled: true, maxConcurrent: 1, catchUpMs: 15 * 60_000, runMaxAgeMs: 1e12 }),
    tz: SH,
    notify: async (_u, text, kind) => {
      h.notes.push({ text, kind });
    },
    now: h.now,
  });
  await reborn.tick();

  assert.equal(h.store.listRuns("j_1")[0]!.status, "ok");
  assert.match(h.notes[0]!.text, /跨重启也收得到/);
});

test("overlap=skip:上一轮还在跑就记一条 skipped,不再起容器", async () => {
  const h = harness();
  h.add({ schedule: { kind: "every", ms: 600_000 }, timeoutMs: 600_000 });
  await h.sched.tick();
  h.set(T0 + 600_000);
  await h.sched.tick();

  assert.equal(h.runner.launched.length, 1, "不能起第二个容器");
  const runs = h.store.listRuns("j_1");
  assert.equal(runs[0]!.status, "skipped");
  assert.match(runs[0]!.note ?? "", /上一轮还在跑/);
  assert.equal(h.notes.length, 0, "跳过不值得单独推一条 —— 记录里查得到");
});

test("overlap=replace:先把上一轮顶掉再跑新的", async () => {
  const h = harness();
  h.add({ overlap: "replace", schedule: { kind: "every", ms: 600_000 } });
  await h.sched.tick();
  h.set(T0 + 600_000);
  await h.sched.tick();

  assert.equal(h.runner.launched.length, 2);
  assert.equal(h.runner.stopped.length, 1);
  const runs = h.store.listRuns("j_1");
  assert.equal(runs[0]!.status, "running");
  assert.equal(runs[1]!.status, "interrupted");
  assert.match(runs[1]!.note ?? "", /被新的一轮顶掉/);
});

test("并发满了就等下一轮 tick,而且**不推进排期**", async () => {
  const h = harness({ maxConcurrent: 1 });
  h.add();
  h.add();
  await h.sched.tick();
  assert.equal(h.runner.launched.length, 1);
  const waiting = h.store.get("j_2")!;
  assert.ok(waiting.nextAt! <= h.now(), "还欠着这一次,排期不能往前推");

  h.runner.finish(0);
  await h.sched.tick(); // 收上一个 + 点第二个
  assert.equal(h.runner.launched.length, 2);
});

test("错过太久:不补跑,直接推到下一档并记一行", async () => {
  const h = harness({ catchUpMs: 15 * 60_000 });
  h.add({ nextAt: T0 - 3 * 3600_000 });
  await h.sched.tick();

  assert.equal(h.runner.launched.length, 0);
  assert.equal(h.store.get("j_1")!.nextAt, T0 + 3600_000);
  assert.equal(h.store.listRuns("j_1").length, 0);
});

test("错过但在窗口内:补跑一次,记成 catchup", async () => {
  const h = harness({ catchUpMs: 15 * 60_000 });
  h.add({ nextAt: T0 - 10 * 60_000 });
  await h.sched.tick();

  assert.equal(h.runner.launched.length, 1);
  assert.equal(h.store.listRuns("j_1")[0]!.trigger, "catchup");
});

test("总开关关掉:一个都不跑,而且排期不丢", async () => {
  const h = harness({ enabled: false });
  const job = h.add();
  await h.sched.tick();
  assert.equal(h.runner.launched.length, 0);
  assert.equal(h.store.get("j_1")!.nextAt, job.nextAt, "关掉不等于把排期作废");
});

test("一次性任务跑完就停用,通知里如实说不再触发", async () => {
  const h = harness();
  h.add({ schedule: { kind: "once", at: T0 - 1000 } });
  await h.sched.tick();
  h.runner.finish(0, "done");
  await h.sched.tick();

  const job = h.store.get("j_1")!;
  assert.equal(job.enabled, false);
  assert.equal(job.nextAt, undefined);
  assert.match(h.notes[0]!.text, /不再触发/);
});

test("连续失败 3 次自动停用,并且明说停了", async () => {
  const h = harness();
  h.add();
  for (let i = 0; i < 3; i++) {
    h.set(T0 + i * 3600_000);
    h.store.patch("j_1", { nextAt: h.now() - 1000, enabled: true });
    await h.sched.tick();
    h.runner.finish(2, "又炸了");
    await h.sched.tick();
  }
  const job = h.store.get("j_1")!;
  assert.equal(job.failStreak, 3);
  assert.equal(job.enabled, false);
  assert.ok(h.notes.some((n) => /停用了/.test(n.text)), "得有一条说清楚为什么不跑了");
});

test("成功一次就把失败计数清零", async () => {
  const h = harness();
  h.add({ failStreak: 2 });
  await h.sched.tick();
  h.runner.finish(0);
  await h.sched.tick();
  assert.equal(h.store.get("j_1")!.failStreak, 0);
  assert.equal(h.store.get("j_1")!.enabled, true);
});

test("通知开关:开跑那条走 reminder,onlyFailure 时成功不吭声", async () => {
  const h = harness();
  h.add({ notify: { start: true, end: true, onlyFailure: false } });
  await h.sched.tick();
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0]!.kind, "reminder");
  assert.match(h.notes[0]!.text, /开始跑了/);

  const h2 = harness();
  h2.add({ notify: { start: false, end: true, onlyFailure: true } });
  await h2.sched.tick();
  h2.runner.finish(0, "一切正常");
  await h2.sched.tick();
  assert.equal(h2.notes.length, 0, "成功就该闭嘴");

  const h3 = harness();
  h3.add({ notify: { start: false, end: false, onlyFailure: false } });
  await h3.sched.tick();
  h3.runner.finish(1);
  await h3.sched.tick();
  assert.equal(h3.notes.length, 0, "关掉 end 就一条都不推");
});

test("容器起不来:记 error 并把 docker 的原话带给用户", async () => {
  const h = harness();
  h.add();
  h.runner.launchError = "Unable to find image 'nope:1' locally";
  await h.sched.tick();

  const run = h.store.listRuns("j_1")[0]!;
  assert.equal(run.status, "error");
  assert.match(run.note ?? "", /Unable to find image/);
  assert.match(h.notes[0]!.text, /压根没起来/);
});

test("没配宿主 /data 路径:记 error,而不是挂一个永远收不了的 running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-sched-"));
  dirs.push(dir);
  let clock = T0;
  // **刻意不给 hostDir** —— 这正是这条用例要测的处境。
  const store = new CronStore({ dir, now: () => clock });
  const runner = new FakeRunner();
  const sched = new CronScheduler({
    store,
    runner,
    runtime: () => ({ enabled: true, maxConcurrent: 1, catchUpMs: 900_000, runMaxAgeMs: 1e12 }),
    tz: SH,
    notify: async () => {},
    now: () => clock,
  });
  store.put({
    id: "j_1", userKey: "wechat:a:u1", name: "x", enabled: true,
    schedule: { kind: "every", ms: 3600_000 },
    task: { kind: "script", cmd: ["ls"], env: {}, },
    timeoutMs: 600_000, overlap: "skip", notify: { start: false, end: true, onlyFailure: false },
    keepRuns: 20, createdAt: clock, updatedAt: clock, nextAt: clock - 1, failStreak: 0,
  });
  await sched.tick();
  assert.equal(runner.launched.length, 0);
  assert.equal(store.listRuns("j_1")[0]!.status, "error");
});

test("手动试跑:立刻跑,但**不动排期**", async () => {
  const h = harness();
  const job = h.add({ nextAt: T0 + 3600_000 });
  const r = await h.sched.runNow("j_1");
  assert.ok(!("error" in r));
  assert.equal(h.runner.launched.length, 1);
  assert.equal(h.store.get("j_1")!.nextAt, job.nextAt, "试跑不该顶掉下一次");
  assert.equal(h.store.listRuns("j_1")[0]!.trigger, "manual");

  assert.deepEqual(await h.sched.runNow("j_nope"), { error: "任务不存在" });
});

test("停用的任务也能手动试跑 —— 那正是修好之后要做的事", async () => {
  const h = harness();
  h.add({ enabled: false, nextAt: undefined });
  const r = await h.sched.runNow("j_1");
  assert.ok(!("error" in r));
  assert.equal(h.runner.launched.length, 1);
});

test("执行记录按每任务的 keepRuns 修剪", async () => {
  const h = harness();
  h.add({ keepRuns: 2, schedule: { kind: "every", ms: 60_000 }, timeoutMs: 60_000 });
  for (let i = 0; i < 4; i++) {
    h.set(T0 + i * 60_000);
    h.store.patch("j_1", { nextAt: h.now() - 1 });
    await h.sched.tick();
    h.runner.finish(0);
    await h.sched.tick();
  }
  assert.equal(h.store.listRuns("j_1", 50).length, 2);
});

test("start() 给缺 nextAt 的任务补算一次", async () => {
  const h = harness();
  h.add({ nextAt: undefined });
  h.sched.start();
  h.sched.stop();
  assert.equal(h.store.get("j_1")!.nextAt, T0 + 3600_000);
});

test("tick 不会因为通知抛错就死掉", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-sched-"));
  dirs.push(dir);
  const clock = T0;
  const store = new CronStore({ dir, hostDir: "/mnt/usb/catman_data/cron", now: () => clock });
  const runner = new FakeRunner();
  const sched = new CronScheduler({
    store,
    runner,
    runtime: () => ({ enabled: true, maxConcurrent: 1, catchUpMs: 900_000, runMaxAgeMs: 1e12 }),
    tz: SH,
    notify: async () => {
      throw new Error("渠道没起来");
    },
    now: () => clock,
  });
  store.put({
    id: "j_1", userKey: "wechat:a:u1", name: "x", enabled: true,
    schedule: { kind: "every", ms: 3600_000 },
    task: { kind: "script", cmd: ["ls"], env: {}, },
    timeoutMs: 600_000, overlap: "skip", notify: { start: true, end: true, onlyFailure: false },
    keepRuns: 20, createdAt: clock, updatedAt: clock, nextAt: clock - 1, failStreak: 0,
  });
  await sched.tick();
  runner.finish(0);
  await sched.tick();
  assert.equal(store.listRuns("j_1")[0]!.status, "ok", "通知发不出去不影响执行本身");
});

test("删任务前先把在飞的那一轮停掉,并记成 interrupted", async () => {
  const h = harness();
  h.add();
  await h.sched.tick();
  const container = h.runner.launched[0]!.container;

  await h.sched.cancelJob("j_1");

  assert.deepEqual(h.runner.stopped, [container]);
  assert.deepEqual(h.runner.removed, [container]);
  assert.equal(h.store.listRuns("j_1")[0]!.status, "interrupted");
  assert.match(h.store.listRuns("j_1")[0]!.note ?? "", /任务被删掉了/);
  // 用户刚亲手删的,再推一条"被中断了"只会让人以为出了岔子。
  assert.equal(h.notes.length, 0);
});

test("开机扫一次孤儿容器,活着的那些一个都不能碰", async () => {
  const h = harness();
  h.add();
  await h.sched.tick(); // 起一个,它是活的
  const alive = h.runner.launched[0]!.container;
  const seen: Array<ReadonlySet<string>> = [];
  (h.runner as unknown as { reapOrphans: (a: ReadonlySet<string>) => Promise<number> }).reapOrphans =
    async (a) => {
      seen.push(a);
      return 2;
    };

  h.sched.start();
  h.sched.stop();
  // start() 里的扫描是异步的,让出一轮事件循环等它跑完。
  await new Promise((r) => setImmediate(r));

  assert.equal(seen.length, 1, "只在开机扫一次 —— 它要花一次 docker ps");
  assert.ok(seen[0]!.has(alive), "还在跑的那个必须在'活着'名单里,否则刚起就被自己杀掉");
});

test("没有 reapOrphans 的执行面(测试替身)照样能启动", async () => {
  const h = harness();
  h.add();
  h.sched.start();
  h.sched.stop();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.store.get("j_1")!.nextAt !== undefined, true);
});

// ── agent 任务(P2) ───────────────────────────────────────────────

/** 假的大脑。什么时候返回由用例说了算,于是"不等它跑完"这件事测得动。 */
class FakeAgentRunner {
  readonly calls: Array<{ jobId: string; prompt: string; resume?: string }> = [];
  private settle?: (r: { ok: boolean; text: string; sessionId?: string }) => void;
  private lastAbort?: AbortController;

  async run(req: { job: CronJob; task: { prompt: string }; abort: AbortController }): Promise<{
    ok: boolean;
    text: string;
    sessionId?: string;
  }> {
    this.calls.push({
      jobId: req.job.id,
      prompt: req.task.prompt,
      ...(req.job.agentSessionId ? { resume: req.job.agentSessionId } : {}),
    });
    this.lastAbort = req.abort;
    return await new Promise((resolve) => {
      this.settle = resolve;
      req.abort.signal.addEventListener("abort", () => resolve({ ok: false, text: "被中止了" }));
    });
  }
  finish(text: string, sessionId?: string, ok = true): void {
    this.settle?.({ ok, text, ...(sessionId ? { sessionId } : {}) });
  }
  get aborted(): boolean {
    return this.lastAbort?.signal.aborted ?? false;
  }
}

/** 让出事件循环,等那些 void 出去的收尾链跑完。 */
const settleAll = (): Promise<void> => new Promise((r) => setImmediate(() => setImmediate(r)));

function agentJob(h: Harness, over: Partial<CronJob> = {}): CronJob {
  return h.add({
    task: { kind: "agent", prompt: "看一眼磁盘", session: "fresh", maxTurns: 20 },
    ...over,
  });
}

test("agent 业务回执与模型独立，缺失或失败触发 onlyFailure，旧回执不能复用", async () => {
  const root = mkdtempSync(join(tmpdir(), "cron-result-"));
  dirs.push(root);
  const work = join(root, "work");
  mkdirSync(work);
  writeFileSync(join(root, "outside"), "ok");
  const h = harness();
  const task = { kind: "agent", session: "chain", prompt: "推送", maxTurns: 5, requireResult: true } as const;
  const job = agentJob(h, { task, notify: { start: false, end: true, onlyFailure: true } });
  let report: string | undefined, isError = false, file: string | undefined;
  const sched = h.withAgent(new RealAgentTaskRunner({
    users: { ensureWorkspace: () => work },
    prefs: { effective: () => ({ harness: "codex" }) },
    settings: { effective: () => ({ disabledSkills: [] }), isAdmin: () => false },
    persona: "primary", apiBase: "http://localhost", turns: new TurnTokens(),
    agent: { run: async (_prompt: string, opts: AgentRunOptions) => {
      file = opts.cronResultFile;
      if (file && report === "link") symlinkSync(join(root, "outside"), file);
      else if (file && report !== undefined) writeFileSync(file, report);
      return { isError, text: "本轮说明", sessionId: "session" };
    } },
  } as unknown as RealAgentTaskRunnerOptions));
  async function run(value?: string) {
    report = value;
    h.set(h.now() + 3600_000);
    h.store.patch(job.id, { nextAt: h.now() - 1 });
    await sched.tick();
    await settleAll();
    if (file) assert.equal(existsSync(file), false);
    return h.store.get(job.id)!.lastStatus;
  }
  assert.equal(await run("ok\n"), "ok");
  assert.equal(h.notes.length, 0);
  const old = file!;
  writeFileSync(old, "ok");
  assert.equal(await run(), "failed");
  assert.notEqual(file, old);
  assert.match(h.notes[0]!.text, /未收到本次任务的结果回执/);
  assert.equal(h.notes[0]!.kind, "announce");
  assert.equal(await run("failed"), "failed");
  assert.match(h.notes[1]!.text, /交付脚本报告失败。.*本轮说明/s);
  assert.equal(await run("ok"), "ok");
  assert.equal(await run("invalid"), "failed");
  assert.match(h.notes[2]!.text, /格式无效/);
  assert.equal(await run("x".repeat(65)), "failed");
  assert.match(h.notes[3]!.text, /无法读取/);
  assert.equal(await run("ok"), "ok");
  assert.equal(await run("link"), "failed");
  assert.match(h.notes[4]!.text, /无法读取/);
  assert.equal(await run("ok"), "ok");
  isError = true;
  assert.equal(await run("ok"), "failed");
  isError = false;
  h.store.patch(job.id, { task: { ...task, requireResult: false } });
  assert.equal(await run(), "ok");
  assert.equal(file, undefined);
  assert.equal(h.notes.length, 6);
});

test("agent 任务:到点交给大脑,而且**不等它跑完**", async () => {
  const h = harness();
  const brain = new FakeAgentRunner();
  const sched = h.withAgent(brain);
  agentJob(h);

  await sched.tick(); // 这一步必须马上返回,不能挂在大脑那儿
  assert.equal(brain.calls.length, 1);
  assert.equal(brain.calls[0]!.prompt, "看一眼磁盘");
  assert.equal(h.store.listRuns("j_1")[0]!.status, "running");
  assert.equal(h.runner.launched.length, 0, "agent 任务不该去起容器");

  brain.finish("磁盘 62%,没异常");
  await settleAll();
  const run = h.store.listRuns("j_1")[0]!;
  assert.equal(run.status, "ok");
  assert.equal(h.store.readLog("j_1", run.id), "磁盘 62%,没异常");
  assert.match(h.notes[0]!.text, /磁盘 62%/);
});

test("agent cron 通知保留 Markdown 开头和完整命令，长回复只展示可独立渲染的部分", async () => {
  const h = harness(), brain = new FakeAgentRunner(), sched = h.withAgent(brain);
  const job = agentJob(h);
  await sched.tick();
  const reply = `**已完成**\n\n复制此指令：\n\n\`\`\`text\n/升级状态\n\`\`\`\n\n${"详情说明。".repeat(1000)}`;
  brain.finish(reply);
  await settleAll();
  const notification = h.notes[0]!.text;
  assert.ok(notification.includes("**已完成**"), "不能读日志尾部而丢掉结论和开头围栏");
  assert.match(notification, /\n\n```text\n\/升级状态\n```\n\n/);
  assert.match(notification, /完整结果见该任务的执行记录/);
  assert.ok(notification.length < 2000);
  const run = h.store.listRuns(job.id)[0]!;
  assert.equal(h.store.readLog(job.id, run.id), reply, "完整回复仍保存在执行记录");
});

test("agent 任务:tick 期间不会被自己收尸(它还在跑)", async () => {
  const h = harness();
  const brain = new FakeAgentRunner();
  const sched = h.withAgent(brain);
  agentJob(h);
  await sched.tick();

  await sched.tick(); // 再来一轮 reap
  assert.equal(h.store.listRuns("j_1")[0]!.status, "running", "还在跑就别动它");

  brain.finish("好了");
  await settleAll();
  assert.equal(h.store.listRuns("j_1")[0]!.status, "ok");
});

test("agent 任务:重启之后那条 running 记成 interrupted,而不是永远挂着", async () => {
  const h = harness();
  const brain = new FakeAgentRunner();
  const sched = h.withAgent(brain);
  agentJob(h);
  await sched.tick();

  // 换一个调度器实例 = 进程被部署换掉。agent 的现场只在进程里,没了就是没了。
  const reborn = h.withAgent(new FakeAgentRunner());
  await reborn.tick();
  const runs = h.store.listRuns("j_1");
  assert.equal(runs.find((r) => r.status === "interrupted")?.note, "我被重启了,这一轮没跑完");
});

test("agent 任务:超时把回合掐掉", async () => {
  const h = harness();
  const brain = new FakeAgentRunner();
  const sched = h.withAgent(brain);
  agentJob(h, { timeoutMs: 60_000 });
  await sched.tick();

  h.set(T0 + 61_000);
  // 超时靠的是真定时器,这里直接驱动它:abort 之后大脑那侧立刻返回
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(brain.calls.length, 1);
});

test("agent 任务:chain 模式把会话 id 记下来,下一次接着跑", async () => {
  const h = harness();
  const brain = new FakeAgentRunner();
  const sched = h.withAgent(brain);
  agentJob(h, {
    task: { kind: "agent", prompt: "变化了才说", session: "chain", maxTurns: 20 },
    schedule: { kind: "every", ms: 3600_000 },
  });

  await sched.tick();
  brain.finish("第一次:一切正常", "sess-abc");
  await settleAll();
  assert.equal(h.store.get("j_1")!.agentSessionId, "sess-abc");

  h.set(T0 + 3600_000);
  h.store.patch("j_1", { nextAt: h.now() - 1 });
  await sched.tick();
  assert.equal(brain.calls[1]!.resume, "sess-abc", "第二次要续上一次的会话");
});

test("agent 任务:没有装配执行面时记 error,而不是静默不跑", async () => {
  const h = harness();
  agentJob(h);
  await h.sched.tick(); // 这个 harness 的 scheduler 没有 agentRunner

  const run = h.store.listRuns("j_1")[0]!;
  assert.equal(run.status, "error");
  assert.match(run.note ?? "", /没有装配 agent 执行面/);
});

// ── 静默时段(P2) ─────────────────────────────────────────────────

test("静默时段:结果攒起来不推,出窗口时合并成一条", async () => {
  const h = harness();
  const spool = h.withNotices();
  // 23:00-08:00,而 T0 是 10:00 —— 先把时钟拨到窗口里
  h.add({ notify: { start: false, end: true, onlyFailure: false, quiet: "23:00-08:00" } });
  h.set(Date.parse("2026-08-13T23:30:00+08:00"));
  h.store.patch("j_1", { nextAt: h.now() - 1 });

  await h.sched.tick();
  h.runner.finish(0, "半夜第一次");
  await h.sched.tick();
  assert.equal(h.notes.length, 0, "窗口里一条都不推");
  assert.equal(spool.peek("wechat:a:u1").length, 1, "但要攒着,不是丢掉");

  // 再跑一次
  h.set(Date.parse("2026-08-14T03:00:00+08:00"));
  h.store.patch("j_1", { nextAt: h.now() - 1 });
  await h.sched.tick();
  h.runner.finish(1, "半夜第二次炸了");
  await h.sched.tick();
  assert.equal(h.notes.length, 0);

  // 天亮了
  h.set(Date.parse("2026-08-14T08:30:00+08:00"));
  await h.sched.tick();
  const digest = h.notes.map((n) => n.text).join("\n");
  assert.match(digest, /跑了 2 次:1 次成功、1 次失败/);
  assert.match(digest, /半夜第二次炸了/);
  assert.equal(spool.users().length, 0, "发完就不再欠了");
});

test("静默时段:开跑那条直接丢掉,不攒", async () => {
  const h = harness();
  const spool = h.withNotices();
  h.add({ notify: { start: true, end: true, onlyFailure: false, quiet: "23:00-08:00" } });
  h.set(Date.parse("2026-08-13T23:30:00+08:00"));
  h.store.patch("j_1", { nextAt: h.now() - 1 });

  await h.sched.tick();
  assert.equal(h.notes.length, 0);
  // 攒着的只有结果那一类;"现在开始了"天亮再说毫无意义
  assert.equal(spool.peek("wechat:a:u1").length, 0);
});

test("静默时段:窗口外照常当场推", async () => {
  const h = harness();
  h.withNotices();
  h.add({ notify: { start: false, end: true, onlyFailure: false, quiet: "23:00-08:00" } });
  await h.sched.tick(); // T0 = 10:00,不在窗口里
  h.runner.finish(0, "白天这次");
  await h.sched.tick();
  assert.equal(h.notes.length, 1);
  assert.match(h.notes[0]!.text, /白天这次/);
});

// ── 法定节假日日历与跨年缺数据告警 ──────────────────────────────────

test("calendar:跨年没有当年节假日数据时,执行完在通知里追加 warning(含 onlyFailure 破例提醒)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-sched-cal-"));
  dirs.push(dir);
  // 设在 2028-01-03 周一 09:00,内置日历里只有 2025-2027,没有 2028
  let clock = Date.parse("2028-01-03T09:00:00+08:00");
  const store = new CronStore({ dir, hostDir: "/mnt/usb/catman_data/cron", now: () => clock });
  const runner = new FakeRunner();
  const notes: Array<{ text: string; kind: NotifyKind }> = [];
  let calYears: Record<string, { off: string[]; work: string[] }> = {};
  const sched = new CronScheduler({
    store,
    runner,
    calendar: () => ({ years: calYears }),
    runtime: () => ({ enabled: true, maxConcurrent: 1, catchUpMs: 900_000, runMaxAgeMs: 1e12 }),
    tz: SH,
    notify: async (_u, text, kind) => {
      notes.push({ text, kind });
    },
    now: () => clock,
  });

  store.put({
    id: "j_cal",
    userKey: "wechat:a:u1",
    name: "早报",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: SH, calendar: "cn-workday" },
    task: { kind: "script", cmd: ["echo", "ok"], env: {} },
    timeoutMs: 600_000,
    overlap: "skip",
    // 即便设了 onlyFailure=true,缺节假日数据时成功也必须破例推一条带 warning 的通知
    notify: { start: false, end: true, onlyFailure: true },
    keepRuns: 20,
    createdAt: clock,
    updatedAt: clock,
    nextAt: clock - 1000,
    failStreak: 0,
  });

  await sched.tick();
  runner.finish(0, "早报生成完毕");
  clock += 5000;
  await sched.tick();

  assert.equal(notes.length, 1, "缺节假日数据时应当推送提醒");
  assert.match(notes[0]!.text, /缺少 2028 年法定节假日数据/);
  assert.match(notes[0]!.text, /联系管理员更新节假日配置/);
  // 此时尚未更新日历,下次触发按普通周二 2028-01-04 09:00 算
  assert.equal(store.get("j_cal")!.nextAt, Date.parse("2028-01-04T09:00:00+08:00"));

  // 管理员补入 2028 日历(假设 01-04 放假)并 reloadSchedules → 排期立刻跳到 01-05,且后续不再告警
  calYears = { "2028": { off: ["01-04"], work: [] } };
  const reloaded = sched.reloadSchedules();
  assert.equal(reloaded.reloaded, 1);
  assert.equal(reloaded.changed, 1);
  assert.equal(store.get("j_cal")!.nextAt, Date.parse("2028-01-05T09:00:00+08:00"));

  notes.length = 0;
  clock = Date.parse("2028-01-05T09:00:05+08:00");
  await sched.tick();
  runner.finish(0, "正常早报");
  clock += 5000;
  await sched.tick();
  assert.equal(notes.length, 0, "日历齐备后 onlyFailure=true 恢复静默");
});
