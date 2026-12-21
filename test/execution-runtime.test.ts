import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DockerFailure, RuntimeManager, dockerCommand } from "../src/core/execution/runtime.js";
import { ContextStore } from "../src/core/execution/contexts.js";
import { generatedSkillsDir, sharedSkillsDir, writeSkills } from "../src/core/skills.js";
import { join } from "node:path";
import { executionFixture } from "./helpers/execution.js";

test("worker 只挂当前上下文和 owner home，不给控制面、Docker 或宿主树", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"); await f.runtimes.ensure(c);
    const call = f.calls.find(c => c.args[0] === "run")!;
    const mounts = call.args.flatMap((arg, i) => arg === "--mount" ? [call.args[i + 1]!] : []);
    assert.ok(mounts.some(m => m.includes(`dst=${f.contexts.paths(c).work}`)));
    assert.ok(mounts.some(m => m.includes("dst=/user")));
    assert.ok(mounts.every(m => !m.includes("docker.sock") && !m.includes("/opt/services") && !m.includes("dst=/data,")));
    assert.ok(!mounts.some(m => m.endsWith("dst=/runtime/release,readonly")), "不挂整个 release 的 .git 等内容");
    assert.ok(call.args.includes("--read-only")); assert.ok(call.args.includes("no-new-privileges"));
    assert.equal(call.env?.CATMAN_ADMIN_TOKEN, undefined); assert.equal(call.env?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(call.env?.CATMAN_IPC_SECRET, undefined);
  } finally { f.cleanup(); }
});
test("worker 登录 shell 在系统重置 PATH 后恢复命令目录，重复加载不叠加", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.cron("alice", "news"), r = await f.runtimes.ensure(c);
    const rel = `execution/projections/${c.id}/${r.container.slice(-16)}/catman-path.sh`;
    const args = f.calls.find(c => c.args[0] === "run")!.args;
    assert.ok(args.includes(`type=bind,src=/host/catman/${rel},dst=/etc/profile.d/catman-path.sh,readonly`));
    for (const shell of ["/bin/sh", "/bin/bash"]) {
      const path = execFileSync(shell, ["-c", '. "$1"; . "$1"; printf "%s" "$PATH"', shell, join(f.config.dataDir, rel)],
        { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
      assert.equal(path, "/runtime/bin:/usr/bin:/bin");
    }
  } finally { f.cleanup(); }
});

