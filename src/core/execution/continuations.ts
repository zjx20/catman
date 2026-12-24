import { join } from "node:path";
import { codeBlock, inlineCode } from "../markdown.js";
import { canonicalOf } from "../commands.js";
import { writeJsonFileAtomic } from "../file-store.js";
import { readExecutionState, type ContextStore, type ExecutionContext } from "./contexts.js";
import type { RuntimeEvent, RuntimeManager } from "./runtime.js";

export const CONTINUATION_LIMIT = 10;
export const CONTINUATION_TIMEOUT_MS = 20 * 60_000;
export const CONTINUATION_MAX_TURNS = 12;
export const CONTINUATION_MAX_USD = 2;
/**
 * 用户回合可用的模型往返数。用户开口的那一轮不显式设上限，实际就是 SDK 的默认值；
 * 这里写出来是给续接算账用的：用户那份额度还没用完的部分，续接应当能接着用，
 * 而不是一律被压到 CONTINUATION_MAX_TURNS。
 */
export const CHAT_MAX_TURNS = 50;
interface Budget {
  attempts: number; notBefore: number; paused?: boolean; warned?: boolean; turns?: number;
  reason?: string;
  // 只有用户硬指令能写入绝对截止时间，新回合、重启、追加文字都不得顺延。
  until?: number;
}

export function parseAutoRun(arg: string): { ms: number; prompt: string } | undefined {
  const match = /^(\d+)\s*(分钟|分|m|小时|h|天|d)(?:\s+([\s\S]+))?$/i.exec(arg.trim());
  if (!match) return;
  const unit = match[2]!.toLowerCase();
  const ms = Number(match[1]) * (["分钟", "分", "m"].includes(unit) ? 1 : ["小时", "h"].includes(unit) ? 60 : 1440) * 60_000;
  if (ms > 0 && Number.isSafeInteger(ms) && Number.isFinite(new Date(Date.now() + ms).getTime())) {
    return { ms, prompt: match[3]?.trim() ?? "" };
  }
}

