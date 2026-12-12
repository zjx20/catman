import undici from "undici";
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
  resource: "https://resource.example.org/v1", token_endpoint: "https://auth.example.org/oauth/token",
  client_id: "sample-client", expires_at: Date.now() + 3600000,
};
const owner = "chat:example:one";
function fixture() {
  const ex = executionFixture();
  const store = new VaultStore(join(ex.root, "store"), join(ex.root, "keys"));
  const service = () => new VaultService({ store, origin: "https://vault.invalid", notify() {} });
  return { ex, store, service };
}

test("个人 OAuth 独立加密，控制面重启仍能取得凭据，普通绑定不能领取", async () => {
  const { ex, store, service } = fixture(), oauth = service().oauth;
  try {
    const initial = await oauth.manage(owner, "demo", sample, true, () => {});
    assert.ok("account" in initial);
    const disk = readFileSync(join(ex.root, "store", tenantId(owner), "oauth", "demo.json"), "utf8");
    assert.doesNotMatch(disk + JSON.stringify(initial), /private-token|sample-client/);
    assert.equal(store.metadata(owner, "demo"), undefined);
    for (const scope of ["me", "shared"]) assert.throws(() => service().proxyCredential(owner, scope, "demo"));
    await assert.rejects(oauth.manage(owner, "demo", sample, true, () => {}), /不可覆盖/);
    await assert.rejects(oauth.manage("another", "demo", { ...sample, upstream: "https://example.invalid" }, true, () => {}));
    await assert.rejects(oauth.access("another", "demo", initial.account, () => {}));
    await assert.rejects(oauth.access(owner, "demo", initial.account, () => { throw new Error("gone"); }), /gone/);
    const next = service().oauth;
    assert.equal((await next.access(owner, "demo", initial.account, () => {})).value, sample.access_token);
    const logout = { action: "logout", account: initial.account, revision: initial.revision };
    await assert.rejects(next.manage(owner, "demo", logout, false, () => {}));
    await next.manage(owner, "demo", logout, true, () => {});
    assert.throws(() => next.validate(owner, "demo", initial.revision!));
    await next.manage(owner, "demo", sample, true, () => {});
    await assert.rejects(next.access(owner, "demo", initial.account, () => {}));
  } finally { ex.cleanup(); }
});

test("聊天和 cron 并发只续期一次，保留 client_id，拒绝时不泄露令牌或换账号", async t => {
  const { ex, service } = fixture(), oauth = service().oauth;
  const calls: string[] = [];
  t.mock.method(undici, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://auth.example.org/oauth/token");
    assert.equal(init.redirect, "error");
    const form = init.body as URLSearchParams;
    assert.equal(form.get("client_id"), sample.client_id);
    assert.equal(form.get("grant_type"), "refresh_token");
    calls.push(form.get("refresh_token")!);
    return calls.length > 2 ? new Response("private-token", { status: 401 })
      : Response.json({ token_type: "Bearer", access_token: "access-" + calls.length, refresh_token: "new-" + calls.length, expires_in: 3600 });
  });
  try {
    const initial = await oauth.manage(owner, "demo", { ...sample, expires_at: 1 }, true, () => {});
    assert.ok("account" in initial);
    const [a, b] = await Promise.all([oauth.access(owner, "demo", initial.account, () => {}), oauth.access(owner, "demo", initial.account, () => {})]);
    assert.equal(a.value, "access-1");
    assert.deepEqual(b, a);
    const refresh = (revision: string) => oauth.manage(owner, "demo", { action: "refresh", account: initial.account, revision }, false, () => {});
    const next = await refresh(a.revision);
    assert.deepEqual(await refresh(a.revision), next);
    assert.ok("revision" in next);
    assert.doesNotMatch(JSON.stringify(next), /access-2|new-2/);
    await assert.rejects(refresh(next.revision!), /^Error: OAuth 续期失败/);
    assert.deepEqual(calls, [sample.refresh_token, "new-1", "new-2"]);
    assert.equal((await service().oauth.access(owner, "demo", initial.account, () => {})).value, "access-2");
  } finally { ex.cleanup(); }
});