test("只有管理员的运行环境挂载自进化源码", async () => {
  const f = executionFixture(true);
  try { await f.runtimes.ensure(f.contexts.chat("admin")); assert.ok(f.calls.find(c => c.args[0] === "run")!.args.some(a => a.split(",").includes("dst=/catman-src"))); }
  finally { f.cleanup(); }
});
test("守护人格的上下文宿主路径保留 rescue 前缀，release 仍来自主数据根", async () => {
  const f = executionFixture();
  try {
    const dataDir = join(f.config.dataDir, "rescue");
    process.env.CLAUDE_CONFIG_DIR = join(dataDir, "claude");
    const contexts = new ContextStore(dataDir);
    const manager = new RuntimeManager({ ...f.config, dataDir, persona: "rescue" }, contexts, f.options);
    await manager.ensure(contexts.chat("alice"));
    const mounts = f.calls.find(c => c.args[0] === "run")!.args.filter(arg => arg.startsWith("type=bind"));
    assert.ok(mounts.some(m => m.includes("src=/host/catman/rescue/tenants/")));
    assert.ok(mounts.some(m => m.includes("src=/host/catman/releases/fixture/dist")));
    assert.ok(!mounts.some(m => m.split(",").includes("dst=/catman-src")));
  } finally { f.cleanup(); }
});
test("同一上下文并发请求只建一个容器，重启认领保留原身份与期限", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"); const [a, b] = await Promise.all([f.runtimes.ensure(c), f.runtimes.ensure(c)]);
    assert.equal(a.container, b.container); assert.equal(f.calls.filter(c => c.args[0] === "run").length, 1);
    f.advance(12345);
    const restarted = new RuntimeManager(f.config, f.contexts, f.options);
    const adopted = await restarted.ensure(c); assert.equal(adopted.token, a.token); assert.equal(adopted.createdAt, a.createdAt);
    assert.equal(f.calls.filter(c => c.args[0] === "run").length, 1);
  } finally { f.cleanup(); }
});
test("Docker 不可用时拒绝执行，不降级或重复启动", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"); await f.runtimes.ensure(c); f.failInspect(new Error("daemon unavailable"));
    await assert.rejects(f.runtimes.ensure(c), /unavailable/);
    assert.equal(f.calls.filter(c => c.args[0] === "run").length, 1);
  } finally { f.cleanup(); }
});
test("完全没有活动进程的环境短暂空闲后静默释放，不占用整小时的额度", async () => {
  const f = executionFixture();
  try {
    await f.runtimes.ensure(f.contexts.chat("alice")); f.emptySnapshot();
    f.advance(30_000); await f.runtimes.tick();
    assert.equal(f.runtimes.all().length, 0); assert.equal(f.notices.length, 0);
  } finally { f.cleanup(); }
});
test("提前十分钟只预告一次，没有响应则到期回收并记录", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"), r = await f.runtimes.ensure(c);
    f.advance(50 * 60_000); await f.runtimes.tick(); await f.runtimes.tick();
    assert.equal(f.notices.length, 1); assert.match(f.notices[0]!, /10 分钟/); assert.match(f.notices[0]!, /node/);
    assert.ok(!f.notices[0]!.includes(r.token));
    f.advance(10 * 60_000); await f.runtimes.tick();
    assert.equal(f.runtimes.all().length, 0); assert.equal(f.runtimes.resolve(r.token), undefined);
    assert.match(f.notices.at(-1)!, /已回收/);
  } finally { f.cleanup(); }
});
test("用户在状态采集期间发来消息，旧倒计时不得回收", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"); await f.runtimes.ensure(c); f.advance(3600_000);
    f.beforeSnapshot(async () => { f.runtimes.activity(c.id); });
    await f.runtimes.tick(); assert.equal(f.runtimes.all().length, 1); assert.equal(f.notices.length, 0);
  } finally { f.cleanup(); }
});
test("延长有上限且校验 owner；SDK 后台事件不刷新闲置期限", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"); await f.runtimes.ensure(c);
    assert.throws(() => f.runtimes.extend("bob", c.id, 30), /没有/);
    assert.throws(() => f.runtimes.extend("alice", c.id, 241), /1-240/);
    f.advance(50 * 60_000); const deadline = f.runtimes.extend("alice", c.id, 30);
    f.runtimes.sdkTasks(c.id, [{ task_id: "server", description: "preview server" }]);
    f.advance(20 * 60_000); await f.runtimes.tick(); assert.match(f.notices[0]!, /preview server/);
    f.advance(10 * 60_000); assert.equal(f.time(), deadline); await f.runtimes.tick(); assert.equal(f.runtimes.all().length, 0);
  } finally { f.cleanup(); }
});
test("登记任务保留其完整期限，管理器不响应时容器外超时兜底", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"), r = await f.runtimes.ensure(c);
    const task = { id: `t_${randomUUID()}`, name: "download", command: "curl", status: "running" as const, startedAt: f.time(), deadlineAt: f.time() + 2 * 3600_000 };
    f.runtimes.taskEvent(r.token, task, ""); f.tasks.push(task);
    f.advance(70 * 60_000); await f.runtimes.tick(); assert.equal(f.runtimes.all().length, 1);
    f.advance(50 * 60_000 + 5001); await f.runtimes.tick(); assert.equal(f.runtimes.all().length, 0); assert.match(f.notices.at(-1)!, /download.*超时/);
  } finally { f.cleanup(); }
});
test("任务结束事件去重，后台结果只在下一轮注入一次", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"), r = await f.runtimes.ensure(c);
    const task = { id: `t_${randomUUID()}`, name: "download", command: "curl", status: "completed" as const, startedAt: f.time(), deadlineAt: f.time() + 1000, endedAt: f.time() };
    f.runtimes.taskEvent(r.token, task, "done"); f.runtimes.taskEvent(r.token, task, "done");
    const pending = f.runtimes.pending(c.id); assert.equal(pending.length, 1);
    f.runtimes.acknowledge(pending.map(e => e.id)); assert.equal(f.runtimes.pending(c.id).length, 0);
    await f.runtimes.tick(); assert.equal(f.notices.length, 1);
  } finally { f.cleanup(); }
});

