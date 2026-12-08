import { randomBytes } from "node:crypto";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_ACCOUNT_PATH, CODEX_AUTH_PATH, CODEX_MODEL_PATH,
  CodexBroker, codexCapability, type CodexBrokerOptions,
} from "./codex-broker.js";
import { spawnAcpSubprocess, type AcpDuplexStreams } from "./acp-session.js";
import { createCodexAccountTls } from "./codex-tls.js";

export const codexWorkerInstall = "/runtime/harness/codex";
export const codexInstall = (mainDataDir: string): string => join(mainDataDir, "harness", "codex");
const codexBinary = (installation: string, name: string): string => join(installation, "node_modules", ".bin", name);
export const codexCommand = (installation: string): string[] => [codexBinary(installation, "codex-acp")];

export function codexInstalled(installation: string): boolean {
  try {
    accessSync(codexCommand(installation)[0]!, constants.X_OK);
    accessSync(codexBinary(installation, "codex"), constants.X_OK);
    return true;
  } catch { return false; }
}

function base(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new Error("Codex broker 地址必须是 HTTP(S) origin");
  }
  return url;
}

export function codexConfig(apiBase: string, modelApiBase: string): string {
  const account = base(apiBase);
  const model = base(modelApiBase);
  if (account.protocol !== "https:") throw new Error("Codex 账号 broker 必须使用 HTTPS");
  if (account.origin === model.origin) throw new Error("Codex 模型与账号入口必须使用不同的 origin");
  return [
    'model_provider = "openai"',
    `chatgpt_base_url = ${JSON.stringify(account.origin + CODEX_ACCOUNT_PATH)}`,
    `openai_base_url = ${JSON.stringify(model.origin + CODEX_MODEL_PATH)}`,
    'cli_auth_credentials_store = "file"',
    "",
  ].join("\n");
}

export function codexEnvironment(apiBase: string, token: string, codexHome: string, installation: string, model?: string): Record<string, string> {
  return {
    // 桥接器在 thread/resume 时就检查历史模型，等 session/set_config_option 再选已经太晚。
    ...(model ? { CODEX_CONFIG: JSON.stringify({ model }) } : {}),
    CODEX_HOME: codexHome,
    CODEX_PATH: codexBinary(installation, "codex"),
    CODEX_ACCESS_TOKEN: codexCapability(token),
    CODEX_AUTHAPI_BASE_URL: base(apiBase).origin + CODEX_AUTH_PATH,
    MODEL_PROVIDER: "openai",
  };
}

/** Same credential boundary and origins as the worker, with ephemeral loopback listeners for probes. */
export async function withLocalCodex<T>(
  installation: string,
  codexHome: string,
  options: Pick<CodexBrokerOptions, "pat" | "upstream" | "modelCatalogPath"> & { model?: string },
  run: (spawn: (cwd: string) => AcpDuplexStreams) => Promise<T>,
): Promise<T> {
  const runtimeToken = randomBytes(32).toString("hex");
  const broker = new CodexBroker({ ...options, authorize: value => value === codexCapability(runtimeToken) });
  const listeners: Server[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  const tlsDir = mkdtempSync(join(tmpdir(), "catman-codex-trust-"));
  const listen = async (model: boolean, tls: ReturnType<typeof createCodexAccountTls>) => {
    const address = (raw: string | undefined) => new URL("http://127.0.0.1" + (raw?.startsWith("/") ? raw : "/"));
    const server = model ? createServer() : createHttpsServer(tls);
    server.on("request", (req, res) => void broker.handle(req, res, address(req.url), model));
    if (model) server.on("upgrade", (req, socket, head) => void broker.handleUpgrade(req, socket, head, address(req.url)));
    listeners.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("Codex 自检 broker 未启动");
    return `${model ? "http" : "https"}://127.0.0.1:${bound.port}`;
  };
  try {
    const tls = createCodexAccountTls(tlsDir, "https://127.0.0.1");
    const [apiBase, modelApiBase] = await Promise.all([listen(false, tls), listen(true, tls)]);
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(codexHome, "config.toml"), codexConfig(apiBase, modelApiBase), { mode: 0o600 });
    const env = {
      PATH: process.env.PATH, HOME: codexHome, NO_PROXY: "127.0.0.1,localhost", INITIAL_AGENT_MODE: "read-only",
      CODEX_CA_CERTIFICATE: tls.caPath,
      ...codexEnvironment(apiBase, runtimeToken, codexHome, installation, options.model),
    };
    return await run(cwd => {
      const child = spawnAcpSubprocess(codexCommand(installation), { cwd, env });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const exited = new Promise<void>(resolve => {
        const finish = () => { finished = true; clearTimeout(timer); resolve(); };
        child.onExit(finish);
        child.onError(finish);
      });
      // Closing stdin lets the bridge reap app-server and flush its SQLite files.
      const stop = () => {
        if (finished || timer) return;
        child.stdin.end();
        timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      };
      cleanups.push(() => { stop(); return exited; });
      return { ...child, kill: stop };
    });
  } finally {
    await Promise.all(cleanups.map(cleanup => cleanup()));
    await broker.close();
    await Promise.all(listeners.map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    rmSync(tlsDir, { recursive: true, force: true });
  }
}
