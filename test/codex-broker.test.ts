import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { upgrade } from "undici";
import { CODEX_ACCOUNT_PATH, CODEX_AUTH_PATH, CODEX_MODEL_PATH, CODEX_WHOAMI, CodexBroker } from "../src/core/execution/codex-broker.js";
import { codexConfig, codexEnvironment, codexInstall, withLocalCodex } from "../src/core/execution/codex.js";
import { AcpSession } from "../src/core/execution/acp-session.js";
import { CODEX_PROBE_MODEL, CODEX_PROBE_PAT, startCodexProbeUpstream } from "../src/core/execution/codex-probe.js";
import { ExecutionArtifacts } from "../src/core/execution/artifacts.js";
import { codexHarness } from "../src/core/execution/harness.js";
import { ContextStore } from "../src/core/execution/contexts.js";
import { checkCodexInstructions } from "../src/core/execution/instruction-check.js";
import { RuntimeManager } from "../src/core/execution/runtime.js";
import { executionFixture } from "./helpers/execution.js";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test("Codex 额度查询使用控制面的 PAT 和对应工作区，保留每个有效窗口", async () => {
  const seen: string[] = [];
  const reset = 1_800_000_000;
  const upstream = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, "Bearer at-quota-test");
    seen.push(req.url ?? "");
    if (req.url === "/auth" + CODEX_WHOAMI) {
      res.end(JSON.stringify({ chatgpt_account_id: "workspace-quota" }));
      return;
    }
    assert.equal(req.url, "/account/wham/usage");
    assert.equal(req.headers["chatgpt-account-id"], "workspace-quota");
    res.end(JSON.stringify({
      rate_limit: {
        primary_window: { used_percent: 0, limit_window_seconds: 18_000, reset_at: reset },
        secondary_window: { used_percent: 84, limit_window_seconds: 604_800, reset_at: reset },
      },
      additional_rate_limits: [
        { limit_name: "附加额度", rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 2_592_000, reset_at: reset } } },
        { limit_name: "坏窗口", rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: -1, reset_at: reset } } },
        null,
      ],
    }));
  });
  const origin = await listen(upstream);
  const broker = new CodexBroker({
    authorize: () => false,
    pat: () => "at-quota-test",
    upstream: { auth: origin + "/auth", account: origin + "/account", model: origin + "/model" },
  });
  try {
    assert.deepEqual(await broker.getQuotaWindows(AbortSignal.timeout(2_000)), [
      { startAt: (reset - 18_000) * 1000, endAt: reset * 1000, usedRatio: 0 },
      { startAt: (reset - 604_800) * 1000, endAt: reset * 1000, usedRatio: 0.84 },
      { name: "附加额度", startAt: (reset - 2_592_000) * 1000, endAt: reset * 1000, usedRatio: 0.4 },
    ]);
    assert.deepEqual(seen, ["/auth" + CODEX_WHOAMI, "/account/wham/usage"]);
  } finally {
    await broker.close();
    await close(upstream);
  }
});