test("已完成任务不随容器重建重播；旧运行任务转为中断后仍报信，新任务同名也正常通知", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"), first = await f.runtimes.ensure(c);
    const done = { id: `t_${randomUUID()}`, name: "download", command: "curl", status: "completed" as const, startedAt: f.time(), deadlineAt: f.time() + 1000, endedAt: f.time() + 10 };
    f.advance(10);
    f.runtimes.taskEvent(first.token, done, "already reported");
    await f.runtimes.tick();
    assert.equal(f.notices.length, 1);
    f.runtimes.acknowledge(f.runtimes.pending(c.id).map(e => e.id));
    const running = { ...done, id: `t_${randomUUID()}`, status: "running" as const, endedAt: undefined };
    f.runtimes.taskEvent(first.token, running, "");
    writeFileSync(join(f.contexts.paths(c).tasks, "tasks.json"), JSON.stringify([done, running]));
    await f.runtimes.stop(c.id, "rebuild", true);
    f.advance(100);
    const second = await f.runtimes.ensure(c);
    f.tasks.push(done, { ...running, status: "interrupted", endedAt: f.time() });
    await f.runtimes.tick();
    assert.equal(f.notices.length, 2);
    assert.match(f.notices[1]!, /interrupted/);
    assert.ok(!f.notices[1]!.includes("already reported"));
    const newTask = { ...done, id: `t_${randomUUID()}`, startedAt: f.time(), deadlineAt: f.time() + 1000, endedAt: f.time() };
    f.runtimes.taskEvent(second.token, newTask, "new download");
    await f.runtimes.tick();
    assert.equal(f.notices.length, 3);
    assert.match(f.notices[2]!, /new download/);
  } finally { f.cleanup(); }
});

test("历史终态按建容器前的快照识别，不依赖时钟先后；重启认领保留基线并接收停机期间的新结果", async () => {
  const f = executionFixture();
  let restarted: RuntimeManager | undefined;
  try {
    const c = f.contexts.cron("alice", "checkin"), dir = f.contexts.paths(c).tasks;
    // A clock adjustment can make an old terminal timestamp look newer than the new runtime.
    const history = Array.from({ length: 105 }, () => ({ id: `t_${randomUUID()}`, name: "old checkin", command: "node", status: "completed" as const, startedAt: f.time(), deadlineAt: f.time() + 1000, endedAt: f.time() + 20 }));
    const running = { ...history[0]!, id: `t_${randomUUID()}`, status: "running" as const, endedAt: undefined };
    writeFileSync(join(dir, "tasks.json"), JSON.stringify([...history, running]));
    const runtime = await f.runtimes.ensure(c);
    assert.equal(runtime.inheritedTaskIds?.length, history.length);
    for (const task of history) f.runtimes.taskEvent(runtime.token, task, "old result");
    assert.equal(f.runtimes.pending(c.id).length, 0);
    f.runtimes.close();
    const current = { ...running, status: "completed" as const, endedAt: f.time() + 30 };
    writeFileSync(join(dir, "tasks.json"), JSON.stringify([...history, current]));
    restarted = new RuntimeManager(f.config, f.contexts, f.options);
    const adopted = await restarted.ensure(c);
    assert.equal(adopted.container, runtime.container);
    restarted.taskEvent(adopted.token, current, "finished during controller downtime");
    assert.equal(restarted.pending(c.id).length, 1);
    assert.match(restarted.pending(c.id)[0]!.text, /finished during controller downtime/);
  } finally { restarted?.close(); f.cleanup(); }
});
test("收到超时中的快照后仍接受最终退出事件，只在确认退出后通知", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"), r = await f.runtimes.ensure(c);
    const task = { id: `t_${randomUUID()}`, name: "slow", command: "node", status: "timeout" as const, startedAt: f.time(), deadlineAt: f.time() + 1000 };
    f.runtimes.taskEvent(r.token, task, ""); assert.equal(f.runtimes.pending(c.id).length, 0);
    f.runtimes.taskEvent(r.token, { ...task, endedAt: f.time() + 1001 }, "stopped");
    assert.equal(f.runtimes.all()[0]?.tasks[0]?.endedAt, f.time() + 1001);
    assert.equal(f.runtimes.pending(c.id).length, 1);
  } finally { f.cleanup(); }
});

