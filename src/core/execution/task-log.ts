import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

const LIMIT = 256 * 1024;
const BATCH = 32 * 1024;

// 运行中最多两个分段，小块输出合并追加。结束时只做一次裁剪，保持原日志路径和尾部大小。
export class TaskLog {
  private readonly buffer = Buffer.allocUnsafe(BATCH);
  private used = 0;
  private size = 0;
  private timer?: NodeJS.Timeout;
  constructor(private readonly path: string) {}

  append(chunk: Buffer): void {
    for (let offset = 0; offset < chunk.length;) {
      const n = chunk.copy(this.buffer, this.used, offset, offset + BATCH - this.used);
      this.used += n;
      offset += n;
      if (this.used === BATCH) this.flush();
    }
    if (this.used && !this.timer) this.timer = setTimeout(() => this.flush(), 1000).unref();
  }
  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.used) return;
    if (this.size + this.used > LIMIT) {
      renameSync(this.path, this.path + ".1");
      this.size = 0;
    }
    appendFileSync(this.path, this.buffer.subarray(0, this.used), { mode: 0o600 });
    this.size += this.used;
    this.used = 0;
  }
  finish(): string {
    this.flush();
    return finishLog(this.path);
  }
}

// 进程被强制回收时可能留下上一段，恢复时同样收尾。处理前限制单次读取量。
export function finishLog(path: string): string {
  const read = (file: string) => {
    if (!existsSync(file) || statSync(file).size > LIMIT) return Buffer.alloc(0);
    return readFileSync(file);
  };
  let tail = read(path);
  if (existsSync(path + ".1")) {
    tail = Buffer.concat([read(path + ".1"), tail]).subarray(-LIMIT);
    writeFileSync(path + ".tmp", tail, { mode: 0o600 });
    renameSync(path + ".tmp", path);
    rmSync(path + ".1", { force: true });
  }
  return tail.subarray(-4800).toString("utf8").slice(-1200);
}
