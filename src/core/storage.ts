import { existsSync, linkSync, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";

export const ROOT_DIRS = ["config", "state", "execution", "harness", "tenants", "shared", "vault",
  "cron", "courier", "ipc", "rescue", "services", "src", "releases", "deploy", "cache", "bin", "archive"];
export const HOME_ENTRIES = ["AGENTS.md", "CLAUDE.md", "memory", "projects", "skills", "mcp.json", "state"];
export const CONTROL_FILES = {
  "settings.json": "config", "prefs.json": "config",
  "accounts.json": "state", "users.json": "state", "state.json": "state",
  "dashboard-chat.json": "state", "dashboard-token": "state", "token-alert-seen.json": "state",
  "deploy-seen.json": "state", "deploy-progress-seen.json": "state",
  "notify-tokens.json": "state", "vault-release-push.json": "state",
} as const;
type FileName = keyof typeof CONTROL_FILES;
export const controlPath = (root: string, name: FileName) => join(root, CONTROL_FILES[name], name);
export const claudePath = (root: string) => join(root, "execution", "harness", "claude");
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

// 跨版本只读者优先用兼容入口。旧程序回滚后可能已用 rename 覆盖了入口。
export function readablePath(root: string, name: FileName): string {
  const legacy = join(root, name);
  return existsSync(legacy) ? legacy : controlPath(root, name);
}

export function privateDir(dir: string): void {
  if (!stat(dir)) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  if (!stat(dir)?.isDirectory()) throw new Error("受管目录不能是链接或文件 " + dir);
}

// 仅由文件的唯一写者在装配 store 之前运行。旧版用 tmp + rename 落盘，不能让新版也写旧链接。
// 首次以硬链接建立新入口，再原子替换旧名。断电时两个名称仍可读。迁移不解析凭据内容。
function adoptFile(root: string, name: FileName): void {
  const old = join(root, name), dest = controlPath(root, name), rel = join(CONTROL_FILES[name], name);
  privateDir(join(root, CONTROL_FILES[name]));
  const src = stat(old), current = stat(dest);
  if (current && !current.isFile()) throw new Error("目标不是普通文件 " + dest);
  if (src?.isSymbolicLink()) {
    if (!current || readlinkSync(old) !== rel) throw new Error("非预期的旧入口 " + old);
    return;
  }
  if (src && !src.isFile()) throw new Error("旧入口不是普通文件 " + old);
  const bridge = join(root, "execution", "storage-bridge");
  if (!src && (!current || !stat(bridge))) return;
  if (src && current && (src.dev !== current.dev || src.ino !== current.ino)) {
    // 只有本程序已经接管过的旧入口，才可能是旧版回滚后覆盖了链接。
    if (!stat(join(bridge, name))?.isDirectory()) throw new Error("新旧数据冲突 " + name);
    const archive = join(root, "archive");
    privateDir(archive);
    linkSync(dest, join(archive, "pre-reupgrade-" + randomUUID() + "-" + name));
    const staged = dest + ".adopt-" + randomUUID();
    linkSync(old, staged);
    renameSync(staged, dest);
  } else if (src && !current) {
    linkSync(old, dest);
  }
  // 新装没有回滚旧盘的需求，不创建兼容入口。旧盘仅为已有文件建立入口，避免悬空链接。
  if (!stat(bridge)) return;
  if (!stat(bridge)?.isDirectory()) throw new Error("迁移记录目录异常");
  privateDir(join(bridge, name));
  const tmp = old + ".link-" + randomUUID();
  symlinkSync(rel, tmp);
  try { renameSync(tmp, old); }
  catch (err) { unlinkSync(tmp); throw err; }
}

export function initStorage(config: Config, role: "controller" | "courier"): void {
  const root = config.dataDir;
  mkdirSync(root, { recursive: true });
  const paths: Partial<Record<FileName, string>> = role === "courier" ? { "accounts.json": config.accountsPath } : {
    "settings.json": config.settingsPath, "prefs.json": config.prefsPath, "state.json": config.statePath,
    "users.json": config.usersPath, "dashboard-chat.json": config.chatLogPath,
    "dashboard-token": config.dashboardTokenPath, "deploy-seen.json": config.deploySeenPath,
    "deploy-progress-seen.json": config.deployProgressSeenPath,
    "notify-tokens.json": controlPath(root, "notify-tokens.json"),
    "token-alert-seen.json": controlPath(root, "token-alert-seen.json"),
    "vault-release-push.json": controlPath(root, "vault-release-push.json"),
  };
  privateDir(join(root, "execution"));
  const names = (Object.keys(paths) as FileName[]).filter(name => paths[name] === controlPath(root, name));
  if (names.some(name => stat(join(root, name))?.isFile())) privateDir(join(root, "execution", "storage-bridge"));
  for (const name of names) adoptFile(root, name);
}

export function initClaude(root: string, configured?: string): string {
  const old = join(root, "claude"), dest = claudePath(root);
  if (configured && ![resolve(old), resolve(dest)].includes(resolve(configured))) return configured;
  privateDir(join(root, "execution", "harness"));
  const src = stat(old);
  if (src?.isDirectory()) {
    if (stat(dest)) throw new Error("Claude 新旧配置目录同时存在，需先核对");
    renameSync(old, dest);
  } else if (src && (!src.isSymbolicLink() || readlinkSync(old) !== "execution/harness/claude" || !stat(dest)?.isDirectory())) {
    throw new Error("Claude 旧配置路径异常");
  }
  privateDir(dest);
  if (!stat(old) && (src || stat(join(root, "execution", "storage-bridge")))) symlinkSync("execution/harness/claude", old);
  return dest;
}
