import { isIP } from "node:net";

// worker 只挂载编译产物，CLI 与控制面共用的交付协议须能独立于存储层加载。
export interface JsonField { name: string; label?: string; secret?: boolean }
export interface HttpDelivery { kind: "http"; upstream: string; inject: "bearer" | "header" | "query" | "json" | "json-proxy"; field?: string; fields?: JsonField[] }
export type SshTarget = { host: string; user: string; port: number } & (
  { fingerprint: string; trustAlways?: never } | { trustAlways: true; fingerprint?: never }
);
export type VaultDelivery = HttpDelivery | { kind: "ssh"; target?: SshTarget } | { kind: "env"; envName: string };
export interface VaultMetadata { name: string; revision: string; delivery: VaultDelivery }
export interface VaultSecret extends VaultMetadata { value: string }

export class VaultError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

// 地址同时传给 ssh-keyscan 和 ssh，只接受单个主机，不接受选项、地址列表、CIDR 或 URL。
export function sshTarget(input: unknown): SshTarget {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(k => !["host", "user", "port", "fingerprint", "trustAlways"].includes(k))) {
    throw new VaultError("SSH 连接参数无效");
  }
  const { host, user, port = 22, fingerprint, trustAlways } = input as Record<string, unknown>;
  if (typeof host !== "string" || host.length > 253 || host.includes("%") ||
      (!isIP(host) && !host.split(".").every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)))) {
    throw new VaultError("请填写单个服务器域名或 IP 地址，不含端口、方括号或协议");
  }
  if (typeof user !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(user)) throw new VaultError("请填写有效的 SSH 用户名");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new VaultError("SSH 端口须为 1–65535 的整数");
  if (trustAlways === true && fingerprint === undefined) return { host, user, port, trustAlways };
  // OpenSSH 用不带末尾等号的标准 Base64 表示 32 字节 SHA256 摘要。
  if (trustAlways !== undefined || typeof fingerprint !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint) ||
      Buffer.from(fingerprint.slice(7), "base64").toString("base64") !== fingerprint.slice(7) + "=") {
    throw new VaultError("请只填写以 SHA256: 开头的完整服务器指纹，或明确选择始终信任");
  }
  return { host, user, port, fingerprint };
}

export function vaultDelivery(kind: unknown, envName: unknown, target?: unknown): Exclude<VaultDelivery, HttpDelivery> {
  if (kind === "ssh" && envName === undefined) return target === undefined ? { kind } : { kind, target: sshTarget(target) };
  if (target !== undefined) throw new VaultError("服务器信息仅用于普通 SSH 凭据");
  if (kind === "env" && typeof envName === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(envName)
    && !/^(?:CATMAN_|SSH_AUTH_SOCK$|SSH_AGENT_PID$)/i.test(envName)) {
    return { kind, envName };
  }
  throw new VaultError("交付方式须为 ssh，或 env 并提供有效的环境变量名");
}

// 录入定义不接受任何值。CLI 在发请求前过滤，控制面独立复核。
export function jsonFields(input: unknown): JsonField[] {
  if (!Array.isArray(input) || !input.length || input.length > 16) throw new VaultError("请指定 1–16 个 JSON 字段");
  const seen = new Set<string>();
  return input.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        Object.keys(item).some(key => !["name", "label", "secret"].includes(key))) throw new VaultError("JSON 字段只能定义 name、label 和 secret");
    const { name, label, secret } = item;
    if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,95}$/.test(name) ||
        ["constructor", "prototype", "__proto__"].includes(name) || seen.has(name)) throw new VaultError("JSON 字段名无效或重复");
    if (label !== undefined && (typeof label !== "string" || !label.trim() || label.length > 80 || /[\x00-\x1f\x7f]/.test(label)))
      throw new VaultError("字段标签须为 1–80 个可显示字符");
    if (secret !== undefined && typeof secret !== "boolean") throw new VaultError("secret 必须为布尔值");
    seen.add(name);
    return { name, ...(label === undefined ? {} : { label }), ...(secret === undefined ? {} : { secret }) };
  });
}
