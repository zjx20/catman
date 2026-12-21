import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readExecutionState } from "./contexts.js";
import { writeJsonFileAtomic } from "../file-store.js";

export interface RuntimeEvent {
  id: string; userKey: string; contextId: string; text: string; delivered: boolean;
  priority?: boolean; consumed?: boolean; dedupe?: boolean; at: number; wake?: "task" | "prepare";
}

// 每条待处理通知独立写入。已完成的去重凭据只按 ID 查，启动时不枚举。
export class RuntimeEvents {
  private readonly directory: string;
  private readonly files = new Map<RuntimeEvent, string>();
  private sequence = 0;
  constructor(private readonly root: string) {
    this.directory = join(root, "execution", "pending-v2");
    if (!existsSync(this.directory)) return;
    for (const name of readdirSync(this.directory).sort()) {
      if (!/^\d{16}\.json$/.test(name)) continue;
      this.sequence = Number(name.slice(0, 16));
      const file = join(this.directory, name);
      const e = readExecutionState<RuntimeEvent | undefined>(file, undefined);
      if (!e?.id || !e.contextId || !e.userKey || typeof e.text !== "string") throw new Error("通知队列损坏");
      // 在写完回执、删除正文之间崩溃，重启后补上后一步。
      if (e.dedupe && this.receipt(e.contextId, e.id) === "done") rmSync(file);
      else this.files.set(e, file);
    }
  }
  private path(contextId: string, id: string): string {
    const key = createHash("sha256").update(JSON.stringify([contextId, id])).digest("hex");
    return join(this.root, "execution", "receipts-v2", key.slice(0, 2), key);
  }
  receipt(contextId: string, id: string): "cron" | "done" | undefined {
    return readExecutionState(this.path(contextId, id), undefined);
  }
  mark(contextId: string, id: string, state: "cron" | "done"): void {
    writeJsonFileAtomic(this.path(contextId, id), state, 0o600);
  }
  list(): RuntimeEvent[] { return [...this.files.keys()]; }
  enqueue(e: RuntimeEvent): void {
    const file = join(this.directory, String(++this.sequence).padStart(16, "0") + ".json");
    writeJsonFileAtomic(file, e, 0o600);
    this.files.set(e, file);
  }
  update(e: RuntimeEvent, change: Partial<Pick<RuntimeEvent, "consumed" | "delivered" | "wake">>): void {
    const file = this.files.get(e);
    if (!file) return;
    const next = { ...e, ...change };
    if (next.consumed && next.delivered) {
      if (next.dedupe) this.mark(e.contextId, e.id, "done");
      rmSync(file, { force: true });
      this.files.delete(e);
    } else {
      writeJsonFileAtomic(file, next, 0o600);
      // 投递可能正在等待渠道响应，保留对象身份以便两次确认汇合。
      Object.assign(e, change);
    }
  }
}
