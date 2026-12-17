import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, statSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { sshCommand } from "./vault-ssh.js";
import { jsonFields, vaultDelivery, type VaultSecret } from "./vault-delivery.js";

const USAGE = [
  "catman-vault enroll ssh NAME",
  "catman-vault enroll env NAME ENV_VAR",
  "catman-vault enroll http me/NAME|shared/NAME BASE_URL [bearer|header FIELD|query FIELD|json FIELD …|json-proxy FIELD …]",
  "catman-vault enroll --config FILE.json",
  "catman-vault proxy me/NAME|shared/NAME --base-url-env VAR [--api-key-env VAR] -- COMMAND [ARG …]",
  "catman-vault ask --auth-id ID --credential NAME [--auth-kind ssh|env] [--env-name NAME]",
  "catman-vault status --auth-id ID",
  "catman-vault ssh --auth-id ID NAME [REMOTE_COMMAND …]",
  "catman-vault use --auth-id ID --credential NAME [--credential NAME …] -- COMMAND [ARG …]",
].join("\n");

export function enrollmentArgs(args: string[]) {
  if (args[0] === "--config") {
    if (args.length !== 2) throw new Error(USAGE);
    try {
      const path = args[1]!;
      const file = statSync(path);
      if (!file.isFile() || file.size > 32768) throw new Error();
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (Object.keys(data).some(k => !["name","scope","kind","upstream","inject","fields"].includes(k)) ||
          data.kind !== "http" || !["json","json-proxy"].includes(data.inject) ||
          !["me","shared"].includes(data.scope) || typeof data.name !== "string" || typeof data.upstream !== "string")
        throw new Error();
      return { ...data, fields: jsonFields(data.fields) };
    } catch { throw new Error("请提供仅含 HTTP JSON 字段定义的配置文件，不要写入凭据值"); }
  }
  const [kind, name, target, inject = "bearer", field] = args;
  if (!name) throw new Error(USAGE);
  if (kind === "ssh" && args.length === 2) return { kind, name };
  if (kind === "env" && target && args.length === 3) return { kind, name, envName: target };
  const binding = /^(me|shared)\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/.exec(name);
  if (kind !== "http" || !binding || !target) throw new Error(USAGE);
  if (inject === "bearer" ? field !== undefined : !["header", "query", "json", "json-proxy"].includes(inject) || !field) throw new Error(USAGE);
  if (args.length > 5) {
    if (inject !== "json" && inject !== "json-proxy") throw new Error(USAGE);
    return { kind, scope: binding[1], name: binding[2], upstream: target, inject,
      fields: jsonFields(args.slice(4).map(name => ({ name }))) };
  }
  return { kind, scope: binding[1], name: binding[2], upstream: target, inject, field };
}

type Request = {
  verb: "ask" | "status" | "use" | "ssh"; authId: string; credentials: string[]; command: string[]; kind?: string; envName?: string;
};

export function parseVaultArgs(argv: string[]): Request {
  const [verb, ...args] = argv;
  if (verb === "ssh") {
    const [option, authId, name, ...command] = args;
    if (option !== "--auth-id" || !authId || authId.startsWith("-") || !name || name.startsWith("-")) throw new Error(USAGE);
    return { verb, authId, credentials: [name], command };
  }
  if (verb !== "ask" && verb !== "status" && verb !== "use") throw new Error(USAGE);
  const separator = args.indexOf("--");
  const options = separator === -1 ? args : args.slice(0, separator);
  const command = separator === -1 ? [] : args.slice(separator + 1);
  const credentials: string[] = [];
  let authId: string | undefined, kind: string | undefined, envName: string | undefined;
  for (let index = 0; index < options.length; index += 2) {
    const option = options[index], value = options[index + 1];
    if (!value || value.startsWith("-")) throw new Error(USAGE);
    if (option === "--auth-id" && !authId) authId = value;
    else if (option === "--credential") credentials.push(value);
    else if (verb === "ask" && option === "--auth-kind" && !kind) kind = value;
    else if (verb === "ask" && option === "--env-name" && !envName) envName = value;
    else throw new Error(USAGE);
  }
  if (!authId || (verb === "ask" && credentials.length !== 1) || (verb === "status" && credentials.length > 0)
    || (verb === "use" ? !command[0] || credentials.length === 0 : separator !== -1)) throw new Error(USAGE);
  return { verb, authId, credentials, command, kind, envName };
}