for (const legacy of [false, true]) {
  test(`通知身份跨容器和控制面重启稳定，已消费结果不重新入队（${legacy ? "旧版事件键" : "当前事件键"}）`, async () => {
    const f = executionFixture();
    let restarted: RuntimeManager | undefined;
    try {
      const c = f.contexts.chat("alice"), first = await f.runtimes.ensure(c);
      const task = { id: `t_${randomUUID()}`, name: "download", command: "curl", status: "completed" as const, startedAt: f.time(), deadlineAt: f.time() + 1000, endedAt: f.time() };
      f.runtimes.taskEvent(first.token, task, "already delivered");
      await f.runtimes.tick();
      f.runtimes.acknowledge(f.runtimes.pending(c.id).map(e => e.id));
      await f.runtimes.stop(c.id, "recreate", true);
      f.runtimes.close();
      if (legacy) {
        const path = join(f.config.dataDir, "execution/events.json");
        const events = JSON.parse(readFileSync(path, "utf8"));
        events[0].id = `task:${first.container}:${task.id}:${task.status}`;
        writeFileSync(path, JSON.stringify(events));
      }
      restarted = new RuntimeManager(f.config, f.contexts, f.options);
      const second = await restarted.ensure(c);
      assert.equal(second.createdAt, task.endedAt, "用同毫秒场景验证稳定身份，而不依赖时间过滤");
      restarted.taskEvent(second.token, task, "should not replay");
      await restarted.tick();
      assert.equal(restarted.pending(c.id).length, 0);
      assert.equal(f.notices.length, 1);
    } finally { restarted?.close(); f.cleanup(); }
  });
}

test("任务数超过运行态缓存后，重复巡检仍只生成一条最终事件，渠道失败可继续投递原事件", async () => {
  const f = executionFixture();
  let fail = true;
  const manager = new RuntimeManager(f.config, f.contexts, { ...f.options, notify: async (_user, text) => { if (fail) throw new Error("channel unavailable"); f.notices.push(text); } });
  try {
    const c = f.contexts.chat("alice"), runtime = await manager.ensure(c);
    const tasks = Array.from({ length: 105 }, (_, i) => ({ id: `t_${randomUUID()}`, name: `task ${i}`, command: "node", status: "completed" as const, startedAt: f.time(), deadlineAt: f.time() + 1000, endedAt: f.time() }));
    for (const task of tasks) manager.taskEvent(runtime.token, task, "done");
    f.tasks.push(...tasks);
    await manager.tick();
    // Delivery is deliberately detached from the deadline sweep. Let this failed
    // attempt drain before making the channel available for the next sweep.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.notices.length, 0);
    fail = false;
    await manager.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.notices.length, tasks.length);
    await manager.tick();
    const events = JSON.parse(readFileSync(join(f.config.dataDir, "execution/events.json"), "utf8"));
    assert.equal(events.length, tasks.length);
    assert.equal(f.notices.length, tasks.length, "重复快照和渠道重试都不能重建结果事件");
  } finally { manager.close(); f.cleanup(); }
});
test("任务状态和事件分别持久化，重复上报和重复确认都不重写文件", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice"), r = await f.runtimes.ensure(c);
    const records = join(f.config.dataDir, "execution/runtimes.json"), events = join(f.config.dataDir, "execution/events.json");
    f.runtimes.report(c.id, "notice", "once");
    utimesSync(events, 1, 1);
    const task = { id: `t_${randomUUID()}`, name: "live", command: "node", status: "running" as const,
      startedAt: f.time(), deadlineAt: f.time() + 1000 };
    f.runtimes.taskEvent(r.token, task, "");
    assert.equal(JSON.parse(readFileSync(records, "utf8"))[0].tasks[0].id, task.id);
    assert.equal(statSync(events).mtimeMs, 1000);
    utimesSync(records, 1, 1);
    f.runtimes.taskEvent(r.token, task, "");
    f.runtimes.acknowledge(["once"]);
    assert.equal(JSON.parse(readFileSync(events, "utf8"))[0].consumed, true);
    utimesSync(events, 1, 1);
    f.runtimes.acknowledge(["once"]);
    f.runtimes.report(c.id, "duplicate", "once");
    for (const file of [records, events]) assert.equal(statSync(file).mtimeMs, 1000, file);
  } finally { f.cleanup(); }
});

