import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { executionFixture } from "./helpers/execution.js";
import { OpsManager } from "../src/core/execution/ops.js";
import { parseOpsMounts } from "../src/core/execution/ops-config.js";
import { installOpsConnection } from "../src/core/execution/ops-cli.js";
import { CODEX_PROBE_PAT } from "../src/core/execution/codex-probe.js";
import { loadConfig } from "../src/config.js";
import { ContextStore } from "../src/core/execution/contexts.js";
import { ExecutionArtifacts } from "../src/core/execution/artifacts.js";
import { RuntimeManager, DockerFailure } from "../src/core/execution/runtime.js";

function fixture() {
  const f = executionFixture(true);
  const config = { ...f.config, ops: { image: "catman-ops:test", mounts: parseOpsMounts('["/opt/services","/mnt/usb"]'), dockerSocket: true, memory: "256m", maxActive: 1 } };
  let admin = true;
  const notices: string[] = [];
  const options = { isAdmin: () => admin, notify: (_user: string, _context: string, text: string) => { notices.push(text); }, now: f.time,
    createKeys: async (dir: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "client_key"), "private-key-secret"); writeFileSync(join(dir, "host_key.pub"), "ssh-ed25519 AAAATEST host"); } };
  const ops = new OpsManager(config, f.contexts, f.runtimes, options);
  return { ...f, config, ops, notices, opsOptions: options, demote: () => { admin = false; }, cleanup: () => { ops.close(); f.cleanup(); } };
}

test("守护人格 Compose 运维配置可独立覆盖，配置损坏不阻塞救援启动", () => {
  const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
  const rescue = compose.split("\n  catman-rescue:")[1]!.split("\n    volumes:")[0]!;
  for (const key of ["ENABLED", "MOUNTS", "DOCKER_SOCKET", "IMAGE", "MEMORY", "MAX_ACTIVE"]) {
    assert.ok(rescue.includes("CATMAN_OPS_" + key + ": ${CATMAN_RESCUE_OPS_" + key + ":-${CATMAN_OPS_" + key + ":-"), key);
  }
  const original = process.env;
  try {
    process.env = { CATMAN_PERSONA: "rescue", CATMAN_OPS_ENABLED: "true", CATMAN_OPS_MOUNTS: '["/srv"]' };
    assert.equal(loadConfig().ops?.mounts[0]?.target, "/srv");
    process.env.CATMAN_OPS_MOUNTS = '["/"]';
    assert.equal(loadConfig().ops, undefined);
    process.env.CATMAN_PERSONA = "primary";
    assert.throws(() => loadConfig(), /受保护/);
  } finally { process.env = original; }
});

