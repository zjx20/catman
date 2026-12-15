import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { readExecutionState } from "../execution/contexts.js";
import { writeJsonFileAtomic } from "../file-store.js";
import { codeBlock, inlineCode } from "../markdown.js";
import { BUILTIN_SKILLS, skillEntry } from "../skills.js";
import { delegated, granted, validGrant, networkGrants, networkWarning, personalSkillText, type Delegation } from "./delegation.js";

export interface Identity { iss: string; sub: string; email: string }
interface Connection extends Delegation {
  id: string; key: string; urlId: string; name: string; paused: boolean; revoked?: boolean;
  identity?: Identity; pending?: { id: string; who: Identity; expires: number };
  offeredSkills?: string[];
  review: boolean; daily: number; failures: number; last?: number;
}
export interface Submission { title: string; instruction: string; idempotency_key: string; requires?: string[] }
type Status = "queued" | "running" | "completed" | "cancelled" | "interrupted" | "failed" | "waiting_user";
export interface Task {
  id: string; connection: string; title: string; hash: string; nonce: string; at: number;
  status: Status; waiting?: "permission" | "delivery"; grants: string[]; missing: string[];
  resumed?: boolean; spent?: number; started?: number; ended?: number; context?: string; progress?: string; error?: string;
}
interface State { connections: Connection[]; tasks: Task[] }
export interface Options {
  root: string; origin: string; now?: () => number;
  allowed: (parent: string) => boolean;
  notify: (parent: string, text: string) => Promise<void>;
  cleanup: (key: string, context: string) => void;
  transcript?: (key: string, context: string) => string;
  publicSkills?: () => { name: string; description?: string }[];
  disabledSkills?: () => readonly string[];
  sharedGrants?: () => string[];
  purge?: (key: string) => void;
}
const id = (bytes = 16) => randomBytes(bytes).toString("hex");
const day = 86_400_000;
const active = (t: Task) => ["queued", "running", "waiting_user"].includes(t.status);
const warning = (grants: string[]) => grants.some(g => networkGrants.includes(g)) ? "\n\n" + networkWarning : "";
const same = (a: Identity, b: Identity) => a.iss === b.iss && a.sub === b.sub;
export class Denied extends Error {
  constructor(message: string, readonly retry?: number) { super(message); }
}
function check(ok: unknown, msg = "连接或任务不可用"): asserts ok { if (!ok) throw new Denied(msg); }

