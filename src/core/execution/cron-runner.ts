import { join } from "node:path";
import { ContextStore, readTenantFile } from "./contexts.js";
import { RuntimeManager } from "./runtime.js";
import type { CronStore } from "../cron/store.js";
import type { LaunchSpec, PollResult, ScriptRunner } from "../cron/runner.js";
import { resultName, type TaskRecord } from "./task-supervisor.js";
import { readJsonFile, writeJsonFileAtomic } from "../file-store.js";

interface Handle { version?: 2; run: string; contextId: string; taskId: string; userKey: string }
/** Both script and agent cron use the owner's persistent cron context and home. */
export class ContextScriptRunner implements ScriptRunner {
  private handles: Handle[];
  private readonly path: string;
  constructor(private readonly contexts: ContextStore, private readonly runtimes: RuntimeManager, private readonly jobs: CronStore) {
    this.path = join(contexts.root, "execution", "cron-handles.json");
    this.handles = readJsonFile<Handle[]>(this.path, []);
    // Also claim in-flight handles from a release that predated explicit ownership.
    for (const handle of this.handles) {
      const runtime = runtimes.all(handle.userKey).find(r => r.contextId === handle.contextId);
      if (runtime) runtimes.ownCronTask(runtime, handle.taskId);
    }
  }
  async launch(spec: LaunchSpec): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const job = this.jobs.get(spec.jobId); if (!job) throw new Error("cron 任务不存在");
      const context = this.contexts.cron(job.userKey, job.id);
      const runtime = await this.runtimes.ensure(context);
      const task = await this.runtimes.startCronTask(runtime, {
        name: job.name, cmd: [...spec.cmd], env: spec.env, cwd: this.contexts.paths(context).work, timeoutMs: job.timeoutMs,
      });
      this.handles.push({ version: runtime.taskProtocol, run: spec.container, contextId: context.id, taskId: task.id, userKey: job.userKey }); this.save();
      return { ok: true };
    } catch (error) { return { ok: false, error: String(error) }; }
  }
  async poll(run: string): Promise<PollResult> {
    const handle = this.handles.find(h => h.run === run); if (!handle) return { state: "gone" };
    const runtime = this.runtimes.all(handle.userKey).find(r => r.contextId === handle.contextId);
    // 终态先于通知落盘。即使 worker 已确认、回收或替换，也能按 ID 取回结果。
    const c = this.contexts.get(handle.contextId, handle.userKey);
    if (!c) return { state: "gone" };
    const dir = this.contexts.paths(c).tasks;
    const data = readTenantFile(dir, resultName(handle.taskId));
    let task: TaskRecord | undefined = data ? JSON.parse(data) : undefined;
    if (!task && runtime) {
      if (runtime.taskProtocol === 2) task = JSON.parse(await this.runtimes.rpc(runtime, `/tasks/${handle.taskId}`));
      else task = (JSON.parse(await this.runtimes.rpc(runtime, "/tasks")) as TaskRecord[]).find(t => t.id === handle.taskId);
    }
    // 仅升级前还未收走的 cron 句柄可能需要这份旧文件。新任务不扫描旧历史。
    if (!task && !handle.version) {
      const old: TaskRecord[] = JSON.parse(readTenantFile(dir, "tasks.json") ?? "[]");
      task = old.find(t => t.id === handle.taskId);
    }
    if (!task || task.id !== handle.taskId) return { state: "gone" };
    if (task.endedAt === undefined) return runtime ? { state: "running" } : { state: "gone" };
    return { state: "exited", exitCode: task.status === "completed" ? 0 : task.exitCode || 1 };
  }
  async logs(run: string): Promise<string> {
    const handle = this.handles.find(h => h.run === run); if (!handle) return "";
    const c = this.contexts.get(handle.contextId, handle.userKey); if (!c) return "";
    return readTenantFile(this.contexts.paths(c).tasks, `${handle.taskId}.log`) ?? "";
  }
  async stop(run: string): Promise<void> {
    const h = this.handles.find(h => h.run === run); if (!h) return;
    const runtime = this.runtimes.all(h.userKey).find(r => r.contextId === h.contextId);
    if (runtime) await this.runtimes.rpc(runtime, `/tasks/${h.taskId}`, "DELETE");
  }
  async remove(run: string): Promise<void> { this.handles = this.handles.filter(h => h.run !== run); this.save(); }
  private save(): void { writeJsonFileAtomic(this.path, this.handles); }
}