test("守护人格只挂运维手册，独立授权并在切换引擎时回收，主人格授权不受影响", async t => {
  const f = fixture();
  const dataDir = join(f.config.mainDataDir, "rescue");
  const config = {
    ...f.config, dataDir, persona: "rescue" as const, apiBase: "http://catman-rescue:8788",
    codexAccountApiBase: "https://catman-rescue:9789", codexModelApiBase: "http://catman-rescue:9788",
    acpCommand: ["test-acp"],
  };
  // 模拟 Docker 只检查投影和启动参数，不执行这些占位程序。
  const bin = join(config.mainDataDir, "harness/codex/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["codex", "codex-acp"]) symlinkSync(process.execPath, join(bin, name));
  const oldEnv = process.env;
  process.env = { ...oldEnv, CATMAN_CODEX_PAT: CODEX_PROBE_PAT };
  t.after(() => { process.env = oldEnv; });
  const contexts = new ContextStore(dataDir);
  const runtimes = new RuntimeManager(config, contexts, { ...f.options, disabledSkills: () => ["catman-ops"] });
  const ops = new OpsManager(config, contexts, runtimes, f.opsOptions);
  t.after(() => { ops.close(); runtimes.close(); f.cleanup(); });
  const adminRoot = join(process.env.CATMAN_RELEASE_LINK!, "skills/admin");
  for (const name of ["catman-ops", "other"]) {
    mkdirSync(join(adminRoot, name), { recursive: true });
    writeFileSync(join(adminRoot, name, "SKILL.md"), "---\nname: catman-ops\n---\n");
  }
  const primary = await f.runtimes.ensure(f.contexts.chat("admin"));
  const first = await f.ops.request(primary, "主会话");
  await f.ops.grant("admin", first.id);
  const ctx = contexts.chat("admin");
  let parent = await runtimes.ensure(ctx, "claude");
  const run = f.calls.filter(c => c.args[0] === "run").at(-1)!;
  assert.equal(run.env?.CATMAN_API_BASE, config.apiBase);
  const target = "/runtime/skills/release-admin/catman-ops";
  assert.deepEqual(run.args.filter(a => a.includes("/skills/admin")), [
    `type=bind,src=/host/catman/releases/fixture/skills/admin/catman-ops,dst=${target},readonly`,
  ]);
  assert.ok(!run.args.some(a => a.split(",").includes("dst=/catman-src") || a.includes("docker.sock")));
  const projection = new ExecutionArtifacts(dataDir).projection(ctx.id, parent.container.slice(-16));
  for (const dir of ["skills", "cli-skills"]) assert.equal(readlinkSync(join(projection, dir, "catman-ops")), target);
  await assert.rejects(ops.grant("admin", first.id), /没有属于/);
  await assert.rejects(ops.connection(parent), /尚未/);
  for (const harness of ["agy", "codex", "acp", "claude"] as const) {
    const request = await ops.request(parent, "守护会话");
    await assert.rejects(f.ops.grant("admin", request.id), /没有属于/);
    await ops.grant("admin", request.id);
    const connection = await ops.connection(parent);
    assert.match(connection.description, /守护人格/);
    assert.doesNotMatch(connection.description, /自进化源码拉取/);
    const command = f.calls.find(c => c.args[0] === "run" && c.args.includes(request.container))!;
    assert.ok(command.args.some(a => a.includes("src=/host/catman/rescue/tenants/")));
    assert.ok(command.args.some(a => a.includes("src=/host/catman/rescue/execution/ops/")));
    const replacement = await runtimes.ensure(ctx, harness);
    assert.notEqual(replacement.container, parent.container);
    assert.equal(ops.list("admin").length, 0);
    assert.ok(!f.containers.has(request.container));
    await assert.rejects(ops.connection(replacement), /尚未/);
    assert.equal(replacement.harness, harness);
    parent = replacement;
  }
  assert.equal((await f.ops.connection(primary)).id, first.id);
});

test("部署运维目录支持多个完整目录和只读映射，拒绝危险或重叠目标", () => {
  assert.deepEqual(parseOpsMounts('["/opt/services","/mnt/usb"]'), [{ source: "/opt/services", target: "/opt/services", readOnly: false }, { source: "/mnt/usb", target: "/mnt/usb", readOnly: false }]);
  assert.deepEqual(parseOpsMounts('[{"source":"/host/config","target":"/config","readOnly":true}]'), [{ source: "/host/config", target: "/config", readOnly: true }]);
  for (const bad of ['{}', '["relative"]', '["/opt/../etc"]', '["/tmp"]', '["/usr/bin"]', '["/"]', '["/opt/x,readonly"]', '["/opt/services","/opt/services/a"]', '[{"source":"/opt/services","readOnly":"false"}]']) assert.throws(() => parseOpsMounts(bad), Error, bad);
});

test("申请不启动容器；硬授权冻结部署挂载，系统清单不泄露私钥", async () => {
  const f = fixture();
  try {
    const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
    const request = await f.ops.request(parent, "排查宿主服务");
    assert.equal(f.calls.filter(c => c.args[0] === "run").length, 1);
    assert.match(f.notices[0]!, /\/授权 o_/);
    await assert.rejects(f.ops.connection(parent), /尚未/);
    await assert.rejects(f.ops.requireHostAccess(parent), /尚未/);
    await assert.rejects(f.ops.grant("other-admin", request.id), /没有属于/);
    const { record: active } = await f.ops.grant("admin", request.id);
    assert.equal(active.state, "active");
    await f.ops.requireHostAccess(parent);
    const call = f.calls.filter(c => c.args[0] === "run")[1]!;
    assert.ok(call.args.includes("type=bind,src=/opt/services,dst=/opt/services"));
    assert.ok(call.args.includes("type=bind,src=/mnt/usb,dst=/mnt/usb"));
    assert.ok(call.args.includes("type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock"));
    assert.ok(!call.args.includes("--privileged"));
    assert.ok(!call.args.includes("-p"));
    const repeated = await f.ops.grant("admin", request.id);
    assert.equal(repeated.record.container, active.container); assert.equal(repeated.newlyGranted, false);
    assert.equal(f.calls.filter(c => c.args[0] === "run").length, 2);
    const description = f.ops.description(active);
    assert.match(description, /挂载：\n\n- `/);
    assert.ok(description.includes(`\n\n\`\`\`text\n/运维回收 ${active.id}\n\`\`\``));
    for (const expected of ["/opt/services", "/mnt/usb", "/var/run/docker.sock", "root", "workspace", "SSH", "同生共死"]) assert.ok(description.includes(expected));
    assert.ok(!description.includes("private-key-secret"));
    assert.ok(description.includes(`catman-ops exec -- docker exec --user ${statSync(f.config.srcDir).uid} '${f.config.containerName}' git -C '${f.config.srcDir}' fetch --prune --no-recurse-submodules origin`));
    assert.ok(f.calls.some(c => c.args[0] === "network" && c.args[1] === "create" && c.args.includes("--internal")));
  } finally { f.cleanup(); }
});