export class Delegates {
  private state: State;
  private dir: string;
  private hits = new Map<string, number[]>();
  private now: () => number;
  private live?: { task: Task; abort: AbortController };
  private broken = false;
  constructor(private opts: Options) {
    this.now = opts.now ?? Date.now;
    this.dir = join(opts.root, "execution", "delegates");
    this.state = readExecutionState<State>(join(this.dir, "state.json"), { connections: [], tasks: [] });
    for (const c of this.state.connections) {
      check(!delegated(c.parent) && c.key === "delegate:" + c.id + ":worker" && c.grants.every(validGrant));
    }
    for (const t of this.state.tasks) {
      check(/^[a-f0-9]{32}$/.test(t.id) && t.grants.every(validGrant));
      if (t.status === "running") this.finish(t, "interrupted");
    }
    this.prune();
  }
  private save() {
    try { writeJsonFileAtomic(join(this.dir, "state.json"), this.state, 0o600); }
    catch (e) { this.broken = true; this.live?.abort.abort(); throw e; }
  }
  private body(t: Task, field: "input" | "result", value?: string): string {
    const path = join(this.dir, t.id + "." + field);
    if (value !== undefined) { writeJsonFileAtomic(path, value, 0o600); return value; }
    return readExecutionState<string>(path, "");
  }
  prune() {
    const expired = new Set<Task>();
    for (const t of this.state.tasks) {
      if (this.live?.task === t) continue;
      if (active(t) && this.now() - t.at >= day) this.finish(t, "cancelled");
      if (this.now() - (t.ended ?? t.at) < 7 * day) continue;
      const c = this.state.connections.find(x => x.id === t.connection);
      if (t.context && c) this.opts.cleanup(c.key, t.context);
      for (const f of ["input", "result"]) rmSync(join(this.dir, t.id + "." + f), { force: true });
      expired.add(t);
    }
    this.state.tasks = this.state.tasks.filter(t => !expired.has(t));
    const retained = new Set(this.state.tasks.map(t => t.connection));
    this.state.connections = this.state.connections.filter(c => c.name || !c.revoked || retained.has(c.id));
    this.save();
  }
  private note(c: Connection, message: string) {
    void this.opts.notify(c.parent, "**MCP · " + inlineCode(c.name) + "**\n\n" + message)
      .catch(() => console.warn("[mcp] 通知未送达", c.id));
  }
  private enabled(c: Connection) {
    return !this.broken && !c.paused && !c.revoked && this.opts.allowed(c.parent);
  }
  private rate(key: string, n: number) {
    const hits = (this.hits.get(key) ?? []).filter(x => this.now() - x < 60_000);
    if (hits.length >= n) throw new Denied("请求过于频繁", Math.ceil((hits[0]! + 60_000 - this.now()) / 1000));
    hits.push(this.now()); this.hits.set(key, hits);
  }
  authenticate(urlId: string, who: Identity) {
    const c = this.state.connections.find(x => x.urlId === urlId && !x.revoked);
    check(c && this.enabled(c) && who.sub && who.iss && who.email);
    this.rate("http:" + c.id, 90);
    if (!c.identity) {
      if (!c.pending || c.pending.expires <= this.now()) {
        c.pending = { id: id(8), who, expires: this.now() + 600_000 };
        this.save();
        this.note(c, "首次登录 " + inlineCode(who.email) + "。确认是本人后，10 分钟内发送\n\n" +
          codeBlock("/委派 配对 " + c.pending.id) + "\n\n如非本人请忽略或发送\n\n" + codeBlock("/委派 拒绝 " + c.pending.id));
      }
      throw new Denied("等待本人在 Catman 确认配对，再重新连接");
    }
    check(same(c.identity, who));
    return c.id;
  }
  confirm(cid: string, urlId: string, who: Identity) {
    const c = this.connection(cid);
    check(c.urlId === urlId && c.identity && same(c.identity, who));
  }
  private connection(cid: string) {
    const c = this.state.connections.find(x => x.id === cid);
    check(c && c.identity && this.enabled(c)); return c;
  }
  private availableSkill(c: Connection, dir: string) {
    const text = personalSkillText(this.opts.root, c, dir);
    const name = text && skillEntry(dir, text)?.canonicalName;
    return !!name && !(BUILTIN_SKILLS as readonly string[]).includes(name) && !this.opts.disabledSkills?.().includes(name);
  }
  capabilities(cid: string) {
    const c = this.connection(cid);
    this.rate("discover:" + cid, 6);
    const offered = (c.offeredSkills ?? []).filter(dir => this.availableSkill(c, dir)).map(dir => "skill:" + dir);
    const requests = [...networkGrants, ...(this.opts.sharedGrants?.() ?? []), ...offered];
    return {
      public_skills: this.opts.publicSkills?.() ?? [],
      granted: [...c.grants],
      requestable: [...new Set(requests.filter(g => !granted(c, g)))].sort(),
      network: { internet: granted(c, "network:internet"), mynet: granted(c, "network:mynet"),
        mode: "http_proxy", direct: false },
      review_required: c.review,
      guidance: "公共技能无需申请 skill: 权限。技能可见不代表依赖已满足。访问公网网站需 network:internet，访问 mynet 容器（如音箱）需 network:mynet。仅将需要的 requestable 项填入 requires，等待本人批准。未展示的私人资源请先询问本人。",
    };
  }
  submit(cid: string, input: Submission) {
    const c = this.connection(cid);
    const { title, instruction, idempotency_key: nonce, requires = [] } = input;
    check(typeof nonce === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(nonce) &&
      typeof title === "string" && title.trim() && title.length <= 100 && typeof instruction === "string" &&
      instruction.trim() && Buffer.byteLength(instruction) <= 65536 &&
      Array.isArray(requires) && requires.length <= 12 && requires.every(validGrant), "提交参数无效");
    const hash = createHash("sha256").update(JSON.stringify([title, instruction, requires])).digest("hex");
    const own = this.state.tasks.filter(t => t.connection === cid);
    const dup = own.find(t => t.nonce === nonce);
    if (dup) {
      check(dup.hash === hash, "幂等键已用于不同的请求");
      return this.receipt(dup);
    }
    this.rate("submit:" + cid, 3);
    const family = new Set(this.state.connections.filter(x => x.parent === c.parent).map(x => x.id));
    const recent = this.state.tasks.filter(t => family.has(t.connection) && this.now() - t.at < day);
    check(recent.length < 50 && recent.filter(t => t.connection === cid).length < c.daily, "已达过去 24 小时配额");
    check(recent.filter(t => active(t) && t.status !== "running").length < 3 &&
      this.state.tasks.filter(active).length < 50, "队列已满，请稍后再试");
    const missing = [...new Set(requires.filter(g => !granted(c, g)))];
    const task: Task = { id: id(), connection: cid, title, nonce, hash, at: this.now(),
      status: missing.length ? "waiting_user" : "queued", grants: [...c.grants], missing,
      ...(missing.length ? { waiting: "permission" as const } : {}) };
    this.body(task, "input", instruction);
    c.last = this.now(); this.state.tasks.push(task); this.save();
    if (missing.length) this.note(c, "任务 " + inlineCode(title) + " 申请 " + inlineCode(missing.join(" ")) +
      "。授权前请查看原文\n\n" + codeBlock("/委派 查看 " + task.id) + warning(missing));
    return this.receipt(task);
  }
  private receipt(t: Task) {
    return { task_id: t.id, status: t.status, waiting_for: t.waiting,
      poll_after_seconds: active(t) ? (t.waiting ? 60 : 15) : undefined };
  }
  get(cid: string, taskId: string) {
    this.connection(cid); this.rate("poll:" + cid, 30);
    const t = this.state.tasks.find(t => t.id === taskId && t.connection === cid);
    check(t);
    return { ...this.receipt(t), elapsed_seconds: Math.floor(((t.ended ?? this.now()) - t.at) / 1000),
      progress: t.status === "running" ? t.progress : undefined, error: t.error,
      result: t.status === "completed" ? this.body(t, "result") : undefined };
  }
  private finish(t: Task, status: Status) {
    t.status = status; delete t.waiting; t.ended = this.now();
  }
  private cancel(t: Task) {
    if (active(t)) this.finish(t, "cancelled");
    if (this.live?.task === t) this.live.abort.abort();
  }
  interrupt() {
    if (this.live) { this.finish(this.live.task, "interrupted"); this.live.abort.abort(); this.save(); }
  }
  // 只有调度器持有的当前上下文能取得授权。重启、暂停、撤销、超时立即失效。
  scope(key: string, contextId: string): Delegation | undefined {
    const live = this.live;
    if (!live || live.task.status !== "running" || live.abort.signal.aborted || live.task.context !== contextId) return;
    const t = live.task;
    const c = this.state.connections.find(x => x.id === t.connection && x.key === key);
    if (c && this.enabled(c)) return { parent: c.parent, grants: [...t.grants], signal: live.abort.signal };
  }
  get queued() { return this.state.tasks.some(t => t.status === "queued"); }
  get busy() { return !!this.live; }
  async runNext(run: (key: string, parent: string, input: string, task: Task, abort: AbortController,
    bind: (context: string) => void) => Promise<string>, timeoutMs = 900_000) {
    if (this.live || this.broken) return;
    const t = this.state.tasks.find(x => x.status === "queued");
    if (!t) return;
    const c = this.state.connections.find(x => x.id === t.connection);
    if (!c || !this.enabled(c) || !c.identity || this.now() - t.at >= day) { this.cancel(t); this.save(); return; }
    // 只在本人授权后检查具体目录，避免外部通过猜测名称枚举未展示的个人技能。
    const absent = t.grants.find(g => g.startsWith("skill:") && !this.availableSkill(c, g.slice(6)));
    if (absent) {
      this.finish(t, "failed"); t.error = "skill_unavailable"; this.save();
      this.note(c, "个人技能 " + inlineCode(absent) + " 不存在、不可用或已禁用。请让调用方用 " +
        inlineCode("list_capabilities") + " 核对。公共技能不需要申请个人技能权限。");
      return;
    }
    const abort = new AbortController();
    this.live = { task: t, abort };
    t.started = this.now(); t.status = "running"; this.save();
    const timer = setTimeout(() => abort.abort(), Math.max(1, timeoutMs - (t.spent ?? 0)));
    try {
      const result = await run(c.key, c.parent, this.body(t, "input"), t, abort, context => { t.context = context; this.save(); });
      if (abort.signal.aborted || !this.enabled(c) || !result || Buffer.byteLength(result) > 256 * 1024) throw new Error();
      // 申请只能让控制面等待本人操作。模型回复不能自行授予任何权限。
      const request = /^CATMAN_REQUEST ([^\r\n]+)$/.exec(result.trim());
      if (request) {
        const wanted = [...new Set(request[1]!.trim().split(/\s+/))].filter(g => !granted({ parent: c.parent, grants: t.grants }, g));
        const spent = this.now() - t.started;
        if (t.resumed || t.missing.length || !t.context || !wanted.length || wanted.length > 12 || !wanted.every(validGrant) || spent >= timeoutMs) throw new Error();
        t.spent = spent; t.resumed = true; t.missing = wanted;
        t.status = "waiting_user"; t.waiting = "permission";
        this.note(c, "执行中需要 " + inlineCode(wanted.join(" ")) + "。核对后可继续原会话。\n\n" + codeBlock("/委派 查看 " + t.id) + warning(wanted));
        return;
      }
      this.body(t, "result", result);
      c.failures = 0;
      if (c.review) {
        this.finish(t, "waiting_user"); t.waiting = "delivery";
        this.note(c, "结果等待交付审核\n\n" + codeBlock("/委派 查看 " + t.id));
      } else this.finish(t, "completed");
    } catch {
      if (t.status === "running") {
        this.finish(t, "failed"); t.error = abort.signal.aborted ? "timeout" : "execution_failed";
        if (++c.failures >= 3) { c.paused = true; this.stopAll(c); }
        this.note(c, "任务失败 " + inlineCode(t.id) + (c.paused ? "，连续失败三次，连接已暂停。" : "。"));
      }
    } finally { clearTimeout(timer); this.live = undefined; this.save(); }
  }
  private stopAll(c: Connection) {
    for (const t of this.state.tasks) if (t.connection === c.id && active(t)) this.cancel(t);
  }
  command(parent: string, arg: string) {
    try { return this.manage(parent, arg); }
    catch (error) { return error instanceof Denied ? error.message : "委派状态异常，请检查控制面。"; }
  }
  private manage(parent: string, arg: string): string {
    check(!delegated(parent) && !this.broken);
    const [verb, key, ...args] = arg.trim().split(/\s+/);
    const all = this.state.connections.filter(c => c.parent === parent && !c.revoked);
    const url = (c: Connection) => codeBlock(this.opts.origin + "/c/" + c.urlId + "/mcp");
    if (!verb || verb === "列表") return (all.map(c => {
      const count = this.state.tasks.filter(t => t.connection === c.id && this.now() - t.at < day).length;
      return "- " + inlineCode(c.id) + " " + inlineCode(c.name) + " · " +
        (c.paused ? "暂停" : c.identity ? "已配对" : "待配对") + " · " + count + "/" + c.daily +
        (c.last ? " · " + new Date(c.last).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "") +
        (c.review ? " · 审核交付" : "") + " · " + inlineCode(c.grants.join(" ") || "无继承权限") +
        (c.offeredSkills?.length ? " · 展示技能 " + inlineCode(c.offeredSkills.join(" ")) : "") +
        (c.pending && c.pending.expires > this.now() ? " 待配对 " + inlineCode(c.pending.who.email) + "\n\n" + codeBlock("/委派 配对 " + c.pending.id) : "");
    }).join("\n") || "尚无子用户。") + "\n\n发送 " + inlineCode("/委派 帮助") + " 查看用法。";
    if (verb === "创建") {
      check(key && key.length <= 40 && all.length < 20 && !all.some(c => c.name === key), "请使用唯一的短名称，最多 20 个连接");
      check(args.length <= 32 && args.every(validGrant), "权限格式无效");
      const cid = id(8);
      const c: Connection = { parent, id: cid, key: "delegate:" + cid + ":worker", name: key,
        urlId: id(24), grants: [...new Set(args)], review: args.length > 0, paused: false, daily: 20, failures: 0 };
      this.state.connections.push(c); this.save();
      return "已创建 " + inlineCode(key) + " · " + inlineCode(cid) + (c.review ? "，结果须本人审核" : "") +
        "。复制到 MCP 客户端，首次登录后在这里确认配对。\n\n" + url(c) + warning(args);
    }
    const pending = all.find(c => c.pending?.id === key && c.pending);
    if (pending?.pending && (verb === "配对" || verb === "拒绝")) {
      check(!pending.paused && pending.pending.expires > this.now(), "配对请求已失效");
      if (verb === "配对") pending.identity = pending.pending.who;
      delete pending.pending; this.save(); return verb === "配对" ? "已配对，请重新连接。" : "已拒绝。";
    }
    if (verb === "任务") {
      const rows = this.state.tasks.filter(t => all.some(c => c.id === t.connection && (!key || c.id === key)));
      return rows.slice(-20).reverse().map(t => "- " + inlineCode(t.id) + " " + inlineCode(t.title) + " · " +
        (t.waiting ?? t.status)).join("\n") || "没有任务。";
    }
    const t = this.state.tasks.find(x => x.id === key && all.some(c => c.id === x.connection));
    if (t) {
      const c = all.find(x => x.id === t.connection)!;
      if (verb === "记录") {
        check(t.context && this.opts.transcript, "尚无会话记录");
        const raw = this.opts.transcript(c.key, t.context);
        const page = Number(args[0] ?? 1), pages = Math.max(1, Math.ceil(raw.length / 1600));
        check(Number.isInteger(page) && page >= 1 && page <= pages);
        return "委派会话文本 " + page + "/" + pages + "\n\n" + codeBlock(raw.slice((page-1)*1600, page*1600) || "暂无记录") +
          (page < pages ? "\n\n" + codeBlock("/委派 记录 " + key + " " + (page+1)) : "");
      }
      if (verb === "查看") {
        const page = Number(args[0] ?? 1);
        const result = t.status === "completed" || t.waiting === "delivery";
        const raw = this.body(t, "input") + (result ? "\n\n【待交付结果】\n" + this.body(t, "result") : "");
        const pages = Math.max(1, Math.ceil(raw.length / 1600));
        check(Number.isInteger(page) && page >= 1 && page <= pages);
        return inlineCode(c.name) + " · " + inlineCode(t.title) + " · " + (t.waiting ?? t.status) +
          (t.missing.length ? "\n\n申请 " + inlineCode(t.missing.join(" ")) + warning(t.missing) : "") +
          "\n\n外部内容 " + page + "/" + pages + "\n\n" + codeBlock(raw.slice((page-1)*1600, page*1600)) +
          (page < pages ? "\n\n" + codeBlock("/委派 查看 " + key + " " + (page+1)) :
          t.waiting ? "\n\n" + codeBlock("/委派 " + (result ? "交付" : "单次") + " " + key) +
          "\n\n" + codeBlock("/委派 拒绝 " + key) : "");
      }
      check(active(t) && this.now() - t.at < day, "任务已结束或审批超时");
      if (verb === "取消" || verb === "拒绝") this.cancel(t);
      else if (verb === "交付" && t.waiting === "delivery") this.finish(t, "completed");
      else if ((verb === "单次" || verb === "始终") && t.waiting === "permission") {
        t.grants = [...new Set([...t.grants, ...t.missing])];
        if (verb === "始终") c.grants = [...new Set([...c.grants, ...t.missing])];
        c.review = true; t.status = "queued"; delete t.waiting;
      } else throw new Denied("任务状态与操作不符");
      this.save(); return "已处理任务 " + inlineCode(t.id) + " · " + t.status;
    }
    if (verb === "删除") {
      const old = this.state.connections.find(x => x.parent === parent && x.id === key);
      check(old && old.paused && this.opts.purge && this.live?.task.connection !== old.id, "删除前请先暂停或撤销，并等待执行环境回收");
      check(args[0] === "确认删除", "将永久删除子用户目录、会话与结果。确认后发送\n\n" +
        codeBlock("/委派 删除 " + key + " 确认删除"));
      this.opts.purge(old.key);
      // 保留滚动配额的时间戳，避免反复删除和创建绕过父用户配额。
      for (const t of this.state.tasks.filter(t => t.connection === old.id)) {
        for (const f of ["input","result"]) rmSync(join(this.dir, t.id + "." + f), { force: true });
        t.title = ""; t.grants = []; t.missing = []; t.nonce = ""; t.hash = ""; delete t.context;
      }
      old.revoked = true; old.name = ""; old.grants = []; old.urlId = ""; delete old.identity; delete old.pending; delete old.offeredSkills;
      this.save(); return "子用户已删除。";
    }
    const c = all.find(x => x.id === key);
    if (!c) return help;
    if (verb === "地址") return url(c);
    if (verb === "改名") {
      check(args[0] && args[0].length <= 40 && !all.some(x => x.name === args[0]), "请使用唯一的短名称");
      c.name = args[0]; this.save(); return "已改名为 " + inlineCode(c.name);
    }
    if (verb === "暂停" || verb === "撤销" || verb === "换址") {
      this.stopAll(c); delete c.pending;
      if (verb === "换址") { c.urlId = id(24); delete c.identity; this.save(); return url(c); }
      c.paused = true; c.revoked = verb === "撤销";
      if (c.revoked) { delete c.identity; c.urlId = ""; c.grants = []; delete c.offeredSkills; }
    } else if (verb === "恢复") { c.paused = false; c.failures = 0; }
    else if (verb === "限额") {
      const n = Number(args[0]); check(Number.isInteger(n) && n > 0 && n <= 50); c.daily = n;
    } else if (verb === "审核") {
      check(args[0] === "开" || args[0] === "关"); c.review = args[0] === "开";
    } else if (verb === "展示技能" || verb === "隐藏技能") {
      check(args.length && args.length <= 32, "请指定个人技能目录名");
      const dirs = new Set(c.offeredSkills);
      if (verb === "展示技能") {
        check(args.every(dir => this.availableSkill(c, dir)), "个人技能不存在、不可用或已禁用");
        for (const dir of args) dirs.add(dir);
        check(dirs.size <= 32, "每个连接最多展示 32 个个人技能");
      } else for (const dir of args) dirs.delete(dir);
      c.offeredSkills = [...dirs]; this.save();
      return "已更新可申请的个人技能名称，已有权限不变。";
    } else if (verb === "授权" || verb === "收回") {
      check(args.length && args.length <= 32 && args.every(validGrant), "权限格式无效");
      if (verb === "授权") { c.grants = [...new Set([...c.grants, ...args])]; c.review = true; }
      else { c.grants = c.grants.filter(g => !args.includes(g)); this.stopAll(c); }
    } else return help;
    this.save();
    return "已更新 " + inlineCode(c.name) + (this.live?.abort.signal.aborted ? "。正在终止在途执行。" : "。") + (verb === "授权" ? warning(args) : "");
  }
}
const help = "每行代表一种用法，竖线分隔可选操作。\n\n" + codeBlock([
  "/委派 创建 名称 [权限 ...]", "/委派 列表", "/委派 地址|换址|暂停|恢复|撤销 连接ID",
  "/委派 展示技能|隐藏技能 连接ID 个人技能目录名 ...",
  "/委派 删除 连接ID", "/委派 改名 连接ID 名称", "/委派 限额 连接ID 每日次数", "/委派 审核 连接ID 开|关", "/委派 授权|收回 连接ID 权限 ...",
  "/委派 任务 [连接ID]", "/委派 查看|记录 任务ID [页码]", "/委派 单次|始终|交付|取消|拒绝 任务ID",
].join("\n")) + "\n\n权限可用 " + inlineCode("memory preferences skill:目录 project:只读项目 write:可写项目 personal:个人MCP mcp:公共MCP services:服务 vault:HTTP凭据 oauth:登录名") +
  "，另可申请 " + inlineCode(networkGrants.join(" ")) + "。" + networkWarning +
  "授权针对整个资源，项目写入和服务调用可能直接产生外部影响。暂停、收回、换址和撤销会取消未完成的任务。";