/** 只对登记任务和制备结果发起推理；定时运行只放开预算，不生成虚构事件。 */
export class BackgroundContinuations {
  private readonly path: string;
  private readonly budgets: Record<string, Budget>;
  private readonly active = new Set<string>();
  private stopped = false;
  private readonly timed = new Set<string>();
  private readonly monitors = new Map<string, () => void>();
  constructor(dataDir: string, private readonly contexts: ContextStore, private readonly runtimes: RuntimeManager, private readonly opts: {
    ready: (context: ExecutionContext, starting?: boolean) => boolean;
    run: (context: ExecutionContext, events: RuntimeEvent[], begin: () => boolean) => Promise<boolean>;
    limit?: () => number;
    canAutoRun?: (userKey: string) => boolean;
    now?: () => number;
  }) {
    this.path = join(dataDir, "execution", "continuations.json");
    this.budgets = readExecutionState(this.path, {});
    for (const [id, b] of Object.entries(this.budgets)) {
      if (!b || !Number.isSafeInteger(b.attempts) || b.attempts < 0 || !Number.isFinite(b.notBefore)
        || (b.until !== undefined && (!Number.isSafeInteger(b.until) || b.until <= 0 || b.paused))) {
        throw new Error("后台续接预算状态损坏");
      }
      if (b.until !== undefined) this.timed.add(id);
    }
  }
  private now(): number { return (this.opts.now ?? Date.now)(); }
  private save(): void { writeJsonFileAtomic(this.path, this.budgets, 0o600); }
  private limit(): number { return this.opts.limit?.() ?? CONTINUATION_LIMIT; }
  until(id: string): number | undefined { return this.budgets[id]?.until; }
  reset(id: string, source: "turn" | "feed" = "turn"): void {
    this.checkWindow(id);
    const current = this.budgets[id];
    if (source === "feed" && this.active.has(id) && current && !current.paused) {
      // 追问仍由本次续接处理。保留原对象和重试时间，tick 收尾时靠对象身份更新冷却。
      current.attempts = 0;
      current.turns = 0;
    } else {
      this.budgets[id] = { attempts: 0, notBefore: 0, turns: 0 };
      if (current?.until) this.budgets[id]!.until = current.until;
    }
    this.save();
  }
  autoRun(context: ExecutionContext, ms: number): number {
    const until = this.now() + ms;
    if (context.kind !== "chat" || !this.contexts.get(context.id, context.userKey)
      || !this.opts.canAutoRun?.(context.userKey) || !Number.isSafeInteger(ms) || ms <= 0 || !Number.isFinite(new Date(until).getTime())) {
      throw new Error("当前会话不能开启定时自动运行");
    }
    const previous = this.budgets[context.id];
    this.budgets[context.id] = { attempts: 0, notBefore: 0, until };
    try { this.save(); } catch (err) {
      if (previous) this.budgets[context.id] = previous;
      else delete this.budgets[context.id];
      throw err;
    }
    this.timed.add(context.id);
    this.monitors.get(context.id)?.();
    return until;
  }
  private pending(id: string): number { return this.runtimes.continuations().filter(e => e.contextId === id).length; }
  status(id: string): string {
    const b = this.budgets[id];
    const limit = this.limit();
    const remaining = Math.max(0, limit - (b?.attempts ?? 0));
    const pending = this.pending(id);
    const state = b?.paused ? "已暂停（" + (b.reason ?? "上次中断") + "）"
      : this.active.has(id) ? "执行中"
      : !b?.until && !remaining ? "已达次数上限"
      : b && b.notBefore > this.now() ? "等待重试"
      : pending ? "等待调度" : "等待任务结果";
    return "自动续接" + state + "，待处理 " + pending + " 条，" +
      (b?.until ? "定时运行中，不限次数" : "剩余 " + remaining + "/" + limit + " 次");
  }
  private stoppedNotice(c: ExecutionContext, reason: string): void {
    const b = this.budgets[c.id]!;
    if (b.warned) return;
    this.runtimes.continuationNotice(c, [
      "**自动续接已暂停** · 会话 " + inlineCode((c.logicalId ?? c.sdkSessionId).slice(0, 8)),
      reason + "。已启动 " + b.attempts + " 次，待处理 " + this.pending(c.id) + " 条。",
      "助手不会自动继续。独立后台任务仍按各自期限运行，结果会保留。回到原会话后发送",
      codeBlock(canonicalOf("continue")),
    ].join("\n\n"));
    b.warned = true;
    this.save();
  }
  // 即使没有新事件也要到期并通知。已在执行的自动回合由 monitor 同步中止。
  private checkWindow(id: string): void {
    const until = this.until(id);
    if (!until) return;
    const c = this.contexts.get(id);
    if (c && until > this.now() && this.opts.canAutoRun?.(c.userKey)) return;
    const reason = until <= this.now() ? "指定的自动运行时间已到" : "自动运行权限已变更";
    this.pause(id, reason);
    this.monitors.get(id)?.();
    if (c) this.stoppedNotice(c, reason);
  }
  /** 正常轮只用单轮超时。进入定时模式后改用同一个截止时间，重设时立即调整定时器。 */
  monitor(id: string, automatic: boolean, abort: (expired: boolean) => void): () => void {
    let timer: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(timer);
      if (this.budgets[id]?.paused) { abort(true); return; }
      const until = this.until(id);
      if (until === undefined) {
        if (!automatic) return;
        timer = setTimeout(() => abort(false), CONTINUATION_TIMEOUT_MS);
      } else {
        const left = until - this.now();
        if (left <= 0) { this.checkWindow(id); return; }
        timer = setTimeout(arm, Math.min(left, 2_147_483_647));
      }
      timer.unref();
    };
    this.monitors.set(id, arm);
    arm();
    return () => { clearTimeout(timer); if (this.monitors.get(id) === arm) this.monitors.delete(id); };
  }
  timeout(c: ExecutionContext): void {
    const b = this.budgets[c.id];
    if (!b || b.paused || b.until) return;
    if (b.attempts >= this.limit()) {
      this.stoppedNotice(c, "单轮超时，已达到 " + this.limit() + " 次上限");
      return;
    }
    this.runtimes.continuationNotice(c, "会话 " + inlineCode((c.logicalId ?? c.sdkSessionId).slice(0, 8)) +
      " 的自动续接超过 " + CONTINUATION_TIMEOUT_MS / 60_000 + " 分钟，本轮已停止。结果保留，60 秒后可自动重试，剩余 " +
      (this.limit() - b.attempts) + " 次。");
  }
  /** 记下这一回合用掉的模型往返（用户回合和续接都要记）。 */
  addTurns(contextId: string, turns: number): void {
    if (!Number.isFinite(turns) || turns <= 0) return;
    const b = this.budgets[contextId] ??= { attempts: 0, notBefore: 0 };
    b.turns = (b.turns ?? 0) + Math.floor(turns);
    this.save();
  }
  /** 本次用户输入以来已经用掉的模型往返（含它之后的续接）。 */
  turnsUsed(contextId: string): number { return this.budgets[contextId]?.turns ?? 0; }
  pause(contextId: string, reason = "用户取消"): void {
    const b = this.budgets[contextId] ??= { attempts: 0, notBefore: 0 };
    this.timed.delete(contextId);
    delete b.until;
    b.paused = true;
    b.reason = reason;
    this.save();
  }
  close(): void { this.stopped = true; }
  retains(contextId: string): boolean {
    const b = this.budgets[contextId];
    return !this.stopped && this.contexts.get(contextId)?.kind === "chat" && !b?.paused && (b?.until ? b.until > this.now() : (b?.attempts ?? 0) < this.limit())
      && this.runtimes.continuations().some(e => e.contextId === contextId);
  }
  async tick(): Promise<void> {
    if (this.stopped) return;
    for (const id of this.timed) this.checkWindow(id);
    const grouped = new Map<string, RuntimeEvent[]>();
    for (const e of this.runtimes.continuations()) {
      const batch = grouped.get(e.contextId) ?? [];
      if (batch.length < 10) batch.push(e);
      grouped.set(e.contextId, batch);
    }
    await Promise.all([...grouped].map(async ([id, events]) => {
      if (this.active.has(id) || this.stopped) return;
      const context = this.contexts.get(id, events[0]!.userKey);
      // 定时任务的通知和调度归 cron，不借聊天续接再跑一遍。
      if (!context || context.kind !== "chat" || !context.sdkStarted) return;
      const budget = this.budgets[id] ??= { attempts: 0, notBefore: 0 };
      if (budget.paused) {
        this.stoppedNotice(context, budget.reason ?? "此前的自动续接已中断");
        return;
      }
      if (!budget.until && budget.attempts >= this.limit()) {
        this.stoppedNotice(context, "后台自动续接已达到 " + this.limit() + " 次上限");
        return;
      }
      if (this.now() < budget.notBefore || !this.opts.ready(context)) return;
      this.active.add(id);
      let began = false;
      try {
        const ok = await this.opts.run(context, events, () => {
          // 等待并发名额期间可能有新输入、取消、到期或权限变化。
          this.checkWindow(id);
          if (began || this.stopped || this.budgets[id] !== budget || budget.paused || !this.opts.ready(context, true)) return false;
          if (!this.runtimes.selected(id, events.map(e => e.id)).length) return false;
          began = true; budget.attempts += 1;
          // 崩溃留出重试间隔；定时模式不锁到整个授权期结束。
          budget.notBefore = this.now() + (budget.until ? 0 : CONTINUATION_TIMEOUT_MS) + 60_000;
          this.save();
          console.info(`[continuation] ${id} attempt=${budget.attempts} events=${events.map(e => e.id).join(",")}`);
          return true;
        });
        if (began && this.budgets[id] === budget) {
          budget.notBefore = ok ? 0 : this.now() + 60_000; this.save();
        }
      } catch (error) { console.error(`[continuation] ${id}:`, String(error)); }
      finally { this.active.delete(id); }
    }));
  }
}