test("凭证只给已授权的原容器；SSH 配置固定主机密钥，工具输出不含私钥", async () => {
  const f = fixture(); let temp: string | undefined;
  try {
    const context = f.contexts.chat("admin"), parent = await f.runtimes.ensure(context);
    const request = await f.ops.request(parent, "检查配置"); await f.ops.grant("admin", request.id);
    const other = await f.runtimes.ensure(f.contexts.chat("admin"));
    await assert.rejects(f.ops.connection(other), /尚未/);
    const connection = await f.ops.connection(parent), installed = installOpsConnection(connection); temp = dirname(installed.configPath);
    assert.ok(!installed.text.includes("private-key-secret"));
    assert.match(installed.text, /ssh -F/); assert.match(installed.text, /scp -F/);
    assert.match(readFileSync(installed.configPath, "utf8"), /StrictHostKeyChecking yes/);
    assert.equal(statSync(join(temp, "identity")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(temp, "identity"), "utf8"), "private-key-secret");
    await f.runtimes.stop(context.id, "回收");
    await assert.rejects(f.ops.connection(parent), /失效/);
    assert.equal(f.ops.list("admin").length, 0);
    const replacement = await f.runtimes.ensure(context);
    await assert.rejects(f.ops.connection(replacement), /尚未/);
    const removals = f.calls.filter(c => c.args[0] === "rm");
    assert.equal(removals[0]?.args.at(-1), request.container, "先终止运维进程，再终止父容器");
    assert.equal(removals[1]?.args.at(-1), parent.container);
  } finally { if (temp) rmSync(temp, { recursive: true, force: true }); f.cleanup(); }
});

test("运维没有独立时限；待授权和运行中阻止空容器快速回收，原闲置期限仍回收父子", async () => {
  const f = fixture();
  try {
    const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
    const request = await f.ops.request(parent, "长任务"); f.emptySnapshot();
    f.advance(31_000); await f.runtimes.tick(); assert.equal(f.runtimes.all().length, 1);
    await f.ops.grant("admin", request.id);
    f.advance(31_000); await f.runtimes.tick(); assert.equal(f.runtimes.all().length, 1);
    f.advance(7 * 24 * 3600_000); await f.ops.tick(); assert.equal(f.ops.list("admin").length, 1);
    await f.runtimes.tick(); assert.equal(f.ops.list("admin").length, 0); assert.equal(f.runtimes.all().length, 0);
  } finally { f.cleanup(); }
});

test("控制服务重启保留原父容器授权，管理员降权回收运维环境", async () => {
  const f = fixture(); let restarted: OpsManager | undefined; let manager: RuntimeManager | undefined;
  try {
    const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
    const request = await f.ops.request(parent, "排查"); await f.ops.grant("admin", request.id); f.ops.close();
    manager = new RuntimeManager(f.config, f.contexts, f.options);
    restarted = new OpsManager(f.config, f.contexts, manager, f.opsOptions);
    await restarted.tick(); assert.equal((await restarted.connection(parent)).id, request.id);
    f.demote(); await restarted.tick(); assert.equal(f.containers.has(request.container), false);
    await assert.rejects(restarted.connection(parent), /管理员/);
  } finally { restarted?.close(); manager?.close(); f.cleanup(); }
});

test("部署变更不能悄悄扩大已有申请，cron 和非管理员不能申请", async () => {
  const f = fixture();
  try {
    const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
    const request = await f.ops.request(parent, "排查");
    f.config.ops.mounts.push({ source: "/opt/extra", target: "/extra", readOnly: false });
    await assert.rejects(f.ops.grant("admin", request.id), /配置已经变化/);
    assert.equal(f.calls.filter(c => c.args[0] === "run").length, 1);
    const cron = await f.runtimes.ensure(f.contexts.cron("admin", "job"));
    await assert.rejects(f.ops.request(cron, "后台提权"), /聊天会话/);
    f.demote(); await assert.rejects(f.ops.request(parent, "提权"), /管理员/);
  } finally { f.cleanup(); }
});