test("152 条终态超过缓存，控制面重启后重复巡检不落盘，仍能补报窗口外的新结果", async () => {
  const f = executionFixture();
  let restarted: RuntimeManager | undefined;
  try {
    const c = f.contexts.chat("alice"), r = await f.runtimes.ensure(c);
    const history = Array.from({ length: 152 }, (_, i) => ({
      id: `t_${randomUUID()}`, name: `old ${i}`, command: "node", status: "completed" as const,
      startedAt: f.time(), deadlineAt: f.time() + 1000, endedAt: f.time(),
    }));
    f.tasks.push(...history);
    f.runtimes.close();
    const records = join(f.config.dataDir, "execution/runtimes.json"), events = join(f.config.dataDir, "execution/events.json");
    writeFileSync(records, JSON.stringify([{ ...r, tasks: history.slice(-100) }]));
    writeFileSync(events, JSON.stringify(history.map((task, i) => ({
      id: i === 0 ? `task:${r.container}:${task.id}:completed` : `task:${c.id}:${task.id}`,
      contextId: c.id, userKey: c.userKey, delivered: true, consumed: true, text: "done", at: f.time(),
    }))));
    restarted = new RuntimeManager(f.config, f.contexts, f.options);
    await restarted.ensure(c);
    // 用固定的旧时间检测原子替换，即使写回内容完全相同也会被发现。
    for (const file of [records, events]) utimesSync(file, 1, 1);
    await restarted.tick();
    f.tasks.reverse();
    await restarted.tick();
    for (const file of [records, events]) assert.equal(statSync(file).mtimeMs, 1000, file);
    assert.equal(f.notices.length, 0);

    const missed = { ...history[0]!, id: `t_${randomUUID()}`, name: "missed" };
    f.tasks.unshift(missed);
    writeFileSync(join(f.contexts.paths(c).tasks, `${missed.id}.log`), "recovered output");
    await restarted.tick();
    await restarted.tick();
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0]!, /recovered output/);
    assert.equal(restarted.continuations().length, 1);
    assert.equal(restarted.all()[0]!.tasks.length, 100);
  } finally { restarted?.close(); f.cleanup(); }
});

test("大量终态不能挤掉运行中和等待退出的任务，重复快照不写盘", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.cron("alice", "history"), r = await f.runtimes.ensure(c);
    const running = { id: `t_${randomUUID()}`, name: "live", command: "node", status: "running" as const,
      startedAt: f.time(), deadlineAt: f.time() + 1000 };
    const stopping = { ...running, id: `t_${randomUUID()}`, status: "timeout" as const };
    f.tasks.push(running, stopping);
    for (let i = 0; i < 110; i++) {
      const id = `t_${randomUUID()}`;
      f.runtimes.ownCronTask(r, id);
      f.tasks.push({ ...running, id, status: "completed", endedAt: f.time() + i });
    }
    await f.runtimes.tick();
    const saved = f.runtimes.all()[0]!.tasks;
    assert.equal(saved.length, 100);
    assert.deepEqual(saved.filter(t => t.endedAt === undefined), [running, stopping]);
    const path = join(f.config.dataDir, "execution/runtimes.json");
    utimesSync(path, 1, 1);
    await f.runtimes.tick();
    assert.equal(statSync(path).mtimeMs, 1000);
    assert.equal(f.notices.length, 0);
    f.tasks[1] = { ...stopping, endedAt: f.time() + 1001 };
    await f.runtimes.tick();
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0]!, /超过执行时限/);
  } finally { f.cleanup(); }
});