test("OAuth 路由限定实际运行身份、所属用户、请求路径和固定上游", async () => {
  const { ex, service } = fixture();
  const broker = new CapabilityBroker(join(ex.root, "tools.json"), ex.runtimes, () => false);
  let proxied = 0;
  broker.vaultProxy = async (_req, res, url, suffix, secret, trusted, validate) => {
    validate();
    assert.equal(trusted, false);
    assert.equal(suffix, "collection/items");
    assert.equal(url.search, "?limit=3");
    assert.equal(secret.value, sample.access_token);
    assert.deepEqual(secret.delivery, { kind: "http", upstream: "https://resource.example.org/v1", inject: "bearer" });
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
    const base = "http://127.0.0.1:" + addr.port + "/api/runtime/vault/oauth/demo";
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
    const get = (token: string, suffix = "collection/items?limit=3") =>
      fetch(base + "/" + suffix, { headers: { "x-catman-runtime": token, "x-oauth-account": account } });
    assert.equal((await get(other)).status, 409);
    assert.equal((await get(cron, "/outside")).status, 400);
    assert.equal((await get(chat, "collection/a%2Fb/items")).status, 400);
    const good = await get(cron);
    assert.equal(good.status, 200);
    assert.equal(good.headers.get("x-oauth-revision"), revision);
    assert.equal(good.headers.get("cache-control"), "no-store");
    assert.equal(proxied, 1);
  } finally { server.closeAllConnections(); server.close(); await broker.close(); ex.cleanup(); }
});

test("不同提供方的绑定互相隔离，续期未轮换时保留原令牌，允许省略有效期", async t => {
  const { ex, service } = fixture(), oauth = service().oauth;
  const other = { ...sample, client_id: "other+client", token_endpoint: "https://id.example.net/access",
    resource: "https://files.example.net/files", refresh_token: "opaque&+=#", user_agent: "Client/4", expires_at: 0 };
  let count = 0;
  t.mock.method(undici, "fetch", async (url: string, init: RequestInit & { dispatcher?: unknown }) => {
    count++;
    assert.equal(url, other.token_endpoint);
    assert.ok(init.dispatcher);
    assert.equal(new Headers(init.headers).get("user-agent"), other.user_agent);
    assert.equal(init.redirect, "error");
    assert.equal((init.body as URLSearchParams).get("refresh_token"), other.refresh_token);
    assert.equal((init.body as URLSearchParams).get("client_id"), other.client_id);
    return Response.json({ token_type: "bearer", access_token: "new-token" });
  });
  try {
    const a = await oauth.manage(owner, "first", sample, true, () => {});
    const b = await oauth.manage(owner, "files", other, true, () => {});
    assert.ok("account" in a && "account" in b);
    await assert.rejects(oauth.access(owner, "files", a.account, () => {}));
    const secret = await oauth.access(owner, "files", b.account, () => {});
    assert.deepEqual(secret.delivery, { kind: "http", upstream: other.resource, inject: "bearer" });
    assert.equal(secret.value, "new-token");
    const refresh = { action: "refresh", account: b.account, revision: secret.revision };
    await assert.rejects(oauth.manage(owner, "files", { ...refresh, token_endpoint: sample.token_endpoint }, true, () => {}));
    const next = await oauth.manage(owner, "files", refresh, false, () => {});
    assert.ok("expires_at" in next && next.expires_at === null);
    assert.equal((await oauth.access(owner, "first", a.account, () => {})).value, sample.access_token);
    assert.equal(count, 2);
  } finally { ex.cleanup(); }
});

test("OAuth 不接受不安全的端点、任意头或专用令牌响应", async t => {
  const { ex, service } = fixture(), oauth = service().oauth;
  try {
    for (const url of ["http://example.org", "https://127.0.0.1/", "https://[::1]/", "https://user@example.org", "https://example.org/#x"]) {
      for (const field of ["token_endpoint", "resource"]) {
        await assert.rejects(oauth.manage(owner, "demo", { ...sample, [field]: url }, true, () => {}));
      }
    }
    for (const values of [{ headers: { "x-custom": "bad" } }, { user_agent: "custom\r\nheader: value" },
      { access_token: "bad token" }, { resource: "https://example.org/?key=bad" }, { client_secret: "unhandled" }]) {
      await assert.rejects(oauth.manage(owner, "demo", { ...sample, ...values }, true, () => {}));
    }
    const initial = await oauth.manage(owner, "demo", { ...sample, expires_at: 0 }, true, () => {});
    assert.ok("account" in initial);
    const responses = [{ data: { access_token: "x", token_type: "Bearer" } }, { token_type: "custom", access_token: "x" },
      { token_type: "Bearer", access_token: "x", expires_in: -1 }, { token_type: "Bearer", access_token: "x", refresh_token: "" }];
    t.mock.method(undici, "fetch", async () => Response.json(responses.shift()));
    for (let i = responses.length; i > 0; i--) {
      await assert.rejects(oauth.access(owner, "demo", initial.account, () => {}), /OAuth 续期失败/);
      oauth.validate(owner, "demo", initial.revision!);
    }
  } finally { ex.cleanup(); }
});
