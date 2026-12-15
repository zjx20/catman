import { createHash } from "node:crypto";
import { BUILTIN_SKILLS, skillEntry, type SkillDirEntry } from "../skills.js";
import { availablePath, networkGrants, personalSkillText, validGrant, type Delegation } from "./delegation.js";

export interface PolicyOptions {
  root: string;
  publicSkills?: () => SkillDirEntry[];
  disabledSkills?: () => readonly string[];
  // 返回不可逆的配置版本标识。undefined 代表未配置或不可委派。
  binding?: (parent: string, grant: string) => string | undefined;
  defaults?: string[];
  deny?: string[];
}
export interface ConnectionPolicy extends Delegation {
  ask?: string[];
  hidden?: string[];
  approvals?: Record<string,string>;
}
export interface Plan {
  roots: string[];
  grants: string[];
  skills: Record<string,string>;
  bindings: Record<string,string>;
  versions: Record<string,string>;
  dependencies: Record<string,string[]>;
  missing: string[];
}
type Entry = { id: string; skill?: SkillDirEntry; deps: string[]; binding?: string };
const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
export const unavailable = "能力不可用，请通过 list_capabilities 重新确认";
export const isSkill = (id: string) => /^(public|skill):/.test(id);
export const useId = (name: string) => name.includes(":") ? name : "public:" + name;

// 每次发现、提交、审批和启动都重新构造，缓存只在一次决策中复用。
// 顶层申请权与下游依赖分开。一个技能的长期授权记录该入口完整依赖图的摘要。
export class Catalog {
  private readonly public = new Map<string,SkillDirEntry>();
  private readonly cache = new Map<string,Entry>();
  private readonly roots: Set<string>;
  private readonly denied: Set<string>;
  constructor(private opts: PolicyOptions, private c: ConnectionPolicy) {
    for (const skill of opts.publicSkills?.() ?? []) this.public.set("public:" + skill.dirName, skill);
    this.denied = new Set([...(opts.deny ?? []), ...(c.hidden ?? [])]);
    this.roots = new Set([...this.public.keys(), ...networkGrants, ...c.grants, ...(c.ask ?? [])]);
  }

  private entry(id: string): Entry {
    if (!validGrant(id) || this.denied.has(id)) throw Error(unavailable);
    const known = this.cache.get(id);
    if (known) return known;
    const e: Entry = { id, deps: [] };
    if (isSkill(id)) {
      const dir = id.slice(id.indexOf(":") + 1);
      if (id.startsWith("public:")) e.skill = this.public.get(id);
      else {
        const text = personalSkillText(this.opts.root, this.c, dir);
        if (text) e.skill = skillEntry(dir, text);
        if (e.skill && (BUILTIN_SKILLS as readonly string[]).includes(e.skill.canonicalName)) throw Error(unavailable);
      }
      const skill = e.skill;
      if (!skill || skill.requires === null || this.opts.disabledSkills?.().includes(skill.canonicalName) ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(skill.canonicalName)) throw Error(unavailable);
      e.deps = [...(skill.requires ?? [])];
      // 已部署的共享技能在源码仓库之外。旧版音箱说明也必须经命名服务，不得降级到广泛内网。
      if (id === "public:catman-mediacenter" && !e.deps.includes("service:mediacenter")) e.deps.push("service:mediacenter");
    } else if (!networkGrants.includes(id)) {
      if (/^(?:preferences$|memory$|project:|write:)/.test(id)) {
        if (!availablePath(this.opts.root, this.c, id)) throw Error(unavailable);
      } else {
        e.binding = this.opts.binding?.(this.c.parent,id);
        if (!e.binding) throw Error(unavailable);
      }
    }
    this.cache.set(id,e);
    return e;
  }

  plan(roots: string[], owner = false): Plan {
    const plan: Plan = {roots:[...new Set(roots)], grants:[], skills:{}, bindings:{}, versions:{}, dependencies:{}, missing:[]};
    if (plan.roots.length > 32) throw Error(unavailable);
    const names = new Set<string>(), dirs = new Set<string>();
    const visit = (id: string, path: Set<string>, seen: Map<string,string>): string => {
      if (path.has(id) || path.size >= 12) throw Error(unavailable);
      const known = seen.get(id);
      if (known) return known;
      const e = this.entry(id);
      if (!plan.grants.includes(id)) {
        if (plan.grants.length >= 64) throw Error(unavailable);
        plan.grants.push(id);
        if (e.skill) {
          if (names.has(e.skill.canonicalName) || dirs.has(e.skill.dirName)) throw Error(unavailable);
          dirs.add(e.skill.dirName);
          names.add(e.skill.canonicalName);
          plan.skills[id] = e.skill.canonicalName;
          if (e.deps.length) plan.dependencies[id] = e.deps;
        }
        if (e.binding) plan.bindings[id] = e.binding;
      }
      path.add(id);
      const children = e.deps.map(dep => visit(dep,path,seen));
      path.delete(id);
      const version = hash([id,e.skill?.canonicalName,e.skill?.requires !== undefined,e.binding,children]);
      seen.set(id,version);
      return version;
    };
    for (const id of plan.roots) {
      if (!owner && !this.roots.has(id)) throw Error(unavailable);
      const version = visit(id,new Set(),new Map());
      plan.versions[id] = version;
      const e = this.entry(id);
      const byDefault = id.startsWith("public:") && this.opts.defaults?.includes(id) &&
        e.skill?.requires !== undefined && !e.deps.length && !this.c.ask?.includes(id);
      if (!byDefault && !(this.c.grants.includes(id) && this.c.approvals?.[id] === version)) plan.missing.push(id);
    }
    return plan;
  }

  discover() {
    const granted: string[] = [], requestable: string[] = [];
    const skills: { id: string; name: string; description?: string; status: string }[] = [];
    for (const id of [...this.roots].sort()) {
      try {
        const allowed = !this.plan([id]).missing.length;
        (allowed ? granted : requestable).push(id);
        const skill = this.cache.get(id)?.skill;
        if (skill) skills.push({id, name:skill.canonicalName, description:skill.description,
          status: allowed ? "approved" : "approval_required"});
      } catch { /* 不泄漏隐藏资源和不可用依赖。 */ }
    }
    return { granted, requestable, skills };
  }
}

export function samePlan(a: Plan, b: Plan) {
  return a.roots.length === b.roots.length && a.roots.every(id => a.versions[id] === b.versions[id])
    && b.missing.every(id => a.missing.includes(id));
}
export function approve(c: ConnectionPolicy, plan: Plan, ids: string[]) {
  c.grants = [...new Set([...c.grants,...ids])];
  c.ask = c.ask?.filter(g => !ids.includes(g));
  c.approvals ??= {};
  for (const id of ids) c.approvals[id] = plan.versions[id]!;
}