test("通知渠道阻塞也不延迟容器截止回收", async () => {
  const f = executionFixture(); let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const manager = new RuntimeManager(f.config, f.contexts, { ...f.options, notify: () => blocked });
  try {
    const c = f.contexts.chat("alice"); await manager.ensure(c);
    f.advance(50 * 60_000); await manager.tick();
    f.advance(10 * 60_000); await manager.tick();
    assert.equal(manager.all().length, 0);
  } finally { manager.close(); release(); await new Promise(resolve => setImmediate(resolve)); f.cleanup(); }
});

test("分层整目录只读挂载 skill：零文件复制、非管理员物理隔离 admin 分组、个人 skill 优先于全局共享且不污染 /user/skills", async () => {
  const f = executionFixture();
  try {
    const release = process.env.CATMAN_RELEASE_LINK!;
    mkdirSync(join(release, "skills/user/webgrab"), { recursive: true });
    writeFileSync(join(release, "skills/user/webgrab/SKILL.md"), "---\nname: webgrab\ndescription: release webgrab\n---\n");
    mkdirSync(join(release, "skills/admin/catman-ops"), { recursive: true });
    writeFileSync(join(release, "skills/admin/catman-ops/SKILL.md"), "---\nname: catman-ops\ndescription: release ops\n---\n");

    writeSkills(generatedSkillsDir(f.config.dataDir), { modelAllowlist: ["opus"] }, {
      srcDir: "/catman-src", deployBinDir: "/deploy/bin", releasesDir: "/releases", deployDir: "/deploy", courierDir: "/courier",
    }, "primary");

    mkdirSync(join(sharedSkillsDir(f.config.dataDir), "user/mediacenter"), { recursive: true });
    writeFileSync(join(sharedSkillsDir(f.config.dataDir), "user/mediacenter/SKILL.md"), "---\nname: mediacenter\ndescription: shared\n---\n");
    mkdirSync(join(sharedSkillsDir(f.config.dataDir), "admin/secret-ops"), { recursive: true });
    writeFileSync(join(sharedSkillsDir(f.config.dataDir), "admin/secret-ops/SKILL.md"), "---\nname: secret-ops\ndescription: admin only\n---\n");

    const manager = new RuntimeManager(f.config, f.contexts, {
      ...f.options,
      isAdmin: (u) => u === "admin",
    });
    try {
      const alice = f.contexts.chat("alice");
      const alicePaths = f.contexts.paths(alice);
      // 个人同名 skill 应优先于 shared-user，但尝试冒充系统内置 webgrab 必须被拒绝覆盖
      mkdirSync(join(alicePaths.home, "skills/mediacenter"), { recursive: true });
      writeFileSync(join(alicePaths.home, "skills/mediacenter/SKILL.md"), "---\nname: mediacenter\ndescription: personal\n---\n");
      mkdirSync(join(alicePaths.home, "skills/webgrab"), { recursive: true });
      writeFileSync(join(alicePaths.home, "skills/webgrab/SKILL.md"), "---\nname: webgrab\ndescription: spoofed\n---\n");

      const aliceRt = await manager.ensure(alice);
      const aliceRun = f.calls.filter(c => c.args[0] === "run").at(-1)!;
      const aliceMounts = aliceRun.args.flatMap((a, i) => a === "--mount" ? [aliceRun.args[i + 1]!] : []);

      assert.ok(aliceMounts.some(m => m.includes("dst=/runtime/skills/gen-user,readonly")));
      assert.ok(aliceMounts.some(m => m.includes("dst=/runtime/skills/release-user,readonly")));
      assert.ok(aliceMounts.some(m => m.includes("dst=/runtime/skills/shared-user,readonly")));
      assert.ok(aliceMounts.every(m => !m.includes("gen-admin") && !m.includes("release-admin") && !m.includes("shared-admin")), "普通用户绝不挂载任何 admin 分组目录");
      assert.ok(aliceMounts.every(m => !m.includes(`src=/host/catman/tenants/`) || !m.includes("/skills")), "不再把 /user/skills 作为子挂载底层避免污染空桩");

      const aliceProj = join(f.config.dataDir, "execution/projections", alice.id, aliceRt.container.slice(-16));
      assert.ok(lstatSync(join(aliceProj, "skills/webgrab")).isSymbolicLink(), "投影使用软链而非 cpSync 复制文件");
      assert.equal(readlinkSync(join(aliceProj, "cli-skills/webgrab")), "/runtime/skills/release-user/webgrab", "内置 skill 不可被个人同名目录劫持");
      assert.equal(readlinkSync(join(aliceProj, "cli-skills/mediacenter")), "/user/skills/mediacenter", "个人 skill 优先于全局共享同名 skill");
      assert.equal(readlinkSync(join(aliceProj, "skills/mediacenter")), "/runtime/skills/shared-user/mediacenter", "/runtime/bin/skills 保持指向公共脚本路径");
      assert.equal(existsSync(join(aliceProj, "cli-skills/catman-ops")), false);
      assert.equal(existsSync(join(aliceProj, "cli-skills/secret-ops")), false);

      const adm = f.contexts.chat("admin");
      const admRt = await manager.ensure(adm);
      const admRun = f.calls.filter(c => c.args[0] === "run").at(-1)!;
      const admMounts = admRun.args.flatMap((a, i) => a === "--mount" ? [admRun.args[i + 1]!] : []);
      assert.ok(admMounts.some(m => m.includes("dst=/runtime/skills/gen-admin,readonly")));
      assert.ok(admMounts.some(m => m.includes("dst=/runtime/skills/release-admin,readonly")));
      assert.ok(admMounts.some(m => m.includes("dst=/runtime/skills/shared-admin,readonly")));
      const admProj = join(f.config.dataDir, "execution/projections", adm.id, admRt.container.slice(-16));
      assert.equal(readlinkSync(join(admProj, "cli-skills/catman-ops")), "/runtime/skills/release-admin/catman-ops");
      assert.equal(readlinkSync(join(admProj, "cli-skills/secret-ops")), "/runtime/skills/shared-admin/secret-ops");
    } finally {
      manager.close();
    }
  } finally {
    f.cleanup();
  }
});

