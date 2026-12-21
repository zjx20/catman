import { execFile } from "node:child_process";
import { lstat, opendir, readlink } from "node:fs/promises";
import { join, dirname } from "node:path";
import { promisify } from "node:util";
import { CONTROL_FILES, HOME_ENTRIES, ROOT_DIRS } from "./storage.js";
import { readJsonFile, writeJsonFileAtomic } from "./file-store.js";
import type { ContextStore } from "./execution/contexts.js";

const day = 86_400_000;
const run = promisify(execFile);
const check = (path: string) => lstat(path).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== "ENOENT") throw e;
  return undefined;
});
const knownExecution = new Set(["contexts.json", "runtimes.json", "events.json", "pending-v2", "receipts-v2", "schema.json",
  "storage-bridge", "storage-health.json", "generated-skills", "ops", "wrappers", "builds", "projections",
  "codex-ca", "harness", "continuations.json", "collaboration", "model-catalog.json", "codex-models.json", "shared-tools.json",
  "cron-handles.json"]);
type Report = { at: number; warnings: string[]; cacheKiB: Record<string, number>; truncated: boolean };

// 只在控制面本地报告。只查目录元数据，不读租户文件，不递归跟随链接，不在日志泄露文件名。
export async function inspectStorage(root: string, contexts: ContextStore, now = Date.now()): Promise<Report> {
  const report: Report = { at: now, warnings: [], cacheKiB: {}, truncated: false };
  const warn = (s: string) => {
    if (report.warnings.length < 200) report.warnings.push(s);
    else report.truncated = true;
  };
  let budget = 20000;
  async function* entries(dir: string) {
    if (!(await check(dir))?.isDirectory()) return;
    for await (const item of await opendir(dir)) {
      if (--budget < 0) { report.truncated = true; return; }
      yield item;
    }
  }
  const registry = new Set(contexts.all().map(c => contexts.paths(c).root));
  const npm: string[] = [];
  const count = async (kind: string, paths: string[]) => {
    if (!paths.length) return;
    try {
      // du 默认不追踪软链接。参数固定为受管目录，不接收文件名或用户输入。
      const { stdout } = await run("du", ["-skx", "--", ...paths], { timeout: 30_000, maxBuffer: 256 * 1024 });
      const size = stdout.trim().split("\n").reduce((sum, row) => sum + parseInt(row, 10), 0);
      if (!Number.isFinite(size)) throw new Error();
      report.cacheKiB[kind] = size;
    } catch { warn(kind + " 统计不完整"); }
  };
  if (((await lstat(root)).mode & 0o002) !== 0) warn("数据根允许其他用户写入");
  for await (const entry of entries(root)) {
    const k = entry.name;
    if (entry.isDirectory() && ROOT_DIRS.includes(k)) continue;
    if (entry.isSymbolicLink()) {
      const target = k === "claude" ? "execution/harness/claude" : k === "npm-cache" ? "cache/npm" :
        Object.hasOwn(CONTROL_FILES, k) ? CONTROL_FILES[k as keyof typeof CONTROL_FILES] + "/" + k : "";
      if (target && await readlink(join(root,k)) === target) {
        if (!await check(join(root,target))) warn("兼容入口目标缺失 " + k);
        continue;
      }
    }
    warn("根目录待核对 " + k);
  }
  for (const name of ["execution", "vault", "config", "state", "archive"]) {
    const info = await check(join(root, name));
    if (info && (!info.isDirectory() || (info.mode & 0o077))) warn("受限目录权限异常 " + name);
  }
  for await (const entry of entries(join(root,"execution"))) {
    if (!knownExecution.has(entry.name)) warn("执行目录待核对 " + entry.name);
  }
  for (const pointer of ["current", "stable", "pinned", "pinned-prev"]) {
    const link = join(root,"releases",pointer);
    if (!(await check(link))?.isSymbolicLink()) continue;
    const sha = await readlink(link);
    if (!/^[a-f0-9]{40}$/.test(sha) || !(await check(join(dirname(link),sha)))?.isDirectory()) warn("版本链接异常 " + pointer);
  }
  let oldLogs = 0;
  for await (const entry of entries(join(root, "execution", "builds"))) {
    if (entry.isFile() && /^\d+\.log$/.test(entry.name) && Number(entry.name.slice(0,-4)) < now - 90*day) oldLogs++;
  }
  if (oldLogs) warn("超过 90 天的制备日志 " + oldLogs + " 份");
  for await (const t of entries(join(root, "tenants"))) {
    if (!t.isDirectory() || !/^[a-f0-9]{32}$/.test(t.name)) { warn("租户目录异常"); continue; }
    const tenant = join(root, "tenants", t.name);
    for await (const item of entries(join(tenant,"home"))) {
      if (!HOME_ENTRIES.includes(item.name)) warn(t.name + " 个人目录待核对 " + item.name);
      if (item.isSymbolicLink()) warn(t.name + " 个人顶层链接需复核 " + item.name);
    }
    for await (const c of entries(join(tenant, "contexts"))) {
      const dir = join(tenant, "contexts", c.name);
      if (!c.isDirectory() || !registry.delete(dir)) { warn(t.name + " 未登记上下文 " + c.name); continue; }
      const work = join(dir, "work"), sdk = join(dir,"sdk");
      if ((await check(work))?.isDirectory()) {
        const tmp = await check(join(work,"tmp"));
        if (tmp?.isDirectory() && tmp.mtimeMs < now - 30*day) warn(c.name + " 工作区 tmp 目录超过 30 天未变更");
      }
      if ((await check(sdk))?.isDirectory() && (await check(join(sdk, ".npm")))?.isDirectory()) {
        if (npm.length < 512) npm.push(join(sdk,".npm"));
        else report.truncated = true;
      }
    }
  }
  if (registry.size && !report.truncated) warn("已登记但未找到目录的上下文 " + registry.size + " 个");
  await count("sdk-npm", npm);
  if ((await check(join(root,"cache")))?.isDirectory() && (await check(join(root,"cache/npm")))?.isDirectory()) await count("npm", [join(root,"cache/npm")]);
  else if ((await check(join(root,"npm-cache")))?.isDirectory()) await count("npm", [join(root,"npm-cache")]);
  return report;
}

// 每日检查是否到期，跨重启复用检查时间。异常不能影响消息处理或启动。
export function scheduleStorageHealth(root: string, contexts: ContextStore): () => void {
  const path = join(root, "execution", "storage-health.json");
  const tick = async () => {
    try {
      const last = readJsonFile<Report | undefined>(path, undefined);
      if (last && last.at <= Date.now() && Date.now() - last.at < 7*day) return;
      const report = await inspectStorage(root, contexts);
      for (const [kind, size] of Object.entries(report.cacheKiB)) {
        const before = last?.cacheKiB?.[kind];
        if (before !== undefined && size - before > 256*1024) report.warnings.push(kind + " 自上次检查增加超过 256 MiB");
      }
      writeJsonFileAtomic(path, report, 0o600);
      console.info("[storage] 目录检查完成，待复核 " + report.warnings.length + " 项，见 execution/storage-health.json");
    } catch { console.warn("[storage] 目录检查失败，下次重试"); }
  };
  const start = setTimeout(tick, 60_000);
  const timer = setInterval(tick, day);
  start.unref(); timer.unref();
  return () => { clearTimeout(start); clearInterval(timer); };
}