function exited(child: ChildProcess): Promise<number> {
  return new Promise(resolve => {
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)));
  });
}

async function addIdentity(value: string, env: NodeJS.ProcessEnv): Promise<void> {
  const child = spawn("ssh-add", ["-"], { env, detached: true, timeout: 5000, stdio: ["pipe", "ignore", "ignore"] });
  const result = exited(child);
  child.stdin.on("error", () => {});
  child.stdin.end(value);
  if (await result !== 0) throw new Error("无法加载 SSH 私钥，请核对私钥格式并使用无口令的专用密钥");
}

export async function runWithVaultCredentials(secrets: VaultSecret[], command: string[] | { ssh: string[] }, options?: {
  env: NodeJS.ProcessEnv; beforeSpawn: () => void; timeout: number; inheritStdio?: boolean; onOutput?: (chunk: string) => void;
}): Promise<number> {
  const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), options?.env ?? process.env);
  delete env.CATMAN_RUNTIME_TOKEN;
  delete env.CATMAN_SESSION_TOKEN;
  const ssh = secrets.filter(secret => secret.delivery.kind === "ssh");
  let directory: string | undefined, agent: ChildProcess | undefined, agentExited: Promise<number> | undefined;
  let child: ChildProcess | undefined, interruption: NodeJS.Signals | undefined;
  const signal = (name: NodeJS.Signals) => {
    interruption ??= name;
    if (child) child.kill(name);
  };
  process.on("SIGINT", signal);
  process.on("SIGTERM", signal);
  process.on("SIGHUP", signal);
  try {
    // Unix socket 路径有长度限制，不能依赖 workspace 的 TMPDIR。
    if (ssh.length) directory = mkdtempSync("/tmp/catman-vault-");
    if (!Array.isArray(command)) {
      const delivery = secrets[0]?.delivery;
      if (!directory || secrets.length !== 1 || delivery?.kind !== "ssh" || !delivery.target) throw new Error("凭据缺少 SSH 连接信息");
      command = await sshCommand(delivery.target, command.ssh, directory);
      if (interruption) return 128 + constants.signals[interruption];
    }
    const [program, ...args] = command;
    if (!program) throw new Error(USAGE);
    if (directory) {
      const socket = join(directory, "agent");
      agent = spawn("ssh-agent", ["-D", "-a", socket, "-t", "1h"], { stdio: "ignore" });
      let stopped = false;
      agentExited = exited(agent).then(code => { stopped = true; return code; });
      const deadline = Date.now() + 3000;
      while (!existsSync(socket) && !interruption && !stopped && Date.now() < deadline) await delay(25);
      if (interruption) return 128 + constants.signals[interruption];
      if (stopped || !existsSync(socket)) throw new Error("临时 SSH agent 启动失败");
      env.SSH_AUTH_SOCK = socket;
      delete env.SSH_AGENT_PID;
      for (const secret of ssh) {
        if (interruption) return 128 + constants.signals[interruption];
        await addIdentity(secret.value, { ...env, SSH_ASKPASS_REQUIRE: "never" });
      }
    }
    for (const secret of secrets) if (secret.delivery.kind === "env") env[secret.delivery.envName] = secret.value;
    if (interruption) return 128 + constants.signals[interruption];
    options?.beforeSpawn();
    child = spawn(program, args, {
      env, stdio: options?.onOutput ? ["ignore", "pipe", "pipe"] : options && !options.inheritStdio ? "ignore" : "inherit", shell: false,
      ...(options ? { timeout: options.timeout, killSignal: "SIGKILL" as const } : {}),
    });
    if (options?.onOutput) {
      child.stdout?.on("data", chunk => options.onOutput!(String(chunk)));
      child.stderr?.on("data", chunk => options.onOutput!(String(chunk)));
    }
    child.once("error", () => { console.error("无法启动目标命令"); });
    return await exited(child);
  } finally {
    agent?.kill();
    await agentExited;
    if (directory) rmSync(directory, { recursive: true, force: true });
    process.off("SIGINT", signal);
    process.off("SIGTERM", signal);
    process.off("SIGHUP", signal);
  }
}

