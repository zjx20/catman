import { randomBytes, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { HarnessId } from "../../config.js";

export const uid = () => randomBytes(10).toString("hex");
export const internal = (key: string) => key.startsWith("delegate:collab:");
export class CollabError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export function check(ok: unknown, status = 422, code = "INVALID", detail = "参数无效"): asserts ok {
  if (!ok) throw new CollabError(status, code, detail);
}
export interface Member {
  memberId: string; harness: HarnessId; model: string; effort?: import("../settings.js").EffortLevel;
  reportedModel?: string; key: string; context?: string; closed?: boolean; lost?: boolean;
}
export interface Group {
  id: string; owner: string; main: string; session: string; engine: HarnessId;
  purpose: string; members: Member[]; created: number; updated: number;
  state: "pending" | "active" | "paused" | "closed" | "denied" | "expired";
  muted?: boolean; decision?: string; warning?: string; rounds: number; nextTry?: number; failures?: number;
}
export type Item = { memberId: string; text: string };
type Status = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "timed_out";
export interface Job {
  id: string; gid: string; batch: string; member: string; prompt: string;
  status: Status; deadline: number | null; attempt: string | null; wake: "each" | "all" | "manual";
  output: string; partial: number; event: number | null; started: number | null; ended: number | null;
}

// One controller, synchronous transactions with no awaits. Only hot metadata is
// read on a tick. Unlimited rounds must not accumulate prompt bodies in memory.
export class Store {
  readonly db: DatabaseSync;
  constructor(root: string) {
    const dir = join(root, "execution", "collaboration");
    mkdirSync(dir, {recursive:true, mode:0o700});
    const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");
    this.db = new sqlite.DatabaseSync(join(dir, "inbox.sqlite"));
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS teams(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, gid TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        batch TEXT NOT NULL, member TEXT NOT NULL, prompt TEXT NOT NULL,
        wake TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
        deadline INTEGER, attempt TEXT, started INTEGER, ended INTEGER,
        output TEXT NOT NULL DEFAULT '', partial INTEGER DEFAULT 0,
        event INTEGER UNIQUE, unread INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS ready ON jobs(status,deadline);
      CREATE INDEX IF NOT EXISTS inbox ON jobs(gid,unread,event);
      CREATE INDEX IF NOT EXISTS batches ON jobs(batch);
      CREATE INDEX IF NOT EXISTS pending ON jobs(gid,status);
      CREATE TABLE IF NOT EXISTS receipts(
        gid TEXT REFERENCES teams(id) ON DELETE CASCADE, k TEXT, hash TEXT, batch TEXT, PRIMARY KEY(gid,k));
    `);
    this.atomic(() => {
      for (const job of this.rows<Job>("SELECT * FROM jobs WHERE status='running'"))
        this.finish(job, "interrupted", "控制面重启，未确认执行结果，不自动重跑。");
    });
  }
  rows<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as T[]; }
  atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  groups(): Group[] {
    return this.rows<{data:string}>("SELECT data FROM teams ORDER BY rowid").map(r => JSON.parse(r.data));
  }
  get(id: string): Group | undefined {
    const r = this.db.prepare("SELECT data FROM teams WHERE id=?").get(id);
    return r && JSON.parse(String(r.data));
  }
  put(g: Group) {
    g.updated = Date.now();
    this.db.prepare("INSERT INTO teams VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(g.id, JSON.stringify(g));
  }
  submit(g: Group, key: string, items: Item[], wake: string, deadline: number | null) {
    const hash = createHash("sha256").update(JSON.stringify({items,wake,deadline})).digest("hex");
    return this.atomic(() => {
      const prior = this.db.prepare("SELECT * FROM receipts WHERE gid=? AND k=?").get(g.id,key);
      const batch = prior ? String(prior.batch) : uid();
      if (prior) check(prior.hash === hash,409,"KEY_CONFLICT","幂等键已用于不同内容");
      else {
        check(!deadline || deadline > Date.now(),422,"DEADLINE","截止时间已过");
        this.db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(g.id,key,hash,batch);
        const add = this.db.prepare("INSERT INTO jobs(id,gid,batch,member,prompt,wake,deadline) VALUES(?,?,?,?,?,?,?)");
        for (const i of items) add.run(uid(), g.id, batch, i.memberId, i.text, wake, deadline);
        this.put(g);
      }
      return { batchId:batch, messages:this.rows("SELECT id AS messageId,member AS memberId,status AS state FROM jobs WHERE batch=? ORDER BY rowid",batch) };
    });
  }
  job(g: Group, id: string) { return this.rows<Job>("SELECT * FROM jobs WHERE gid=? AND id=?",g.id,id)[0]; }
  claim(job: Job) {
    const attempt = uid();
    if (!this.db.prepare("UPDATE jobs SET attempt=?,started=?,status='running' WHERE id=? AND status='queued'").run(attempt,Date.now(),job.id).changes) return false;
    job.attempt = attempt; job.status = "running";
    return true;
  }
  // Call inside atomic. The terminal write and batch wake become visible together.
  finish(j: Job, status: Exclude<Status,"queued"|"running">, output: string, partial = false) {
    const bytes = Buffer.from(output);
    const clipped = bytes.length > 65536;
    if (clipped) {
      let end = 65536;
      while ((bytes[end]! & 192) === 128) end--;
      output = bytes.toString("utf8",0,end);
    }
    const n = this.db.prepare(`UPDATE jobs SET status=?,output=?,partial=?,ended=?,
      event=(SELECT coalesce(max(event),0)+1 FROM jobs)
      WHERE id=? AND status IN ('queued','running') AND attempt IS ?`)
      .run(status,output,Number(partial || clipped),Date.now(),j.id,j.attempt).changes;
    if (!n) return false;
    if (j.wake === "each") this.db.prepare("UPDATE jobs SET unread=1 WHERE id=?").run(j.id);
    if (j.wake === "all" && !this.db.prepare("SELECT 1 FROM jobs WHERE batch=? AND event IS NULL").get(j.batch))
      this.db.prepare("UPDATE jobs SET unread=1 WHERE batch=?").run(j.batch);
    return true;
  }
  unread(g: Group) {
    return this.rows<Job>("SELECT * FROM jobs WHERE gid=? AND unread=1 ORDER BY event LIMIT 8",g.id);
  }
  ack(g: Group, jobs: Job[]) {
    const stmt = this.db.prepare("UPDATE jobs SET unread=0 WHERE gid=? AND id=? AND event=?");
    for (const j of jobs) stmt.run(g.id,j.id,j.event);
  }
}
