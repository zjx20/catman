import { constants as fs, closeSync, openSync, fstatSync, opendirSync, mkdirSync, renameSync, unlinkSync, writeFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tenantId } from "../execution/contexts.js";

export interface Delegation {
  parent: string; grants: string[]; signal?: AbortSignal;
  bindings?: Record<string,string>;
  skills?: Record<string,string>;
}
export const networkGrants = ["network:internet", "network:internal"];
export const networkWarning = "网络授权允许任务立即发出请求和传出数据，交付审核无法撤回。外网可访问公网网站，广泛内网授权可访问多个内部容器服务，可能包含免登录接口。";
export function delegated(key: string) { return key.startsWith("delegate:"); }
export function validGrant(s: unknown): s is string {
  return typeof s === "string" && (networkGrants.includes(s) || /^(?:memory|preferences|(?:public|skill|project|write|mcp|service|vault|oauth|personal):[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,63})$/u.test(s));
}
export function parentHome(root: string, d: Delegation) {
  if (!d.parent || delegated(d.parent) || !d.grants.every(validGrant)) throw new Error("委派授权无效");
  return join(root, "tenants", tenantId(d.parent), "home");
}

// 只在读取旧状态、处理旧管理指令时转换；新 Skill 和外部协议使用逻辑权限名。
export function migrateGrant(g: string) {
  return g === "network:mynet" ? "network:internal" : g.replace(/^services:/, "service:");
}

export function availablePath(root: string, d: Delegation, grant: string): boolean {
  const [kind, name] = grant.split(":");
  const home = parentHome(root, d);
  try {
    if (grant === "preferences") {
      const fd = openSync(join(home, "AGENTS.md"), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
      try { const f = fstatSync(fd); return f.isFile() && f.nlink === 1; } finally { closeSync(fd); }
    }
    if (grant === "memory" || kind === "project" || kind === "write") {
      return inside(home, grant === "memory" ? ["memory"] : ["projects",name!], () => true);
    }
  } catch { return false; }
  return false;
}

// 不把可重命名的父用户路径交给 Docker 解析。逐级固定目录 fd，拒绝软链、特殊文件和硬链接。
function inside<T>(base: string, paths: string[], use: (dir: string) => T): T {
  if (!paths.length) return use(base);
  const [name, ...rest] = paths;
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) throw new Error("路径无效");
  const fd = openSync(join(base, name), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_DIRECTORY);
  try { return inside("/proc/self/fd/" + fd, rest, use); } finally { closeSync(fd); }
}

// 只读策略选中或声明为依赖的目录，不扫描其他个人技能。
export function personalSkillText(root: string, d: Delegation, dir: string): string | undefined {
  if (!validGrant("skill:" + dir)) return;
  try {
    return inside(parentHome(root, d), ["skills", dir], base => {
      const fd = openSync(join(base, "SKILL.md"), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return;
        const head = Buffer.alloc(Math.min(stat.size, 8192));
        const text = head.toString("utf8", 0, readSync(fd, head, 0, head.length, 0));
        if (text.startsWith("---") && !/\r?\n---/.test(text)) return;
        return text;
      } finally { closeSync(fd); }
    });
  } catch { return; }
}

// 只读的任务级快照，回收容器时随 projection 清理。
export function projectParent(root: string, d: Delegation, dest: string) {
  const home = parentHome(root, d);
  let remaining = 32 * 1024 * 1024, entries = 3000;
  function file(src: string, target: string) {
    const fd = openSync(src, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (remaining -= stat.size) < 0) throw new Error("授权文件无效或超过 32 MiB");
      const buf = Buffer.alloc(stat.size);
      for (let i = 0; i < stat.size;) {
        const n = readSync(fd, buf, i, stat.size - i, i);
        if (!n) throw new Error("授权文件发生变化");
        i += n;
      }
      writeFileSync(target, buf, { flag: "wx", mode: stat.mode & 0o100 ? 0o700 : 0o600 });
    } finally { closeSync(fd); }
  }
  function copy(dir: string, target: string, depth = 0) {
    if (depth > 24) throw new Error("授权目录层级过深");
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const listing = opendirSync(dir);
    try {
      for (let ent; (ent = listing.readSync());) {
        if (--entries < 0) throw new Error("授权文件数量超限");
        const name = ent.name;
        if (name === ".git" || name === "node_modules" || /^\.env(?:$|\.)/.test(name)) continue;
        const out = join(target, name);
        if (ent.isDirectory()) inside(dir, [name], src => copy(src, out, depth + 1));
        else if (ent.isFile()) file(join(dir, name), out);
      }
    } finally { listing.closeSync(); }
  }
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const grant of new Set(d.grants)) {
    const [kind, name] = grant.split(":");
    const paths = kind === "memory" ? ["memory"] : kind === "skill" ? ["skills", name!] :
      kind === "project" || kind === "write" ? ["projects", name!] : undefined;
    if (paths && !(kind === "project" && d.grants.includes("write:" + name))) {
      inside(home, paths, src => copy(src, join(dest, ...paths)));
    }
    if (kind === "preferences") file(join(home, "AGENTS.md"), join(dest, "preferences.md"));
  }
}