test("同用户不同会话不共享授权，部署并发上限机械生效", async () => {
  const f = fixture();
  try {
    const a = await f.runtimes.ensure(f.contexts.chat("admin")), b = await f.runtimes.ensure(f.contexts.chat("admin"));
    const ar = await f.ops.request(a, "A"), br = await f.ops.request(b, "B");
    await f.ops.grant("admin", ar.id);
    await assert.rejects(f.ops.grant("admin", br.id), /数量已达/);
    await assert.rejects(f.ops.connection(b), /尚未/);
    await f.ops.revoke("admin", ar.id); await f.ops.grant("admin", br.id);
    assert.equal(f.runtimes.all().length, 2, "手动回收运维环境保留主会话");
  } finally { f.cleanup(); }
});

test("父容器外部消失时巡检回收依附环境", async () => {
  const f = fixture();
  try {
    const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
    const request = await f.ops.request(parent, "排查"); await f.ops.grant("admin", request.id);
    f.containers.delete(parent.container); await f.ops.tick();
    assert.equal(f.ops.list("admin").length, 0); assert.equal(f.containers.has(request.container), false);
  } finally { f.cleanup(); }
});

test("授权与父容器回收并发时不会遗留运维容器或把权限传到新实例", async () => {
  const f = fixture(); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  f.ops.close();
  const ops = new OpsManager(f.config, f.contexts, f.runtimes, { ...f.opsOptions, createKeys: async dir => { entered(); await gate; await f.opsOptions.createKeys(dir); } });
  try {
    const context = f.contexts.chat("admin"), parent = await f.runtimes.ensure(context), request = await ops.request(parent, "排查");
    const grant = ops.grant("admin", request.id); await started;
    const stop = f.runtimes.stop(context.id, "回收"); release(); await Promise.all([grant, stop]);
    assert.equal(ops.list("admin").length, 0); assert.equal(f.containers.has(request.container), false);
    const next = await f.runtimes.ensure(context); await assert.rejects(ops.connection(next), /尚未/);
  } finally { release(); ops.close(); f.cleanup(); }
});

test("无法确认运维容器已终止时保留父容器与清理记录，恢复后重试回收", async () => {
  const f = fixture(); f.ops.close(); let fail = false;
  const manager = new RuntimeManager(f.config, f.contexts, { ...f.options, docker: async (args, env) => {
    if (fail && args[0] === "rm" && args.at(-1)?.startsWith("catman-ops-")) throw new Error("daemon unavailable");
    return f.options.docker(args, env);
  } });
  const ops = new OpsManager(f.config, f.contexts, manager, f.opsOptions);
  try {
    const context = f.contexts.chat("admin"), parent = await manager.ensure(context), request = await ops.request(parent, "排查");
    await ops.grant("admin", request.id); fail = true;
    await assert.rejects(manager.stop(context.id, "停止"), /daemon unavailable/);
    assert.ok(manager.resolve(parent.token)); assert.ok(f.containers.has(request.container));
    assert.equal(ops.list("admin")[0]?.state, "revoking");
    assert.ok(existsSync(join(f.config.dataDir, "execution/ops", request.id, "client_key")));
    await assert.rejects(ops.connection(parent), /尚未/);
    fail = false; await manager.stop(context.id, "重试");
    assert.equal(manager.all().length, 0); assert.equal(ops.list("admin").length, 0);
    assert.ok(!existsSync(join(f.config.dataDir, "execution/ops", request.id)));
  } finally { ops.close(); manager.close(); f.cleanup(); }
});

test("仅目录运维不会获得 Docker 权限或借自进化制备扩大权限", async () => {
  const f = fixture(); f.config.ops.dockerSocket = false;
  try {
    const parent = await f.runtimes.ensure(f.contexts.chat("admin")), request = await f.ops.request(parent, "目录排查");
    const { record } = await f.ops.grant("admin", request.id);
    assert.match(f.ops.description(record), /Docker socket：未挂载/);
    assert.doesNotMatch(f.ops.description(record), /自进化源码拉取|docker exec/);
    assert.ok(!f.calls.filter(c => c.args[0] === "run")[1]!.args.some(a => a.includes("docker.sock")));
    await assert.rejects(f.ops.requireHostAccess(parent), /包含 Docker socket/);
  } finally { f.cleanup(); }
});

