import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { CapabilityBroker } from "../src/core/execution/broker.js";
import { tenantId } from "../src/core/execution/contexts.js";
import { VaultService } from "../src/core/execution/vault.js";
import { VaultStore } from "../src/core/execution/vault-store.js";
import { TurnTokens } from "../src/core/turn-tokens.js";
import { ExecutionApi } from "../src/dashboard/api-execution.js";
import { executionFixture } from "./helpers/execution.js";

const sample = {
  action: "import", access_token: "first-private-token", refresh_token: "refresh-private-token",
  app_id: "sample-client", expires_at: Date.now() + 3600000,
};
const owner = "chat:example:one";
function fixture() {
  const ex = executionFixture();
  const store = new VaultStore(join(ex.root, "store"), join(ex.root, "keys"));
  const service = () => new VaultService({ store, origin: "https://vault.invalid", notify() {} });
  return { ex, store, service };
}

test("个人邮箱独立加密，控制面重启仍能取得凭据，普通绑定不能领取", async () => {
  const { ex, store, service } = fixture(), mail = service().agentMail;
  try {
    const initial = await mail.manage(owner, sample, true, () => {});
    assert.ok("account" in initial);
    const disk = readFileSync(join(ex.root, "store", tenantId(owner), "agentmail", "agentmail.json"), "utf8");
    assert.doesNotMatch(disk + JSON.stringify(initial), /private-token|sample-client/);
    assert.equal(store.metadata(owner, "agentmail"), undefined);
    for (const scope of ["me", "shared"]) assert.throws(() => service().proxyCredential(owner, scope, "agentmail"));
    await assert.rejects(mail.manage(owner, sample, true, () => {}), /不可覆盖/);
    await assert.rejects(mail.manage("another", { ...sample, upstream: "https://example.invalid" }, true, () => {}));
    await assert.rejects(mail.access("another", initial.account, () => {}));
    await assert.rejects(mail.access(owner, initial.account, () => { throw new Error("gone"); }), /gone/);
    const next = service().agentMail;
    assert.equal((await next.access(owner, initial.account, () => {})).value, sample.access_token);
    const logout = { action: "logout", account: initial.account, revision: initial.revision };
    await assert.rejects(next.manage(owner, logout, false, () => {}));
    await next.manage(owner, logout, true, () => {});
    assert.throws(() => next.validate(owner, initial.revision!));
    await next.manage(owner, sample, true, () => {});
    await assert.rejects(next.access(owner, initial.account, () => {}));
  } finally { ex.cleanup(); }
});

test("聊天和 cron 并发只续期一次，保留 app_id，拒绝时不泄露令牌或换账号", async t => {
  const { ex, service } = fixture(), mail = service().agentMail;
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://auth.agent.qq.com/oauth/token");
    assert.equal(init.redirect, "error");
    const form = init.body as URLSearchParams;
    assert.equal(form.get("client_id"), sample.app_id);
    assert.equal(form.get("grant_type"), "refresh_token");
    calls.push(form.get("refresh_token")!);
    return calls.length > 2 ? new Response("private-token", { status: 401 })
      : Response.json({ data: { access_token: "access-" + calls.length, refresh_token: "new-" + calls.length, expires_in: 3600 } });
  });
  try {
    const initial = await mail.manage(owner, { ...sample, expires_at: 1 }, true, () => {});
    assert.ok("account" in initial);
    const [a, b] = await Promise.all([mail.access(owner, initial.account, () => {}), mail.access(owner, initial.account, () => {})]);
    assert.equal(a.value, "access-1");
    assert.deepEqual(b, a);
    const refresh = (revision: string) => mail.manage(owner, { action: "refresh", account: initial.account, revision }, false, () => {});
    const next = await refresh(a.revision);
    assert.deepEqual(await refresh(a.revision), next);
    assert.ok("revision" in next);
    assert.doesNotMatch(JSON.stringify(next), /access-2|new-2/);
    await assert.rejects(refresh(next.revision!), /^Error: 邮箱续期失败/);
    assert.deepEqual(calls, [sample.refresh_token, "new-1", "new-2"]);
    assert.equal((await service().agentMail.access(owner, initial.account, () => {})).value, "access-2");
  } finally { ex.cleanup(); }
});

test("邮箱路由限定实际运行身份、所属用户、请求路径和固定上游", async () => {
  const { ex, service } = fixture();
  const broker = new CapabilityBroker(join(ex.root, "tools.json"), ex.runtimes, () => false);
  let proxied = 0;
  broker.vaultProxy = async (_req, res, url, suffix, secret, trusted, validate) => {
    validate();
    assert.equal(trusted, false);
    assert.equal(suffix, "aliases/test/messages");
    assert.equal(url.search, "?limit=3");
    assert.equal(secret.value, sample.access_token);
    assert.deepEqual(secret.delivery, { kind: "http", upstream: "https://api.agent.qq.com/v1", inject: "bearer" });
    proxied++;
    res.end("{}");
  };
  const api = new ExecutionApi({ ...ex, broker, vault: service(), turns: new TurnTokens(), isAdmin: () => false });
  const server = createServer((req, res) => { void api.handle(req, res, new URL(req.url!, "http://localhost"), false); });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = "http://127.0.0.1:" + addr.port + "/api/runtime/vault/agentmail";
    const chat = (await ex.runtimes.ensure(ex.contexts.chat(owner))).token;
    const cron = (await ex.runtimes.ensure(ex.contexts.cron(owner, "mail"))).token;
    const other = (await ex.runtimes.ensure(ex.contexts.chat("chat:example:two"))).token;
    const call = (token: string, input: unknown) => fetch(base, {
      method: "POST", headers: { "x-catman-runtime": token }, body: JSON.stringify(input),
    });
    assert.equal((await call("invalid", sample)).status, 401);
    assert.equal((await call(cron, sample)).status, 403);
    const result = await call(chat, sample);
    assert.equal(result.status, 200);
    const { account, revision } = await result.json() as { account: string; revision: string };
    assert.deepEqual(await (await call(other, { action: "status" })).json(), { logged_in: false });
    const get = (token: string, suffix = "aliases/test/messages?limit=3") =>
      fetch(base + "/" + suffix, { headers: { "x-catman-runtime": token, "x-agentmail-account": account } });
    assert.equal((await get(other)).status, 409);
    assert.equal((await get(cron, "oauth/token")).status, 404);
    assert.equal((await get(chat, "aliases/a%2Fb/messages")).status, 404);
    const good = await get(cron);
    assert.equal(good.status, 200);
    assert.equal(good.headers.get("x-agentmail-revision"), revision);
    assert.equal(good.headers.get("cache-control"), "no-store");
    assert.equal(proxied, 1);
  } finally { server.closeAllConnections(); server.close(); await broker.close(); ex.cleanup(); }
});