test("Codex brokers the identity, account and model requests with distinct tokens", { timeout: 10_000 }, async () => {
  const worker = "at-runtime-only";
  const real = "at-upstream-only";
  const account = "workspace-1";
  const tenant = { authorization: `Bearer ${worker}`, "chatgpt-account-id": account };
  const relay = { ...tenant, "x-future-codex-request": "worker-extension", "x-catman-runtime": "worker-only", cookie: "private=value", "openai-project": "other-project" };
  const seen: Array<{ path: string | undefined; auth: string | undefined; account: string | string[] | undefined; encoding?: string; body?: Buffer }> = [];
  const upstream = createServer(async (req, res) => {
    const headers = req.headers;
    const brokerLookup = req.url === "/auth" + CODEX_WHOAMI && headers["accept-encoding"] === "identity";
    assert.equal(headers["x-future-codex-request"], brokerLookup ? undefined : "worker-extension");
    assert.equal(headers["x-catman-runtime"], undefined);
    assert.equal(headers["x-hop-request"], undefined);
    assert.equal(headers["openai-project"], undefined);
    assert.equal(headers.cookie, undefined);
    const record: (typeof seen)[number] = { path: req.url, auth: headers.authorization, account: headers["chatgpt-account-id"] };
    seen.push(record);
    res.setHeader("x-future-codex-response", "upstream-extension");
    res.setHeader("connection", "close, X-Hop-Response");
    res.setHeader("x-hop-response", "upstream-only");
    res.setHeader("set-cookie", "session=upstream");
    if (req.url === "/auth" + CODEX_WHOAMI) {
      const json = JSON.stringify({ chatgpt_account_id: account });
      if (brokerLookup) res.writeHead(200, { "content-type": "application/json" }).end(json);
      else {
        const body = gzipSync(json);
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": body.length }).end(body);
      }
    } else if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      record.body = Buffer.concat(chunks);
      if (headers["content-encoding"]) record.encoding = headers["content-encoding"];
      res.writeHead(200, { "content-type": "text/event-stream" }).end("data: end\n\n");
    } else res.writeHead(200, { "content-type": "application/json" }).end('{"models":[]}');
  });
  const origin = await listen(upstream);
  const dir = mkdtempSync(join(tmpdir(), "catman-codex-test-"));
  const modelCatalogPath = join(dir, "codex-models.json");
  const broker = new CodexBroker({
    authorize: token => token === worker,
    pat: () => real,
    upstream: { auth: origin + "/auth", account: origin + "/account", model: origin + "/model" },
    modelCatalogPath,
  });
  const requestUrl = (url: string | undefined) => new URL(url ?? "/", "http://localhost");
  const identity = createServer((req, res) => void broker.handle(req, res, requestUrl(req.url), false));
  const model = createServer((req, res) => void broker.handle(req, res, requestUrl(req.url), true));
  try {
    const [identityBase, modelBase] = await Promise.all([listen(identity), listen(model)]);
    const authUrl = identityBase + CODEX_AUTH_PATH + CODEX_WHOAMI;
    assert.equal((await fetch(authUrl)).status, 401);
    assert.equal((await fetch(authUrl, { headers: { authorization: `Bearer ${real}` } })).status, 401);
    const whoami = await fetch(authUrl, { headers: relay });
    assert.equal(whoami.headers.get("content-encoding"), "gzip");
    assert.equal(whoami.headers.get("x-future-codex-response"), "upstream-extension");
    assert.deepEqual(await whoami.json(), { chatgpt_account_id: account });
    assert.equal((await fetch(identityBase + CODEX_ACCOUNT_PATH + "/wham/accounts/check", { headers: relay })).status, 200);
    const modelsStatus = await new Promise<number | undefined>((resolve, reject) => {
      httpGet(modelBase + CODEX_MODEL_PATH + "/models?client_version=0.172.0", {
        headers: { ...relay, connection: "close, X-Hop-Request", "x-hop-request": "worker-only" },
      }, res => { res.resume(); resolve(res.statusCode); }).once("error", reject);
    });
    assert.equal(modelsStatus, 200);
    const compressed = zstdCompressSync(Buffer.from('{"model":"example"}'));
    const response = await fetch(modelBase + CODEX_MODEL_PATH + "/responses", {
      method: "POST", headers: { ...relay, "content-encoding": "zstd" }, body: new Uint8Array(compressed),
    });
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("x-future-codex-response"), "upstream-extension");
    assert.equal(response.headers.get("x-hop-response"), null);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(await response.text(), "data: end\n\n");
    assert.equal((await fetch(modelBase + CODEX_MODEL_PATH + "/models", { headers: { ...tenant, "chatgpt-account-id": "other" } })).status, 403);
    assert.equal((await fetch(identityBase + CODEX_MODEL_PATH + "/models", { headers: tenant })).status, 404);
    assert.equal((await fetch(modelBase + CODEX_MODEL_PATH + "/unknown", { headers: tenant })).status, 404);
    assert.equal((await fetch(modelBase + "/api/runtime/model/codex/backend-api/codex/models", { headers: tenant })).status, 404);
    assert.equal((await fetch(modelBase + "/api/runtime/model/openai/v1/models", { headers: tenant })).status, 404);
    writeFileSync(modelCatalogPath, JSON.stringify({ models: [{ slug: "custom", context_window: 500000 }] }));
    assert.deepEqual(await (await fetch(modelBase + CODEX_MODEL_PATH + "/models", { headers: tenant })).json(),
      { models: [{ slug: "custom", context_window: 500000 }] });
    assert.deepEqual(seen, [
      { path: "/auth" + CODEX_WHOAMI, auth: `Bearer ${real}`, account: undefined },
      { path: "/auth" + CODEX_WHOAMI, auth: `Bearer ${real}`, account: undefined },
      { path: "/account/wham/accounts/check", auth: `Bearer ${real}`, account },
      { path: "/model/models?client_version=0.172.0", auth: `Bearer ${real}`, account },
      { path: "/model/responses", auth: `Bearer ${real}`, account, encoding: "zstd", body: compressed },
    ]);
  } finally {
    await broker.close();
    await Promise.all([close(upstream), close(identity), close(model)]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex WebSocket upgrade retains the handshake and replaces the capability", { timeout: 10_000 }, async () => {
  const upstream = createServer((_req, res) => res.writeHead(200).end('{"chatgpt_account_id":"workspace-1"}'));
  upstream.on("upgrade", (req, socket) => {
    assert.equal(req.url, "/model/responses");
    assert.equal(req.headers.authorization, "Bearer at-upstream-only");
    assert.equal(req.headers["x-future-codex-request"], "worker-extension");
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade, X-Hop-Response\r\nSec-WebSocket-Accept: ${accept}\r\nX-Future-Codex-Response: upstream-extension\r\nX-Hop-Response: upstream-only\r\n\r\n`);
    socket.on("data", data => socket.write(data));
    socket.once("end", () => socket.destroy());
  });
  const origin = await listen(upstream);
  const broker = new CodexBroker({
    authorize: token => token === "at-worker-only", pat: () => "at-upstream-only",
    upstream: { auth: origin + "/auth", account: origin, model: origin + "/model" },
  });
  const model = createServer();
  model.on("upgrade", (req, socket, head) => void broker.handleUpgrade(req, socket, head, new URL(req.url ?? "/", "http://localhost")));
  try {
    const modelBase = await listen(model);
    const { socket, headers } = await upgrade(modelBase + CODEX_MODEL_PATH + "/responses", {
      protocol: "websocket",
      headers: { authorization: "Bearer at-worker-only", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "x-future-codex-request": "worker-extension" },
    });
    try {
      assert.equal(headers["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
      assert.equal(headers["x-future-codex-response"], "upstream-extension");
      assert.equal(headers["x-hop-response"], undefined);
      const frame = Buffer.from([0x81, 0x02, 0x6f, 0x6b]);
      const echoed = once(socket, "data");
      socket.write(frame);
      assert.deepEqual((await echoed)[0], frame);
    } finally { socket.destroy(); }
  } finally {
    await broker.close();
    await Promise.all([close(upstream), close(model)]);
  }
});

test("Codex worker mounts only the pinned installation and receives a scoped PAT-shaped token", async t => {
  const f = executionFixture();
  t.after(f.cleanup);
  const config = { ...f.config, harness: "codex" as const, codexModelApiBase: "http://catman:9787", codexAccountApiBase: "https://catman:9788" };
  const previous = process.env.CATMAN_CODEX_PAT;
  process.env.CATMAN_CODEX_PAT = "at-control-plane-only";
  t.after(() => {
    if (previous === undefined) delete process.env.CATMAN_CODEX_PAT;
    else process.env.CATMAN_CODEX_PAT = previous;
  });
  const installation = join(codexInstall(config.mainDataDir), "node_modules", ".bin");
  mkdirSync(installation, { recursive: true });
  for (const file of ["codex", "codex-acp"]) writeFileSync(join(installation, file), "#!/bin/sh\n", { mode: 0o700 });
  const runtimes = new RuntimeManager(config, f.contexts, f.options);
  t.after(() => runtimes.close());
  const context = f.contexts.chat("codex-owner");
  const runtime = await runtimes.ensure(context);
  const instance = f.calls.find(call => call.args[0] === "run");
  assert.ok(instance);
  assert.equal(runtime.harness, "codex");
  assert.ok(instance.args.some(arg => arg.endsWith("dst=/runtime/harness/codex,readonly")));
  assert.ok(instance.args.some(arg => arg.endsWith("dst=/runtime/harness/codex-ca.pem,readonly")));
  assert.ok(instance.args.every(arg => !arg.includes("ca.key")));
  assert.equal(instance.env?.CATMAN_CODEX_PAT, undefined);
  const codexHome = join(f.contexts.paths(context).sdk, ".codex");
  assert.ok(instance.args.some(arg => arg.endsWith(`dst=${codexHome}/config.toml,readonly`)));
  const projection = new ExecutionArtifacts(config.dataDir).projection(context.id, runtime.container.slice(-16));
  assert.equal(readFileSync(join(projection, "codex-config.toml"), "utf8"), codexConfig(config.codexAccountApiBase, config.codexModelApiBase));
  assert.match(readFileSync(join(projection, "codex-config.toml"), "utf8"), /\/api\/runtime\/codex-pat\/model\/backend-api\/codex/);
  assert.match(readFileSync(runtimes.wrapper(context, runtime), "utf8"), /codex-acp/);
  const env = codexEnvironment(config.codexAccountApiBase, runtime.token, codexHome, "/runtime/harness/codex");
  assert.equal(env.CODEX_ACCESS_TOKEN, `at-${runtime.token}`);
  assert.equal(env.CODEX_HOME, codexHome);
  assert.equal(env.CODEX_CONFIG, undefined);
  const selected = codexHarness.sessionEnv(config.codexAccountApiBase, runtime.token, f.contexts.paths(context), "example-model");
  assert.deepEqual(JSON.parse(selected.CODEX_CONFIG!), { model: "example-model" });
  assert.ok(!JSON.stringify(env).includes(process.env.CATMAN_CODEX_PAT));
  f.contexts.started(context.id, context.sdkSessionId, "codex");
  const stored = JSON.parse(readFileSync(join(config.dataDir, "execution", "contexts.json"), "utf8"));
  assert.equal(stored.contexts[0].harness, "acp");
  assert.equal(new ContextStore(config.dataDir).get(context.id)?.harness, "codex");
});

const testInstall = process.env.CATMAN_CODEX_TEST_INSTALL;
test("native Codex PAT proxy delivers chat and cron instruction layers", { skip: !testInstall, timeout: 90_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "catman-codex-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const persona of ["primary", "rescue"] as const) {
    await checkCodexInstructions(join(root, persona), persona, 40_000, testInstall!);
  }
});

test("native Codex resumes the same session with its selected model and a new broker capability", { skip: !testInstall, timeout: 45_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "catman-codex-resume-"));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const requests: string[] = [];
  const selected = "gpt-6.2-astra";
  const upstream = startCodexProbeUpstream(request => requests.push(JSON.stringify(request)), [CODEX_PROBE_MODEL, selected]);
  try {
    const base = await listen(upstream);
    let sessionId: string | undefined;
    for (const marker of ["codex first turn marker", "codex resumed turn marker"]) {
      await withLocalCodex(testInstall!, join(root, "sdk", ".codex"), {
        model: selected, pat: () => CODEX_PROBE_PAT, upstream: { auth: base + "/auth", account: base + "/account", model: base + "/model" },
      }, async spawn => {
        const session = new AcpSession(() => spawn(cwd), {
          cwd, resumeSessionId: sessionId, model: selected,
          onClose: () => {}, stopAgent: async () => {},
        });
        try {
          const notices: string[] = [];
          const reply = await session.run({
            prompt: marker, attachments: [], signal: AbortSignal.timeout(20_000),
            onNotice: notice => notices.push(notice),
          });
          assert.equal(JSON.parse(requests.at(-1)!).model, selected);
          assert.doesNotMatch(notices.join("\n"), /recorded with model.*resuming with/i);
          assert.equal(reply.text, "ok");
          if (sessionId) assert.equal(reply.sessionId, sessionId);
          sessionId = reply.sessionId;
        } finally { session.close(); }
      });
    }
    assert.ok(sessionId);
    assert.ok(requests.some(request => request.includes("codex first turn marker") && request.includes("codex resumed turn marker")));
  } finally {
    await close(upstream);
    rmSync(root, { recursive: true, force: true });
  }
});
