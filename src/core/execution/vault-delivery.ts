// worker 只挂载编译产物，CLI 与控制面共用的交付协议须能独立于存储层加载。
export interface JsonField { name: string; label?: string; secret?: boolean }
export interface HttpDelivery { kind: "http"; upstream: string; inject: "bearer" | "header" | "query" | "json" | "json-proxy"; field?: string; fields?: JsonField[] }
export type VaultDelivery = HttpDelivery | { kind: "ssh" } | { kind: "env"; envName: string };
export interface VaultMetadata { name: string; revision: string; delivery: VaultDelivery }
export interface VaultSecret extends VaultMetadata { value: string }

export class VaultError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function vaultDelivery(kind: unknown, envName: unknown): Exclude<VaultDelivery, HttpDelivery> {
  if (kind === "ssh" && envName === undefined) return { kind };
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