test("源码拉取命令按当前部署生成，容器名和路径保留为完整参数，不解释 shell 内容", async () => {
  const f = fixture();
  try {
    f.config.containerName = "catman-primary-custom";
    f.config.srcDir = join(f.root, "source '$(touch injected)' with spaces"); mkdirSync(f.config.srcDir);
    const ops = new OpsManager(f.config, f.contexts, f.runtimes, f.opsOptions);
    try {
      const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
      const request = await ops.request(parent, "通过 SSH 拉取源码");
      const command = ops.description(request).split("\n").find(line => line.startsWith("catman-ops exec --")); assert.ok(command);
      const bin = join(f.root, "bin"); mkdirSync(bin);
      writeFileSync(join(bin, "catman-ops"), '#!/bin/sh\nprintf "%s\\0" "$@"\n', { mode: 0o700 });
      const result = execFileSync("sh", ["-c", command], { cwd: f.root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      assert.deepEqual(result.toString().split("\0").slice(0, -1), ["exec", "--", "docker", "exec", "--user", String(statSync(f.config.srcDir).uid), "catman-primary-custom", "git", "-C", f.config.srcDir, "fetch", "--prune", "--no-recurse-submodules", "origin"]);
      assert.equal(existsSync(join(f.root, "injected")), false);
    } finally { ops.close(); }
  } finally { f.cleanup(); }
});

test("部署配置收紧后不再发凭证，巡检回收旧授权且保留主会话", async () => {
  const f = fixture();
  try {
    const parent = await f.runtimes.ensure(f.contexts.chat("admin")), request = await f.ops.request(parent, "排查");
    await f.ops.grant("admin", request.id); f.config.ops.dockerSocket = false;
    await assert.rejects(f.ops.connection(parent), /配置已经变化/);
    await assert.rejects(f.ops.grant("admin", request.id), /配置已经变化/);
    await f.ops.tick(); assert.equal(f.ops.list("admin").length, 0); assert.equal(f.runtimes.all().length, 1);
  } finally { f.cleanup(); }
});

test("重启后父子均消失，断开 endpoint 缺失仍删除网络，释放唯一名额；真实错误保留材料", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
  const r = await f.ops.request(parent, "回收");
  await f.ops.grant("admin", r.id);
  f.ops.close();
  f.runtimes.close();
  f.containers.clear();
  const key = join(f.config.dataDir, "execution", "ops", r.id, "client_key");
  let failure = "daemon unavailable", removals = 0;
  const docker = async (args: string[]) => {
    if ((args.includes(parent.container) || args.includes(r.container)) && ["exec", "inspect", "rm"].includes(args[0]!)) {
      throw new DockerFailure("No such container", true);
    }
    if (args[0] === "network" && args[1] === "disconnect") {
      if (failure && failure !== "active endpoints") throw new DockerFailure(failure);
      throw new DockerFailure(`Docker 操作失败：Error response from daemon: endpoint ${parent.container} not found\n`);
    }
    if (args[0] === "network" && args[1] === "rm") {
      assert.equal(args[2], r.network);
      if (failure) throw new DockerFailure(failure);
      removals++;
    }
    return f.options.docker(args);
  };
  const config = { ...f.config, maxActiveRuntimes: 1 };
  const restart = () => {
    const manager = new RuntimeManager(config, f.contexts, { ...f.options, docker });
    const ops = new OpsManager(config, f.contexts, manager, f.opsOptions);
    t.after(() => { ops.close(); manager.close(); });
    return { manager, ops };
  };
  const first = restart();
  for (failure of ["daemon unavailable", "permission denied", "endpoint other not found", "active endpoints"]) {
    await first.manager.tick();
    await first.ops.tick();
    assert.equal(first.manager.all().length, 1);
    assert.equal(first.ops.list("admin")[0]?.state, "revoking");
    assert.ok(existsSync(key));
    assert.equal(removals, 0);
  }
  first.ops.close();
  first.manager.close();
  failure = "";
  const { manager, ops } = restart();
  await manager.tick();
  await ops.tick();
  await manager.tick();
  await ops.reclaimParent(parent);
  assert.equal(removals, 1);
  assert.equal(manager.all().length, 0);
  assert.equal(ops.list("admin").length, 0);
  assert.ok(!existsSync(key));
  await manager.ensure(f.contexts.chat("admin"));
});

test("相同巡检故障限频但不停止重试，变化的错误立即报告", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const warn = t.mock.method(console, "warn", () => {});
  const parent = await f.runtimes.ensure(f.contexts.chat("admin"));
  await f.ops.request(parent, "检查");
  f.failInspect(new DockerFailure("daemon unavailable"));
  const start = f.calls.length;
  for (let i = 0; i < 4; i++) await f.ops.tick();
  assert.equal(f.calls.length - start, 4);
  assert.equal(warn.mock.callCount(), 1);
  f.advance(300_000);
  await f.ops.tick();
  f.failInspect(new DockerFailure("permission denied"));
  await f.ops.tick();
  assert.equal(warn.mock.callCount(), 3);
  assert.equal(f.ops.list("admin").length, 1);
});
