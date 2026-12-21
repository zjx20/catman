import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { LIVE_TASKS, TaskSupervisor, taskRequest } from "../src/core/execution/task-supervisor.js";

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error("等待任务超时"); await new Promise(resolve => setTimeout(resolve, 10)); }
}
test("后台任务保留调用 cwd 和环境，不继承短期或管理员令牌", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-task-")); const events: string[] = [];
  const manager = new TaskSupervisor({ dir, socket: join(dir, "rpc.sock"), killGraceMs: 20, onEvent: task => { events.push(task.status); } });
  try {
    await manager.listen();
    const task = await taskRequest("/tasks", "POST", { cmd: [process.execPath, "-e", 'require("fs").writeFileSync("result.json", JSON.stringify({cwd:process.cwd(),value:process.env.PROBE,admin:process.env.CATMAN_ADMIN_TOKEN,turn:process.env.CATMAN_SESSION_TOKEN}))'], cwd: dir,
      env: { PROBE: "owner-context", CATMAN_ADMIN_TOKEN: "never", CATMAN_SESSION_TOKEN: "never" }, timeoutMs: 3000 }, join(dir, "rpc.sock"));
    await waitFor(() => manager.get(task.id)?.endedAt !== undefined);
    const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    assert.deepEqual(result, { cwd: dir, value: "owner-context" });
    assert.equal(manager.get(task.id)?.status, "completed"); assert.equal(task.status, "running"); assert.deepEqual(events, ["running", "completed"]);
  } finally { await manager.close(); await new Promise(resolve => setTimeout(resolve, 30)); rmSync(dir, { recursive: true, force: true }); }
});
test("超时不可缺省或无限；任务忽略 SIGTERM 也会被杀", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-task-")); const manager = new TaskSupervisor({ dir, killGraceMs: 20 });
  try {
    const input = { cmd: [process.execPath, "-e", 'process.on("SIGTERM",()=>{});setInterval(()=>{},100)'], cwd: dir };
    for (const timeoutMs of [undefined, 0, Infinity, 86400_001, -1]) assert.throws(() => manager.start({ ...input, timeoutMs: timeoutMs as number }), /timeoutMs/);
    manager.start({ ...input, timeoutMs: 200 });
    await waitFor(() => manager.list()[0]?.endedAt !== undefined);
    assert.equal(manager.list()[0]?.status, "timeout");
  } finally { await manager.close(); await new Promise(resolve => setTimeout(resolve, 30)); rmSync(dir, { recursive: true, force: true }); }
});
test("停止整个任务进程组，子进程不能继续生成文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-task-")); const manager = new TaskSupervisor({ dir, killGraceMs: 20 });
  try {
    const child = join(dir, "child.js");
    writeFileSync(child, 'setTimeout(()=>require("fs").writeFileSync(process.argv[2],"leaked"),800);');
    const task = manager.start({ cmd: ["sh", "-c", 'node "$1" "$2" & wait', "sh", child, join(dir, "leaked")], cwd: dir, timeoutMs: 200 });
    await waitFor(() => manager.list()[0]?.endedAt !== undefined);
    await new Promise(resolve => setTimeout(resolve, 850));
    assert.equal(manager.list().find(t => t.id === task.id)?.status, "timeout"); assert.equal(existsSync(join(dir, "leaked")), false);
  } finally { await manager.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("执行环境重启只认定旧任务已中断，不重置 deadline 或自动重跑", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-task-"));
  try {
    const deadlineAt = Date.now() + 1000;
    writeFileSync(join(dir, LIVE_TASKS), JSON.stringify([{ id: `t_${randomUUID()}`, name: "old", command: "old", status: "running", startedAt: Date.now(), deadlineAt, pid: 99999 }]));
    const manager = new TaskSupervisor({ dir });
    assert.equal(manager.list()[0]?.status, "interrupted"); assert.equal(manager.list()[0]?.deadlineAt, deadlineAt); assert.equal(manager.list()[0]?.pid, undefined);
    await manager.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("控制面预分配的任务身份贯穿事件且不能重复启动", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-task-id-"));
  const events: string[] = [], manager = new TaskSupervisor({ dir, onEvent: task => { events.push(task.id); } });
  try {
    const id = `t_${randomUUID()}`, request = { id, cmd: [process.execPath, "-e", "process.exit(0)"], cwd: dir, timeoutMs: 3000 };
    assert.equal(manager.start(request).id, id);
    await waitFor(() => manager.get(id)?.endedAt !== undefined);
    assert.deepEqual(events, [id, id]);
    assert.throws(() => manager.start(request), /任务.*存在/);
    assert.throws(() => manager.start({ ...request, id: "../outside" }), /任务.*无效/);
  } finally { await manager.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("CLI 在登记完成前快速退出，仍转发真实退出码而不是误报成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-fast-cli-"));
  const socket = join(dir, "rpc.sock"); const manager = new TaskSupervisor({ dir, socket, killGraceMs: 20 });
  try {
    await manager.listen();
    const cli = fileURLToPath(new URL("../src/core/execution/task-cli.ts", import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), cli, "exec", "--", process.execPath, "-e", "process.exit(7)"], {
      env: { ...process.env, CATMAN_TASK_SOCKET: socket, CATMAN_AGENT_ID: randomUUID() }, timeout: 5000,
    }), (error: unknown) => (error as { code?: number }).code === 7);
  } finally { await manager.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("上报失败后重启按批补报，确认后不再返回，历史列表和单条查询仍可读", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-report-")), socket = join(dir, "sock");
  let manager = new TaskSupervisor({ dir, socket, killGraceMs: 5, onEvent: task => {
    if (task.endedAt !== undefined) throw new Error("模拟断连");
  } });
  try {
    const task = manager.start({ cmd: ["sh", "-c", "echo hello"], cwd: dir, timeoutMs: 10000 });
    await waitFor(() => manager.list()[0]?.endedAt !== undefined);
    await manager.close();
    const old = join(dir, "tasks.json");
    writeFileSync(old, "旧版记录不应读取");
    const extra = Array.from({ length: 150 }, () => ({ ...manager.get(task.id)!, id: `t_${randomUUID()}` }));
    for (const row of extra) writeFileSync(join(dir, row.id + ".result.json"), JSON.stringify(row));
    writeFileSync(join(dir, LIVE_TASKS), JSON.stringify([...manager.list(), ...extra]));
    manager = new TaskSupervisor({ dir, socket });
    await manager.listen();
    for (const n of [64, 64, 23, 0]) {
      const snapshot = await taskRequest("/processes", "GET", undefined, socket);
      assert.equal(snapshot.tasks.length, n);
      assert.equal(snapshot.moreTasks, n === 64);
      await taskRequest("/tasks/ack", "POST", { ids: snapshot.tasks.map((t: {id: string}) => t.id) }, socket);
    }
    assert.deepEqual(manager.list(), []);
    assert.equal((await taskRequest("/tasks/" + task.id, "GET", undefined, socket)).status, "completed");
    const cli = fileURLToPath(new URL("../src/core/execution/task-cli.ts", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), cli, "list"], {
      env: { ...process.env, CATMAN_TASKS_DIR: dir, CATMAN_TASK_SOCKET: socket },
    });
    assert.equal(JSON.parse(stdout).length, 151);
    await manager.close();
    manager = new TaskSupervisor({ dir, socket });
    assert.deepEqual(manager.list(), []);
    assert.equal(readFileSync(old, "utf8"), "旧版记录不应读取");
    assert.equal(existsSync(join(dir, "events.jsonl")), false);
  } finally { await manager.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("写完结果但尚未更新活动表就重启，原退出码优先，已确认 ID 不能再启动", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-commit-"));
  const id = `t_${randomUUID()}`, socket = join(dir, "sock");
  const task = { id, command: "sh", name: "test", startedAt: 123, deadlineAt: 456, status: "running" };
  writeFileSync(join(dir, LIVE_TASKS), JSON.stringify([task]));
  writeFileSync(join(dir, id + ".result.json"), JSON.stringify({ ...task, status: "failed", endedAt: 300, exitCode: 9 }));
  const manager = new TaskSupervisor({ dir, socket });
  try {
    await manager.listen();
    assert.equal(manager.list()[0]?.exitCode, 9);
    await taskRequest("/tasks/ack", "POST", { ids: [id] }, socket);
    assert.throws(() => manager.start({ id, cmd: ["true"], timeoutMs: 1000, cwd: dir }), /已存在/);
  } finally { await manager.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("小块日志合并追加，多轮轮转后仍能读到精确的最后 256 KiB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catman-log-"));
  try {
    const { TaskLog } = await import("../src/core/execution/task-log.js");
    const path = join(dir, "task.log"), log = new TaskLog(path);
    for (let i = 0; i < 100; i++) log.append(Buffer.alloc(100, 120));
    assert.equal(existsSync(path), false);
    const bytes = Buffer.alloc(902123);
    for (let i = 0; i < bytes.length; i++) bytes[i] = 33 + i % 80;
    for (let i = 0; i < bytes.length; i += 237) log.append(bytes.subarray(i, i + 237));
    assert.equal(log.finish(), bytes.subarray(-1200).toString());
    assert.deepEqual(readFileSync(path), bytes.subarray(-256 * 1024));
    assert.equal(existsSync(path + ".1"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