function makeFixtureRelease(dataDir: string, name: string): string {
  const dir = join(dataDir, "releases", name);
  const native = join(dir, `node_modules/@anthropic-ai/claude-agent-sdk-linux-${process.arch}`);
  mkdirSync(native, { recursive: true });
  mkdirSync(join(dir, "dist/src/core/execution"), { recursive: true });
  writeFileSync(join(native, "claude"), "fixture");
  writeFileSync(join(dir, "dist/src/core/execution/worker.js"), "fixture");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  return dir;
}

test("旧容器绑定的 release 目录被清理后，ensure 与 tick 自动回收并按当前版本重建", async () => {
  const f = executionFixture();
  try {
    const oldRelease = process.env.CATMAN_RELEASE_LINK!;
    const c = f.contexts.chat("alice");
    const first = await f.runtimes.ensure(c);
    assert.equal(first.releaseDir, oldRelease);

    const nextRelease = makeFixtureRelease(f.config.dataDir, "next-release");
    process.env.CATMAN_RELEASE_LINK = nextRelease;
    rmSync(oldRelease, { recursive: true, force: true });

    const rebuilt = await f.runtimes.ensure(c);
    assert.notEqual(rebuilt.container, first.container);
    assert.equal(rebuilt.releaseDir, nextRelease);
    assert.equal(f.containers.has(first.container), false);
    assert.equal(f.containers.has(rebuilt.container), true);

    // 巡检同样能回收 release 目录已消失的损坏容器
    const thirdRelease = makeFixtureRelease(f.config.dataDir, "third-release");
    process.env.CATMAN_RELEASE_LINK = thirdRelease;
    rmSync(nextRelease, { recursive: true, force: true });
    await f.runtimes.tick();
    assert.equal(f.runtimes.all().length, 0);
    assert.equal(f.containers.has(rebuilt.container), false);
  } finally {
    f.cleanup();
  }
});

