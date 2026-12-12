// worker 只挂载编译产物，CLI 与控制面共用的交付协议须能独立于存储层加载。
export interface HttpDelivery { kind: "http"; upstream: string; inject: "bearer" | "header" | "query" | "json" | "json-proxy"; field?: string }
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