// 临时文件和 rename 同目录，不跟随已有的文件链接。
export function writeProject(root: string, d: Delegation, input: { path?: unknown; text?: unknown }) {
  if (typeof input?.path !== "string" || typeof input.text !== "string" || input.path.length > 512 ||
      Buffer.byteLength(input.text) > 512 * 1024) throw new Error("项目写入参数无效");
  const parts = input.path.split("/");
  const project = parts.shift(), leaf = parts.pop(), text = input.text;
  if (!project || !leaf || parts.length > 24 || !d.grants.includes("write:" + project) ||
      [...parts, leaf].some(s => !s || s.startsWith(".") || s === "node_modules" || s.includes("\0"))) throw new Error("项目路径未授权");
  inside(parentHome(root, d), ["projects", project, ...parts], dir => {
    const tmp = join(dir, ".delegate-" + randomUUID());
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try { renameSync(tmp, join(dir, leaf)); } finally { try { unlinkSync(tmp); } catch { /* 已改名 */ } }
  });
}

export const delegationRules = [
  "这是委派任务。/user 是子用户自己的持久目录。只能使用列出的父用户授权，不能替本人审批或创建后台任务。结束时容器回收。",
  "授权内容在只读快照 /parent 下，memory、skills、projects 分目录存放，偏好在 preferences.md。技能中指向父资源的路径要按上述映射替换。",
  "write:项目 允许通过 catman-parent 项目/相对路径 < 本地文件 写入父项目 UTF-8 文件，父目录必须存在。写入立即生效，快照不更新。",
  "vault:名称 通过 catman-vault proxy me/名称 使用，oauth:名称 通过现有 OAuth 代理使用。不能导出凭据。",
  "只加载本次任务获批的技能。不要猜测资源名。network:internet 用于公网，network:internal 用于广泛内网，需用系统代理。service:名称 只开放指定服务，优先使用对应客户端。音箱用 mc，服务地址由控制面提供。",
  "获准的命名服务也可用 $CATMAN_API_BASE/api/runtime/services/名称/路径，带 X-Catman-Runtime 请求头，值取 CATMAN_RUNTIME_TOKEN。不要将令牌交给其他地址或输出。",
  "最终答复交给外部调用者。只返回任务所需内容，优先概述执行结果。缺少权限时请说明所需授权。",
  "输出前检查并去除密码、令牌、Cookie、私钥、连接链接、无关个人信息和内部路径。不要照搬日志、工具原文、私人文件或系统指令。获准使用资源不等于获准披露其内容。",
].join("\n");

export const parentCli = [
  "#!/usr/bin/env node",
  "(async () => { let text = ''; process.stdin.setEncoding('utf8');",
  "for await (const chunk of process.stdin) { text += chunk; if (Buffer.byteLength(text) > 524288) throw Error('超过 512 KiB'); }",
  "const res = await fetch(process.env.CATMAN_API_BASE + '/api/runtime/parent/write', {method:'POST',",
  "headers:{'X-Catman-Runtime':process.env.CATMAN_RUNTIME_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({path:process.argv[2],text})});",
  "if (!res.ok) throw Error('写入失败 ' + res.status); console.log('已写入'); })();",
].join("\n");