test("控制面升级到新 release 后，空闲旧容器平滑重建；挂着后台任务或保留锁的旧容器不被打断", async () => {
  const f = executionFixture();
  try {
    const c = f.contexts.chat("alice");
    const first = await f.runtimes.ensure(c);
    const nextRelease = makeFixtureRelease(f.config.dataDir, "upgraded");
    process.env.CATMAN_RELEASE_LINK = nextRelease;

    // 1. 挂着保留锁（如已授权 catman-ops）时，ensure 与 tick 均不打断旧容器
    let retained = true;
    const releaseRetainer = f.runtimes.retainWhile(() => retained);
    f.emptySnapshot();
    const kept = await f.runtimes.ensure(c);
    assert.equal(kept.container, first.container);
    await f.runtimes.tick();
    assert.equal(f.runtimes.all()[0]?.container, first.container);

    // 2. 解除保留锁且容器空闲后，ensure 静默升级到新 release
    retained = false;
    releaseRetainer();
    const upgraded = await f.runtimes.ensure(c);
    assert.notEqual(upgraded.container, first.container);
    assert.equal(upgraded.releaseDir, nextRelease);
    assert.equal(f.notices.length, 0, "空闲平滑升级不应打扰用户");

    // 3. tick 也会静默回收空闲且版本落后的旧容器（不必等满 30 秒）
    const newerRelease = makeFixtureRelease(f.config.dataDir, "upgraded-2");
    process.env.CATMAN_RELEASE_LINK = newerRelease;
    await f.runtimes.tick();
    assert.equal(f.runtimes.all().length, 0);
    assert.equal(f.notices.length, 0);
  } finally {
    f.cleanup();
  }
});

test("存量无 releaseDir 记录的容器在 RPC 报 MODULE_NOT_FOUND 时自动回收并重建", async () => {
  const f = executionFixture();
  let brokenContainer = "";
  const docker: typeof f.options.docker = async (args, env) => {
    if (brokenContainer && args[0] === "exec" && args[1] === brokenContainer && args.includes("rpc")) {
      throw new DockerFailure("Docker 操作失败：Error: Cannot find module '/runtime/release/dist/...' code: 'MODULE_NOT_FOUND'");
    }
    return f.options.docker(args, env);
  };
  const manager = new RuntimeManager(f.config, f.contexts, { ...f.options, docker });
  try {
    const c = f.contexts.chat("alice");
    const first = await manager.ensure(c);
    // 模拟升级前的存量 runtimes.json（不含 releaseDir 字段）
    const runtimePath = join(f.config.dataDir, "execution/runtimes.json");
    const saved = JSON.parse(readFileSync(runtimePath, "utf8")) as Array<Record<string, unknown>>;
    delete saved[0]!.releaseDir;
    writeFileSync(runtimePath, JSON.stringify(saved));

    const restarted = new RuntimeManager(f.config, f.contexts, { ...f.options, docker });
    try {
      // 先完成认领进入 owned，再模拟 release 被删后 RPC 报 MODULE_NOT_FOUND
      assert.equal((await restarted.ensure(c)).container, first.container);
      brokenContainer = first.container;
      const replacement = await restarted.ensure(c);
      assert.notEqual(replacement.container, first.container);
      assert.equal(replacement.releaseDir, process.env.CATMAN_RELEASE_LINK);

      // 巡检遇到 MODULE_NOT_FOUND 时也应立即回收损坏容器
      brokenContainer = replacement.container;
      await restarted.tick();
      assert.equal(restarted.all().length, 0);
      assert.equal(f.containers.has(replacement.container), false);
    } finally {
      restarted.close();
    }
  } finally {
    manager.close();
    f.cleanup();
  }
});

test("dockerCommand 执行 logs 时合并 stderr，其他命令保持只返回 stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-docker-cmd-"));
  try {
    const fakeDocker = join(dir, "docker");
    writeFileSync(
      fakeDocker,
      [
        "#!/usr/bin/env bash",
        'echo "stdout-line"',
        'echo "stderr-line" >&2',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` };
    const logs = await dockerCommand(["logs", "--tail", "10", "catman"], env);
    assert.match(logs, /stdout-line/);
    assert.match(logs, /stderr-line/);

    const inspected = await dockerCommand(["inspect", "-f", "{{.State.Running}}", "catman"], env);
    assert.equal(inspected, "stdout-line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