async function runProxy(argv: string[], base: string, runtimeToken: string): Promise<number> {
  const [binding, ...args] = argv;
  const match = /^(me|shared)\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/.exec(binding ?? "");
  const separator = args.indexOf("--");
  if (!match || ![2, 4].includes(separator) || !args[separator + 1]) throw new Error(USAGE);
  let baseVar: string | undefined, keyVar: string | undefined;
  for (let i = 0; i < separator; i += 2) {
    const variable = args[i + 1];
    vaultDelivery("env", variable);
    if (args[i] === "--base-url-env" && !baseVar) baseVar = variable;
    else if (args[i] === "--api-key-env" && !keyVar) keyVar = variable;
    else throw new Error(USAGE);
  }
  if (!baseVar || baseVar === keyVar) throw new Error(USAGE);
  const response = await fetch(new URL("/api/runtime/vault/proxy", base), {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30_000),
    headers: { "X-Catman-Runtime": runtimeToken, "content-type": "application/json" },
    body: JSON.stringify({ scope: match[1], name: match[2] }),
  });
  if (!response.ok) throw new Error(`无法申请 HTTP 代理票据（${response.status}）`);
  const { path, ticket } = await response.json() as { path: string; ticket: string };
  const url = new URL(path, base);
  const env = { ...process.env };
  if (keyVar) env[keyVar] = ticket;
  else url.pathname += "~" + ticket + "/";
  env[baseVar] = url.href;
  return runWithVaultCredentials([], args.slice(separator + 1), { env, beforeSpawn() {}, timeout: 0, inheritStdio: true });
}

async function main(argv: string[]): Promise<void> {
  if (!argv.length || (argv.length === 1 && ["help", "--help"].includes(argv[0]!))) { console.log(USAGE); return; }
  const base = process.env.CATMAN_API_BASE, token = process.env.CATMAN_RUNTIME_TOKEN;
  if (!base || !token) throw new Error("必须在 Catman 会话或任务的执行环境中运行");
  if (argv[0] === "proxy") {
    process.exitCode = await runProxy(argv.slice(1), base, token);
    return;
  }
  const request = argv[0] === "enroll"
    ? { verb: "enroll" as const, body: enrollmentArgs(argv.slice(1)) }
    : credentialRequest(parseVaultArgs(argv));
  const { verb } = request;
  const response = await fetch(new URL(`/api/runtime/vault/${verb}`, base), {
    method: "POST", redirect: "error", cache: "no-store",
    headers: { "X-Catman-Runtime": token, "content-type": "application/json" },
    body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const value = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(value.error ?? `保险箱接口返回 ${response.status}`);
  }
  if (request.verb === "use") {
    const secrets = await response.json() as VaultSecret[];
    process.exitCode = await runWithVaultCredentials(secrets, request.command);
  } else console.log(JSON.stringify(await response.json()));
}

function credentialRequest({ verb, authId, credentials, command, kind, envName }: Request) {
  if (verb === "ssh") return { verb: "use" as const, body: { authId, credentials, ssh: true }, command: { ssh: command } };
  const body = verb === "use" ? { authId, credentials } : verb === "ask" ? { authId, credential: credentials[0], kind, envName } : { authId };
  return { verb, body, command };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).catch(error => { console.error((error as Error).message); process.exitCode = 1; });
}
