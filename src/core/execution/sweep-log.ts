// Only coalesce diagnostics. Each sweep must still attempt recovery.
export class SweepLog {
  private readonly failures = new Map<string, { message: string; at: number; skipped: number }>();

  report(id: string, message: string, now: number): void {
    const last = this.failures.get(id);
    if (last?.message === message && now >= last.at && now - last.at < 300_000) {
      last.skipped++;
      return;
    }
    console.warn(message, last?.skipped ? `（此前省略 ${last.skipped} 次重复错误）` : "");
    this.failures.set(id, { message, at: now, skipped: 0 });
  }

  clear(id: string): void { this.failures.delete(id); }
}
