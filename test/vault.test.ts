import assert from "node:assert/strict";
import dns from "node:dns";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { writeFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { Decrypter } from "age-encryption";
import { CapabilityBroker } from "../src/core/execution/broker.js";
import { tenantId } from "../src/core/execution/contexts.js";
import { enrollmentArgs, parseVaultArgs, runWithVaultCredentials } from "../src/core/execution/vault-cli.js";
import { VaultMcpSessions } from "../src/core/execution/vault-mcp.js";
import { jsonValues, VaultStore } from "../src/core/execution/vault-store.js";
import { VaultService } from "../src/core/execution/vault.js";
import { TurnTokens } from "../src/core/turn-tokens.js";
import { ExecutionApi } from "../src/dashboard/api-execution.js";
import { createVaultWeb } from "../src/dashboard/vault-web.js";
import { executionFixture } from "./helpers/execution.js";
import { close, listen } from "./helpers/http.js";

const alice = { userKey: "channel-a:account:alice", contextId: "chat-alice" };
const bob = { userKey: "channel-b:account:bob", contextId: "chat-bob" };
const origin = "https://vault.example.invalid";
const first = { kind: "env", envName: "VAULT_TEST_FIRST" } as const;
const second = { kind: "env", envName: "VAULT_TEST_SECOND" } as const;
const use = (credentials: string[] = ["first", "second"]) => ({ authId: "task", credentials });
const ask = (vault: VaultService, credential: string, owner = alice) =>
  vault.ask(owner, { authId: "task", credential }) as { requestId: string; state: string };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vault-test-"));
  const data = join(root, "data"), keys = join(root, "keys");
  const notices: string[] = [];
  let now = 0;
  const store = new VaultStore(data, keys);
  const service = () => new VaultService({ store, origin, now: () => now, notify: (_, text) => notices.push(text) });
  return { root, data, keys, store, notices, service, advance: (ms: number) => { now += ms; }, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("age 密文、在线私钥和用户隔离，重启保留凭据并丢弃审批", async () => {
  const f = fixture();
  try {
    await f.store.save(alice.userKey, "first", first, "first-secret", false);
    await f.store.save(bob.userKey, "first", first, "bob-secret", false);
    const records = join(f.data, tenantId(alice.userKey));
    const raw = readFileSync(join(records, readdirSync(records)[0]!), "utf8");
    assert.ok(!raw.includes("first-secret"));
    const ciphertext = Buffer.from((JSON.parse(raw) as { ciphertext: string }).ciphertext, "base64");
    assert.ok(ciphertext.subarray(0, 22).toString().startsWith("age-encryption.org/v1"));
    const wrong = new Decrypter();
    wrong.addIdentity(readFileSync(join(f.keys, `${tenantId(bob.userKey)}.age-key`), "utf8"));
    await assert.rejects(wrong.decrypt(ciphertext, "text"));
    const rightKey = join(f.keys, `${tenantId(alice.userKey)}.age-key`);
    assert.equal(statSync(rightKey).mode & 0o777, 0o600);
    const vault = f.service();
    const grant = ask(vault, "first");
    assert.throws(() => vault.decide(bob.userKey, grant.requestId, true), /没有可处理/);
    vault.decide(alice.userKey, grant.requestId, true);
    const reopened = f.service();
    assert.throws(() => reopened.status(alice, { authId: "task" }), /不存在或已过期/);
    assert.equal((await f.store.decrypt(alice.userKey, f.store.metadata(alice.userKey, "first")!)).value, "first-secret");
    rmSync(rightKey);
    await assert.rejects(f.store.save(alice.userKey, "first", first, "replacement", true), /私钥缺失/);
  } finally { f.clean(); }
});

test("批量领取原子核销，拒绝跨会话、未批准、重复领取和并发领取", async () => {
  const f = fixture();
  try {
    await f.store.save(alice.userKey, "first", first, "first-value", false);
    await f.store.save(alice.userKey, "second", second, "second-value", false);
    const vault = f.service();
    const a = ask(vault, "first"), b = ask(vault, "second");
    assert.deepEqual(ask(vault, "first"), a);
    assert.equal(f.notices.length, 2);
    assert.match(f.notices[0]!, /VAULT_TEST_FIRST/);
    assert.ok(!f.notices[0]!.includes("first-value"));
    assert.equal(vault.decide(alice.userKey, a.requestId, true).ready, false);
    await assert.rejects(vault.take(alice, use(), () => true), /second 当前状态为 pending/);
    assert.equal(ask(vault, "first").state, "approved");
    assert.equal(vault.decide(alice.userKey, b.requestId, true).ready, true);
    await assert.rejects(vault.take({ ...alice, contextId: "another-chat" }, use(), () => true), /不存在/);
    await assert.rejects(vault.take(alice, use(["first", "first"]), () => true), /重复/);
    await assert.rejects(vault.take(alice, use(), () => false), /已变更/);
    const results = await Promise.allSettled([vault.take(alice, use(), () => true), vault.take(alice, use(), () => true)]);
    const [winner] = results.filter(item => item.status === "fulfilled");
    assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
    assert.deepEqual(winner?.value.map(item => item.value), ["first-value", "second-value"]);
    await assert.rejects(vault.take(alice, use(), () => true), /当前状态为 used/);
  } finally { f.clean(); }
});

test("查询不续期，凭据替换作废旧审批，变量名冲突不消耗授权", async () => {
  const f = fixture();
  try {
    await f.store.save(alice.userKey, "first", first, "old", false);
    await f.store.save(alice.userKey, "second", first, "other", false);
    const vault = f.service();
    const a = ask(vault, "first"), b = ask(vault, "second");
    vault.decide(alice.userKey, a.requestId, true); vault.decide(alice.userKey, b.requestId, true);
    await assert.rejects(vault.take(alice, use(), () => true), /同一个环境变量/);
    assert.equal(ask(vault, "second").state, "approved");
    await f.store.save(alice.userKey, "first", second, "new", true);
    await assert.rejects(vault.take(alice, use(), () => true), /凭据已变更/);
    const newer = ask(vault, "first");
    assert.notEqual(newer.requestId, a.requestId);
    assert.throws(() => vault.decide(alice.userKey, a.requestId, true), /没有可处理/);
    assert.equal(vault.decide(alice.userKey, newer.requestId, false).state, "denied");
    f.advance(599_999);
    assert.ok(vault.status(alice, { authId: "task" }));
    f.advance(1);
    assert.throws(() => vault.status(alice, { authId: "task" }), /已过期/);
  } finally { f.clean(); }
});

test("申请可覆盖环境变量名，审批冻结参数和交付种类", async () => {
  const f = fixture();
  try {
    await f.store.save(alice.userKey, "first", first, "value", false);
    const vault = f.service();
    assert.throws(() => vault.ask(alice, { authId: "task", credential: "first", kind: "ssh" }), /与凭据登记/);
    const grant = vault.ask(alice, { authId: "task", credential: "first", kind: "env", envName: "OVERRIDE_TOKEN" }) as { requestId: string };
    assert.match(f.notices[0]!, /OVERRIDE_TOKEN/);
    assert.throws(() => ask(vault, "first"), /参数已固定/);
    vault.decide(alice.userKey, grant.requestId, true);
    const [credential] = await vault.take(alice, use(["first"]), () => true);
    assert.deepEqual(credential?.delivery, { kind: "env", envName: "OVERRIDE_TOKEN" });
  } finally { f.clean(); }
});

test("录入页 GET 不核销，表单限制源，成功提交只可一次", async () => {
  const f = fixture();
  const v = f.service();
  const server = createVaultWeb(v);
  const url = await listen(server);
  try {
    const token = new URL(v.entryLink(alice.userKey)).hash.slice(1);
    const get = await fetch(`${url}/vault/enroll#${token}`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("cache-control"), "no-store");
    assert.equal(get.headers.get("referrer-policy"), "no-referrer");
    assert.match(await get.text(), /加密保存/);
    const value = "synthetic-web-secret";
    const send = (data: object, from = origin) => fetch(`${url}/vault/enroll`, {
      method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(data),
    });
    const form = { token, name: "first", kind: "env", envName: first.envName, value };
    assert.equal((await send(form, "https://preview.example.invalid")).status, 403);
    const bad = await send({ ...form, envName: "CATMAN_RUNTIME_TOKEN" });
    assert.equal(bad.status, 400);
    assert.ok(!(await bad.text()).includes(value));
    const enrolled = await send(form);
    assert.equal(enrolled.status, 201);
    assert.deepEqual(await enrolled.json(), { name: "first", delivery: first });
    assert.equal((await send(form)).status, 404);
    const expired = new URL(v.entryLink(alice.userKey)).hash.slice(1);
    f.advance(300_000);
    assert.equal((await send({ ...form, token: expired })).status, 404);
    assert.equal((await fetch(`${url}/api/runtime/vault/use`)).status, 404);
    assert.ok(!f.store.metadata(bob.userKey, "first"));
  } finally { await close(server); f.clean(); }
});

function prefilledLink(notice: string) {
  const link = new URL(notice.match(/\[打开录入页\]\(([^)]+)\)/)![1]!);
  assert.equal(link.origin + link.pathname, origin + "/vault/enroll");
  assert.equal(link.search, "");
  assert.match(link.hash, /^#prefill\/[\w-]{32}$/);
  return { hash: link.hash, token: link.hash.split("/")[1]! };
}

test("聊天 CLI 预填 HTTP 后仅向本人发链接，录入页展示固定配置并只提交密钥", async () => {
  const f = fixture(), execution = executionFixture();
  const isAdmin = (owner: string) => owner === alice.userKey;
  const vault = new VaultService({ store: f.store, origin, notify() {}, isAdmin,
    notifyEnrollment: async (owner, text) => { assert.equal(owner, alice.userKey); f.notices.push(text); } });
  const broker = new CapabilityBroker(join(f.root, "tools.json"), execution.runtimes, isAdmin);
  const api = new ExecutionApi({ ...execution, vault, broker, turns: new TurnTokens(), isAdmin });
  const control = createServer((req, res) => { void api.handle(req, res, new URL(req.url!, "http://localhost"), false); });
  const web = createVaultWeb(vault);
  const base = await listen(control), url = await listen(web);
  try {
    const chat = await execution.runtimes.ensure(execution.contexts.chat(alice.userKey));
    const cron = await execution.runtimes.ensure(execution.contexts.cron(alice.userKey, "daily"));
    const upstream = "https://api.example.invalid/v4/accounts/test";
    const cli = (runtimeToken: string, ...args: string[]) => promisify(execFile)(process.execPath,
      ["--import", "tsx", "src/core/execution/vault-cli.ts", "enroll", "http", "shared/cf", upstream, ...args],
      { env: { PATH: process.env.PATH, CATMAN_API_BASE: base, CATMAN_RUNTIME_TOKEN: runtimeToken } });
    await assert.rejects(cli(cron.token), /本人聊天/);
    await assert.rejects(cli(chat.token, "bearer", "extra"), /catman-vault enroll/);
    assert.equal(f.notices.length, 0);
    const { stdout, stderr } = await cli(chat.token);
    assert.deepEqual(JSON.parse(stdout), { sent: true });
    assert.equal(stderr, "");
    const { hash, token } = prefilledLink(f.notices[0]!);
    const value = "synthetic-browser-secret";
    const post = (data: object, from = origin) => fetch(url + "/vault/enroll", {
      method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(data),
    });
    assert.equal((await post({ token, preview: true }, "https://other.invalid")).status, 403);
    assert.equal((await post({ token, value, upstream: "https://other.invalid" })).status, 400);
    const script = await fetch(url + "/vault/enroll.js").then(response => response.text());
    const rows: string[] = [], requests: unknown[] = [];
    let submit!: () => Promise<void>;
    const form = {
      hidden: true, reset() {},
      addEventListener(_: string, fn: (ev: { preventDefault(): void }) => Promise<void>) {
        submit = () => fn({ preventDefault() {} });
      },
    };
    const nodes: Record<string, object> = {
      enroll: form, kind: { value: "ssh", addEventListener() {} }, replace: { checked: true },
      summary: { append: (...parts: { textContent: string }[]) => rows.push(...parts.map(p => p.textContent)) },
    };
    await runInNewContext(script, {
      document: { getElementById: (id: string) => (nodes[id] ??= {}), createElement: () => ({}) },
      history: { replaceState() {} }, location: { hash, pathname: "/vault/enroll" },
      fetch: (path: string, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)));
        return fetch(url + path, { ...init, headers: { ...init.headers, origin } });
      },
    });
    assert.equal(form.hidden, false);
    assert.ok(rows.includes("shared/cf") && rows.includes(upstream) && rows.includes("Authorization: Bearer"));
    assert.match(rows.join(" "), /全局共享/);
    for (const id of ["details", "http-config", "release-row", "replace-row"]) assert.deepEqual(nodes[id], { hidden: true });
    assert.deepEqual(nodes["http-fields"], { hidden: false });
    Object.assign(nodes["http-value"]!, { value });
    await submit();
    assert.deepEqual(requests, [{ token, preview: true }, { token, value }]);
    assert.equal(form.hidden, true);
    assert.equal((await vault.proxyCredential(bob.userKey, "shared", "cf").decrypt()).value, value);
    assert.equal((await post({ token, preview: true })).status, 404);
    assert.equal((await post({ token, value })).status, 404);
    assert.ok(!f.notices.join("").includes(value));
    await cli(chat.token, "json-proxy", "secret");
    const preset = prefilledLink(f.notices.at(-1)!);
    const config = vault.preview({ token: preset.token, preview: true });
    assert.deepEqual(config, { kind: "http", scope: "shared", name: "cf", upstream, inject: "json-proxy", field: "secret" });
    assert.match(script, /固定地址 POST 经出口代理注入 JSON 字段/);
    await cli(chat.token, "json-proxy", "appid", "secret");
    const pair = prefilledLink(f.notices.at(-1)!);
    assert.deepEqual(vault.preview({token:pair.token}), { kind:"http", scope:"shared", name:"cf", upstream, inject:"json-proxy",
      fields:[{name:"appid"},{name:"secret"}] });
  } finally { await close(control); await close(web); await broker.close(); execution.cleanup(); f.clean(); }
});

test("预填拒绝密钥、覆盖指令及越权绑定，发送失败或过期作废，保存前重新检查权限", async () => {
  const f = fixture();
  let now = 0, admin = false, fail = false;
  const vault = new VaultService({ store: f.store, origin, now: () => now, notify() {}, isAdmin: () => admin,
    notifyEnrollment: async (_, text) => { f.notices.push(text); if (fail) throw new Error("offline"); } });
  const send = (options: object) => vault.sendPrefilledLink(alice.userKey, options);
  const latest = () => prefilledLink(f.notices.at(-1)!).token;
  const http = { kind: "http", name: "demo", upstream: "https://example.invalid/v1", inject: "header", field: "X-API-Key" };
  try {
    for (const invalid of [{ value: "secret" }, { replace: true }, { purpose: "release" }, { scope: "shared" },
      { userKey: bob.userKey }, { upstream: "https://example.invalid/?token=secret" }, { upstream: "http://localhost" },
      { field: "Host" }]) await assert.rejects(send({ ...http, ...invalid }));
    await assert.rejects(send({ kind: "env", name: "test", envName: "CATMAN_RUNTIME_TOKEN" }));
    assert.equal(f.notices.length, 0);
    fail = true;
    await assert.rejects(send(http), /发送失败/);
    assert.throws(() => vault.preview({ token: latest() }), /失效/);
    fail = false;
    await send(http);
    const token = latest();
    assert.deepEqual(vault.preview({ token }), { ...http, scope: "me", field: "x-api-key" });
    now += 300_000;
    assert.throws(() => vault.preview({ token }), /失效/);
    await assert.rejects(vault.enroll({ token, value: "test" }), /失效/);
    admin = true;
    await send({ ...http, scope: "shared" });
    admin = false;
    assert.throws(() => vault.preview({ token: latest() }), /仅管理员/);
    await assert.rejects(vault.enroll({ token: latest(), value: "test" }), /仅管理员/);
  } finally { f.clean(); }
});

test("环境变量及 SSH 预填保留个人用途，替换同名凭据仍需用户明确选择", async () => {
  const f = fixture();
  const vault = new VaultService({ store: f.store, origin, notify() {},
    notifyEnrollment: async (_, text) => { f.notices.push(text); } });
  try {
    await f.store.save(alice.userKey, "first", first, "old", false);
    await vault.sendPrefilledLink(alice.userKey, { name: "first", ...first });
    const { token } = prefilledLink(f.notices[0]!);
    assert.equal(vault.preview({ token }).kind, "env");
    await assert.rejects(vault.enroll({ token, value: "new" }), /明确选择替换/);
    assert.equal((await f.store.decrypt(alice.userKey, f.store.metadata(alice.userKey, "first")!)).value, "old");
    assert.deepEqual(await vault.enroll({ token, value: "new", replace: true }), { name: "first", delivery: first });
    await vault.sendPrefilledLink(alice.userKey, { name: "github", kind: "ssh" });
    const ssh = { token: prefilledLink(f.notices.at(-1)!).token, value: "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n" };
    await assert.rejects(vault.enroll({ ...ssh, purpose: "release" }), /参数无效/);
    assert.deepEqual(await vault.enroll(ssh), { name: "github", delivery: { kind: "ssh" } });
  } finally { f.clean(); }
});

test("SSH 表单支持粘贴或上传，空值、双份输入和超长粘贴不会提交", async () => {
  const f = fixture(), vault = f.service(), server = createVaultWeb(vault);
  const url = await listen(server);
  try {
    const [page, script] = await Promise.all([
      fetch(`${url}/vault/enroll`).then(response => response.text()),
      fetch(`${url}/vault/enroll.js`).then(response => response.text()),
    ]);
    assert.match(page, /<textarea id="ssh-value".*spellcheck="false"/);
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n";
    for (const usePaste of [true, false]) {
      const name = usePaste ? "pasted" : "uploaded";
      const token = new URL(vault.entryLink(alice.userKey)).hash;
      let submit: (() => Promise<void>) | undefined;
      const form = {
        hidden: false,
        addEventListener: (_: string, action: (event: { preventDefault(): void }) => Promise<void>) => {
          submit = () => action({ preventDefault() {} });
        },
        reset: () => { pasted.value = ""; input.files = []; },
      };
      const pasted = { value: "" };
      const input = { files: [] as { text(): Promise<string>; size: number }[] };
      const result = { textContent: "" };
      const file = { text: async () => key, size: Buffer.byteLength(key) };
      const nodes: Record<string, object> = {
        enroll: form, submit: {}, result, kind: { value: "ssh", addEventListener() {} },
        "ssh-file": input, "ssh-value": pasted, alias: { value: name },
      };
      let requests = 0;
      runInNewContext(script, {
        document: { getElementById: (id: string) => (nodes[id] ??= {}) },
        history: { replaceState() {} }, location: { hash: token, pathname: "/vault/enroll" },
        TextEncoder,
        fetch: (path: string, init: RequestInit) => {
          requests++;
          return fetch(url + path, { ...init, headers: { ...init.headers, origin } });
        },
      });
      assert.ok(submit);
      if (usePaste) {
        await submit();
        assert.match(result.textContent, /请粘贴/);
        pasted.value = "钥".repeat(20_000);
        await submit();
        assert.match(result.textContent, /32 KiB/);
        pasted.value = key;
        input.files = [file];
        await submit();
        assert.match(result.textContent, /两者选一/);
        assert.equal(requests, 0);
        input.files = [];
      } else input.files = [file];

      await submit();
      assert.equal(requests, 1);
      assert.match(result.textContent, /已加密保存/);
      assert.doesNotMatch(result.textContent, /fixture/);
      assert.ok(form.hidden);
      assert.equal(pasted.value, "");
      assert.equal(input.files.length, 0);
      const metadata = f.store.metadata(alice.userKey, name);
      assert.ok(metadata);
      assert.equal((await f.store.decrypt(alice.userKey, metadata)).value, key);
    }
  } finally { await close(server); f.clean(); }
});

test("SSH 目标只允许本人录入，默认严格核对 SHA256，发布凭据与其他交付方式隔离", async t => {
  const f = fixture();
  t.after(f.clean);
  const vault = new VaultService({ store: f.store, origin, notify() {}, mayEnrollRelease: () => true });
  const token = new URL(vault.entryLink(alice.userKey)).hash.slice(1);
  const target = { host: "2001:db8::1", user: "opc", fingerprint: "SHA256:" + "A".repeat(43) };
  const input = { token, name: "tokyo", kind: "ssh", target, value: "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n" };
  for (const bad of [
    { host: "-oProxyCommand=evil" }, { host: "host,other" }, { host: "10.0.0.1/24" }, { host: "host\n" },
    { host: "user@host" }, { host: "a:22" }, { host: "" }, { user: "-l" }, { user: "user\n" },
    { port: 0 }, { port: 65536 }, { port: 22.5 }, { port: "22" }, { fingerprint: "" }, { fingerprint: "MD5:x" },
    { fingerprint: undefined }, { trustAlways: true }, { fingerprint: undefined, trustAlways: "true" }, { extra: true },
  ]) await assert.rejects(vault.enroll({ ...input, target: { ...target, ...bad } }));
  await assert.rejects(vault.sendPrefilledLink(alice.userKey, { name: "tokyo", kind: "ssh", target }), /参数无效/);
  await assert.rejects(vault.enroll({ ...input, kind: "env", envName: "TOKEN" }), /普通 SSH/);
  await assert.rejects(vault.enroll({ ...input, purpose: "release" }), /普通 SSH/);
  await assert.rejects(vault.enroll({ ...input, value: "", replace: true }), /没有可沿用/);
  const saved = await vault.enroll(input);
  assert.deepEqual(saved.delivery, { kind: "ssh", target: { ...target, port: 22 } });
  const grant = ask(vault, "tokyo");
  await vault.enroll({ ...input, token: new URL(vault.entryLink(alice.userKey)).hash.slice(1), replace: true,
    value: "", target: { host: "changed.example.org", user: "opc", trustAlways: true } });
  assert.throws(() => vault.decide(alice.userKey, grant.requestId, true), /已变更/);
});

test("SSH 预填页可补录同名私钥的登录信息，始终信任须主动选择，审批展示目标与校验方式", async t => {
  const f = fixture();
  const vault = new VaultService({ store: f.store, origin, notify: (_, text) => f.notices.push(text),
    notifyEnrollment: async (_, text) => { f.notices.push(text); } });
  const server = createVaultWeb(vault);
  const url = await listen(server);
  t.after(async () => { await close(server); f.clean(); });
  const page = await fetch(url + "/vault/enroll").then(res => res.text());
  assert.match(page, /ssh-keygen -E sha256 -lf \/etc\/ssh\/ssh_host_ed25519_key.pub/);
  assert.match(page, /即使主机密钥改变/);
  const script = await fetch(url + "/vault/enroll.js").then(res => res.text());
  const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n";
  const name = "tokyo";
  await f.store.save(alice.userKey, name, { kind: "ssh" }, key, false);
  const fingerprint = "SHA256:" + "A".repeat(43);
  for (const trust of [false, true]) {
    await vault.sendPrefilledLink(alice.userKey, { name, kind: "ssh" });
    const { hash } = prefilledLink(f.notices.at(-1)!);
    let submit!: () => Promise<void>;
    const login = { checked: false, onchange() {} }, always = { checked: true, onchange() {} };
    const replace = { checked: false }, form = { hidden: true, reset() {},
      addEventListener(_: string, fn: (e: { preventDefault(): void }) => Promise<void>) {
        submit = () => fn({ preventDefault() {} });
      } };
    const nodes: Record<string, object> = {
      enroll: form, replace, kind: { value: "ssh", addEventListener() {} }, summary: { append() {} },
      "ssh-login": login, "ssh-trust": always, "ssh-host": { value: "tokyo.example.org" }, "ssh-user": { value: "opc" },
      "ssh-port": { value: "2222" }, "ssh-fingerprint": { value: fingerprint }, "ssh-value": { value: "" }, "ssh-file": { files: [] },
    };
    await runInNewContext(script, {
      document: { getElementById: (id: string) => (nodes[id] ??= {}), createElement: () => ({}) },
      history: { replaceState() {} }, location: { hash, pathname: "/vault/enroll" }, TextEncoder,
      fetch: (path: string, init: RequestInit) => fetch(url + path, { ...init, headers: { ...init.headers, origin } }),
    });
    assert.equal(form.hidden, false);
    login.checked = true;
    login.onchange();
    assert.equal(always.checked, false);
    assert.equal(Reflect.get(nodes["ssh-fingerprint"]!, "required"), true);
    always.checked = trust;
    always.onchange();
    assert.equal(Reflect.get(nodes["ssh-warning"]!, "hidden"), !trust);
    assert.equal(Reflect.get(nodes["ssh-fingerprint"]!, "disabled"), trust);
    replace.checked = true;
    await submit();
    assert.equal(form.hidden, true);
    const restored = f.service();
    const grant = ask(restored, name);
    assert.equal(Reflect.get(grant, "sshConfigured"), true);
    assert.doesNotMatch(JSON.stringify(restored.status(alice, { authId: "task" })), /tokyo.example.org/);
    const approval = f.notices.at(-1)!;
    assert.match(approval, /opc@tokyo.example.org:2222/);
    assert.match(approval, trust ? /始终信任/ : /校验指纹/);
    assert.match(approval, /use/);
    assert.doesNotMatch(f.notices.join(""), /fixture/);
    restored.decide(alice.userKey, grant.requestId, true);
    const [secret] = await restored.take(alice, { ...use([name]), ssh: true }, () => true);
    assert.equal(secret?.value, key);
    assert.deepEqual(secret?.delivery, { kind: "ssh", target: { host: "tokyo.example.org", user: "opc", port: 2222,
      ...(trust ? { trustAlways: true } : { fingerprint }) } });
    await assert.rejects(restored.take(alice, use([name]), () => true), /used/);
  }
});

test("ssh 子命令复用一次性授权，校验通过才执行，配置目标后仍可用 use 启动纯 agent", async t => {
  const f = fixture(), vault = f.service();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.equal(req.url, "/api/runtime/vault/use");
    res.end(JSON.stringify(await vault.take(alice, JSON.parse(body), () => true)));
  });
  const url = await listen(server);
  t.after(async () => { await close(server); f.clean(); });
  const key = join(f.root, "client");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  const privateKey = readFileSync(key, "utf8");
  const publicKey = readFileSync(key + ".pub", "utf8").split(" ").slice(0, 2).join(" ");
  const fingerprint = execFileSync("ssh-keygen", ["-lf", key + ".pub"], { encoding: "utf8" }).split(" ")[1]!;
  const name = "tokyo";
  await f.store.save(alice.userKey, name, { kind: "ssh" }, privateKey, false);
  const approve = () => vault.decide(alice.userKey, ask(vault, name).requestId, true);
  approve();
  await assert.rejects(vault.take(alice, { ...use([name]), ssh: true }, () => true), /服务器信息/);
  assert.equal(ask(vault, name).state, "approved");
  assert.throws(() => parseVaultArgs(["ssh", "--auth-id", "task"]), /catman-vault/);
  const base = { host: "host.example.org", user: "opc", port: 2222 };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["--import", "tsx", "src/core/execution/vault-cli.ts", ...args],
    { env: { PATH: f.root + ":" + process.env.PATH, CATMAN_RUNTIME_TOKEN: "test", CATMAN_API_BASE: url } });
  const ssh = () => cli("ssh", "--auth-id", "task", name, "df -h && echo ok");
  writeFileSync(join(f.root, "ssh-keyscan"), `#!/bin/sh
set -eu
test "$*" = "-T 5 -p 2222 -t ed25519,ecdsa,rsa host.example.org"
echo "other ssh-ed25519 AAAA"
echo "host ${publicKey}"
`, { mode: 0o700 });
  writeFileSync(join(f.root, "ssh"), `#!/bin/sh
set -eu
ssh-add -l >/dev/null
printf '%s\\n' "$SSH_AUTH_SOCK" "$@"
for arg do
  case "$arg" in
    UserKnownHostsFile=*) cat "\${arg#*=}" ;;
  esac
done
`, { mode: 0o700 });
  await f.store.save(alice.userKey, name, { kind: "ssh", target: { ...base, fingerprint } }, "", true);
  approve();
  const { stdout } = await ssh();
  assert.match(stdout, /StrictHostKeyChecking=yes/);
  assert.match(stdout, /ForwardAgent=no/);
  assert.match(stdout, /-p\n2222\n-l\nopc\n--\nhost.example.org\ndf -h && echo ok\n/);
  assert.ok(stdout.endsWith("catman-vault-target " + publicKey + "\n"));
  assert.doesNotMatch(stdout, /other ssh-ed25519|PRIVATE KEY/);
  assert.throws(() => statSync(stdout.split("\n")[0]!), /ENOENT/);
  assert.throws(() => statSync(stdout.match(/UserKnownHostsFile=(.*)/)![1]!), /ENOENT/);
  assert.equal(ask(vault, name).state, "used");
  await f.store.save(alice.userKey, name, { kind: "ssh", target: { ...base, fingerprint: "SHA256:" + "A".repeat(43) } }, "", true);
  approve();
  await assert.rejects(ssh(), /指纹不匹配/);
  assert.equal(ask(vault, name).state, "used");
  writeFileSync(join(f.root, "ssh-keyscan"), "#!/bin/sh\nexit 1\n");
  await f.store.save(alice.userKey, name, { kind: "ssh", target: { ...base, trustAlways: true } }, "", true);
  approve();
  const trusted = await ssh();
  assert.match(trusted.stderr, /未校验/);
  assert.match(trusted.stdout, /StrictHostKeyChecking=no/);
  assert.match(trusted.stdout, /UserKnownHostsFile=\/dev\/null/);
  const another = vault.ask(alice, { authId: "use-again", credential: name }) as { requestId: string };
  vault.decide(alice.userKey, another.requestId, true);
  const fallback = await cli("use", "--auth-id", "use-again", "--credential", name, "--", "ssh-add", "-l");
  assert.ok(fallback.stdout.includes(fingerprint));
  assert.equal(fallback.stderr, "");
});

test("实际 CLI 经受限运行身份领取两份凭据，使用临时 SSH agent 并保留命令退出码", async () => {
  const f = fixture(), execution = executionFixture();
  const vault = f.service();
  const isAdmin = () => false;
  const broker = new CapabilityBroker(join(f.root, "tools.json"), execution.runtimes, isAdmin);
  const api = new ExecutionApi({ config: execution.config, contexts: execution.contexts, runtimes: execution.runtimes, broker, turns: new TurnTokens(), isAdmin, vault });
  const server = createServer((req, res) => { void api.handle(req, res, new URL(req.url!, "http://localhost"), false); });
  const url = await listen(server);
  try {
    const context = execution.contexts.chat(alice.userKey);
    const runtime = await execution.runtimes.ensure(context);
    const key = join(f.root, "synthetic-ssh-key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    await f.store.save(alice.userKey, "first", { kind: "ssh" }, readFileSync(key, "utf8"), false);
    await f.store.save(alice.userKey, "second", second, "synthetic-token", false);
    const request = (path: string, token?: string) => fetch(`${url}/api/runtime/vault/${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...(token ? { "X-Catman-Runtime": token } : {}) },
      body: JSON.stringify({ authId: "task" }),
    });
    assert.equal((await request("status")).status, 401);
    assert.equal((await request("approve", runtime.token)).status, 404);
    const scope = { userKey: alice.userKey, contextId: context.id };
    for (const name of ["first", "second"]) vault.decide(alice.userKey, ask(vault, name, scope).requestId, true);
    const argv = ["use", "--auth-id", "task", "--credential", "first", "--credential", "second", "--", process.execPath, "-e", `
      const cp = require("node:child_process");
      const signature = cp.execFileSync("ssh-keygen", ["-Y", "sign", "-f", process.argv[1], "-n", "git"], { input: "vault-test-payload" });
      if (!signature.toString().includes("SSH SIGNATURE") || process.env.VAULT_TEST_SECOND !== "synthetic-token" || process.env.CATMAN_RUNTIME_TOKEN) process.exit(90);
      console.log(process.env.SSH_AUTH_SOCK);
      process.exit(23);
    `, `${key}.pub`];
    rmSync(key);
    const cli = spawn(process.execPath, ["--import", "tsx", "src/core/execution/vault-cli.ts", ...argv], {
      env: { ...process.env, CATMAN_API_BASE: url, CATMAN_RUNTIME_TOKEN: runtime.token },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "", log = "";
    cli.stdout.on("data", data => { output += data; });
    cli.stderr.on("data", data => { log += data; });
    const [code] = await once(cli, "close");
    assert.equal(code, 23, log);
    assert.match(output.trim(), /catman-vault-.+\/agent$/);
    assert.throws(() => statSync(output.trim()), /ENOENT/);
    assert.ok(!output.includes("synthetic-token"));
    assert.equal(ask(vault, "first", scope).state, "used");
  } finally { await close(server); await broker.close(); execution.cleanup(); f.clean(); }
});

test("CLI 保留字面命令参数，失败的 SSH 准备不执行命令", async () => {
  assert.deepEqual(parseVaultArgs(["use", "--auth-id", "task", "--credential", "first", "--", "script", "value -- x"]).command,
    ["script", "value -- x"]);
  assert.throws(() => parseVaultArgs(["use", "--auth-id", "task", "--credential", "first", "script"]), /catman-vault/);
  await assert.rejects(runWithVaultCredentials([{ name: "bad", revision: "test", delivery: { kind: "ssh" }, value: "invalid" }],
    [process.execPath, "-e", "process.exit(91)"]), /无法加载 SSH 私钥/);
});

test("webgrab 缺少密钥时通过共享保险箱转发 CNB、Cloudflare 和 Jina", async () => {
  const f = fixture(), execution = executionFixture();
  const isAdmin = (user: string) => user === alice.userKey;
  const vault = new VaultService({ store: f.store, origin, notify() {}, isAdmin });
  const broker = new CapabilityBroker(join(f.root, "tools.json"), execution.runtimes, isAdmin);
  const api = new ExecutionApi({ ...execution, vault, broker, turns: new TurnTokens(), isAdmin });
  const requests: { url: string; headers: import("node:http").IncomingHttpHeaders; body: string }[] = [];
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url!, headers: req.headers, body });
    if (req.url === "/jina/") return res.end("article");
    if (req.url?.startsWith("/cf/browser-run/")) { res.writeHead(404); return res.end(); }
    if (req.url?.startsWith("/cf/")) res.setHeader("x-browser-ms-used", "27");
    if (req.method === "GET" && req.url?.endsWith("/archive")) {
      res.writeHead(200, { "x-archive-sha256": "deadbeef", "x-archive-bytes": "7" });
      return res.end("archive");
    }
    res.end('{"success":true,"result":"ok"}');
  });
  let issued = 0;
  const control = createServer((req, res) => {
    if (req.url === "/api/runtime/vault/proxy") issued++;
    void api.handle(req, res, new URL(req.url!, "http://localhost"), false);
  });
  const endpoint = await listen(upstream), base = await listen(control);
  try {
    const runtime = await execution.runtimes.ensure(execution.contexts.chat(bob.userKey));
    const run = (...args: string[]) => promisify(execFile)(process.execPath,
      [join(process.cwd(), "skills/user/webgrab/webgrab.mjs"), ...args], {
        cwd: f.root, env: { PATH: process.env.PATH, CATMAN_API_BASE: base, CATMAN_RUNTIME_TOKEN: runtime.token,
          CNB_BROWSER_URL: "http://127.0.0.1:1", CF_BROWSER_ACCOUNT_ID: "ignored", CNB_BROWSER_TOKEN: " ",
          http_proxy: "http://127.0.0.1:1", NO_PROXY: "" },
      });
    await assert.rejects(run("cnb", "status"), /shared\/cnb.*404/);
    for (const name of ["cnb", "cf", "jina"]) {
      await vault.enroll({ token: new URL(vault.entryLink(alice.userKey)).hash.slice(1),
        kind: "http", scope: "shared", name, upstream: endpoint + "/" + name, inject: "bearer", value: name + "-secret" });
    }
    const target = "https://example.com/path?a=%2F&b=你好#fragment";
    const jina = await run("jina", target);
    assert.match(jina.stdout, /article/);
    const reader = requests.at(-1)!;
    assert.equal(reader.url, "/jina/");
    assert.equal(new URLSearchParams(reader.body).get("url"), target);
    assert.equal(reader.headers["x-engine"], "browser");
    assert.equal(reader.headers["x-no-cache"], "true");
    const cf = await run("cf", "markdown", target);
    assert.match(cf.stderr, /browser-ms-used 27/);
    assert.deepEqual(requests.slice(-2).map(r => r.url), [
      "/cf/browser-run/markdown?browser=kitesurf", "/cf/browser-rendering/markdown?browser=kitesurf",
    ]);
    assert.equal(JSON.parse(requests.at(-1)!.body).url, target);
    const archive = await run("cnb", "profile", "export", "work", "--out", "work.tar.gz");
    assert.match(archive.stderr, /sha256=deadbeef  7 bytes/);
    await run("cnb", "profile", "import", "work", "--in", "work.tar.gz", "--sha256", "deadbeef");
    const upload = requests.at(-1)!;
    assert.equal(upload.url, "/cnb/profiles/work/archive");
    assert.equal(upload.headers["x-archive-sha256"], "deadbeef");
    assert.equal(upload.body, "archive");
    assert.equal(issued, 5, "每条命令只申请一次，包括 CF 路径回退");
    for (const { url, headers } of requests) {
      assert.equal(headers.authorization, "Bearer " + url.split("/")[1] + "-secret");
      assert.equal(headers["x-catman-runtime"], undefined);
    }
    for (const { stdout, stderr } of [jina, cf, archive]) {
      assert.doesNotMatch(stdout + stderr, /-secret|vp1\./);
      assert.ok(!(stdout + stderr).includes(runtime.token));
    }
  } finally { await close(control); await close(upstream); await broker.close(); execution.cleanup(); f.clean(); }
});

test("HTTP 代理范围、SDK 请求头和仅 Base URL 模式，密钥轮换及运行环境回收", async () => {
  const f = fixture(), execution = executionFixture();
  const isAdmin = (owner: string) => owner === alice.userKey;
  const vault = new VaultService({ store: f.store, origin, notify() {}, isAdmin });
  const broker = new CapabilityBroker(join(f.root, "tools.json"), execution.runtimes, isAdmin);
  const api = new ExecutionApi({ ...execution, vault, broker, turns: new TurnTokens(), isAdmin });
  const requests: { url: string; headers: import("node:http").IncomingHttpHeaders; body: string }[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.url?.endsWith("/redirect")) res.writeHead(302, { location: "http://invalid.local/" });
    res.end("ok");
  });
  const apiServer = createServer((req, res) => { void api.handle(req, res, new URL(req.url!, "http://localhost"), false); });
  const endpoint = await listen(upstream), base = await listen(apiServer);
  const enroll = (owner: string, fields: object) => vault.enroll({
    token: new URL(vault.entryLink(owner)).hash.slice(1), kind: "http", name: "images", scope: "shared",
    upstream: endpoint + "/v1", inject: "header", field: "X-Vendor-Key", value: "upstream-secret", ...fields,
  });
  try {
    await assert.rejects(enroll(bob.userKey, {}), /管理员/);
    await assert.rejects(enroll(bob.userKey, { scope: "me", upstream: "https://127.0.0.1" }), /公网/);
    await enroll(alice.userKey, {});
    await enroll(alice.userKey, { scope: "me", value: "personal-secret" });
    assert.throws(() => vault.proxyCredential(bob.userKey, "me", "images"), /没有/);
    assert.throws(() => vault.ask(alice, { authId: "test", credential: "images" }), /没有/);

    const owner = await execution.runtimes.ensure(execution.contexts.chat(alice.userKey));
    const personal = await fetch(base + "/api/runtime/vault/proxy", { method: "POST",
      headers: { "X-Catman-Runtime": owner.token }, body: JSON.stringify({ scope: "me", name: "images" }) });
    const personalConfig = await personal.json() as { ticket: string; path: string };
    assert.equal((await fetch(base + personalConfig.path + "list", { headers: { authorization: "Bearer " + personalConfig.ticket } })).status, 200);
    assert.equal(requests.at(-1)?.headers["x-vendor-key"], "personal-secret");
    const runtime = await execution.runtimes.ensure(execution.contexts.chat(bob.userKey));
    const issue = (scope: string) => fetch(base + "/api/runtime/vault/proxy", { method: "POST",
      headers: { "X-Catman-Runtime": runtime.token }, body: JSON.stringify({ scope, name: "images" }) });
    assert.equal((await issue("me")).status, 404);
    const issued = await issue("shared");
    assert.equal(issued.status, 200);
    const { ticket, path } = await issued.json() as { ticket: string; path: string };
    const call = (suffix: string, headers: Record<string, string>) => fetch(base + path + suffix, { method: "POST", headers, body: "payload" });
    assert.equal((await call("draw", { "X-Vendor-Key": ticket })).status, 200);
    assert.equal(requests.at(-1)?.headers["x-vendor-key"], "upstream-secret");
    for (const urlOnly of [false, true]) {
      const program = `const r = await fetch(new URL("draw?size=2", process.env.IMAGE_URL), {
        method: "POST", headers: process.env.IMAGE_KEY ? { Authorization: "Bearer "+process.env.IMAGE_KEY } : {},
        body:"image-body" }); console.log(await r.text()); process.exitCode=r.ok && !process.env.CATMAN_RUNTIME_TOKEN ? 0 : 1`;
      const cli = spawn(process.execPath, ["--import", "tsx", "src/core/execution/vault-cli.ts",
        "proxy", "shared/images", "--base-url-env", "IMAGE_URL", ...(urlOnly ? [] : ["--api-key-env", "IMAGE_KEY"]),
        "--", process.execPath, "--input-type=module", "-e", program], {
        env: { ...process.env, CATMAN_API_BASE: base, CATMAN_RUNTIME_TOKEN: runtime.token }, stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "", err = ""; cli.stdout.on("data", c => { out += c; }); cli.stderr.on("data", c => { err += c; });
      assert.equal((await once(cli, "close"))[0], 0, err);
      assert.equal(out.trim(), "ok");
      const received = requests.at(-1)!;
      assert.equal(received.url, "/v1/draw?size=2");
      assert.equal(received.body, "image-body");
      assert.equal(received.headers["x-vendor-key"], "upstream-secret");
      assert.equal(received.headers.authorization, undefined);
      assert.equal(received.headers["x-catman-runtime"], undefined);
    }
    await enroll(alice.userKey, { replace: true, inject: "query", field: "apikey", value: "rotated" });
    assert.equal((await call("list?apikey=" + ticket, {})).status, 200);
    assert.equal(requests.at(-1)?.url, "/v1/list?apikey=rotated");
    await enroll(alice.userKey, { replace: true, inject: "bearer" });
    assert.equal((await call("list", { "X-API-Key": ticket })).status, 200);
    assert.equal(requests.at(-1)?.headers.authorization, "Bearer upstream-secret");
    assert.equal((await call("redirect", { "X-API-Key": ticket })).status, 502);
    const count = requests.length;
    assert.equal((await fetch(base + path.replace("shared", "me"), { headers: { authorization: "Bearer " + ticket } })).status, 401);
    await execution.runtimes.stop(runtime.contextId, "fixture", true);
    assert.equal((await call("list", { "X-API-Key": ticket })).status, 401);
    assert.equal(requests.length, count);
  } finally { await close(apiServer); await close(upstream); await broker.close(); execution.cleanup(); f.clean(); }
});

test("可信保险箱绑定直连单标签服务名，外部域名仍走环境代理", async t => {
  const f = fixture(), execution = executionFixture();
  const hits: string[] = [];
  const upstream = createServer((req, res) => {
    hits.push(req.url!);
    res.end("local music");
  });
  let proxied = 0;
  const proxy = createServer((_req, res) => { proxied++; res.writeHead(502); res.end(); });
  proxy.on("connect", (_req, socket) => { proxied++; socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  const local = await listen(upstream), external = await listen(proxy);
  const old = process.env;
  process.env = { ...old, HTTP_PROXY: external, http_proxy: external, NO_PROXY: "", no_proxy: "" };
  t.after(() => { process.env = old; });
  const lookup = dns.lookup;
  t.mock.method(dns, "lookup", (host: string, ...args: unknown[]) =>
    Reflect.apply(lookup, dns, [host === "music-svc" ? "127.0.0.1" : host, ...args]));
  const broker = new CapabilityBroker(join(f.root, "tools.json"), execution.runtimes, () => false);
  const server = createServer((req, res) => {
    const hostname = req.url === "/local" ? "music-svc" : "external.invalid";
    const delivery = { kind: "http", upstream: local.replace("127.0.0.1", hostname) + "/rest", inject: "query", field: "p" } as const;
    void broker.vaultProxy(req, res, new URL("http://localhost/?u=reader"), "ping.view",
      { delivery, value: "fixture", name: "music", revision: "test" }, true, () => {})
      .catch(() => { res.writeHead(502); res.end(); });
  });
  try {
    const base = await listen(server);
    assert.equal(await (await fetch(base + "/local")).text(), "local music");
    assert.deepEqual(hits, ["/rest/ping.view?u=reader&p=fixture"]);
    assert.equal(proxied, 0);
    assert.equal((await fetch(base + "/external")).status, 502);
    assert.ok(proxied > 0);
    assert.equal(hits.length, 1);
  } finally {
    await close(server); await broker.close(); await close(upstream); await close(proxy);
    execution.cleanup(); f.clean();
  }
});

test("个人 JSON 绑定只向完整端点 POST，聊天和 cron 都能换取令牌，不转发票据或覆盖字段", async () => {
  const f = fixture(), execution = executionFixture();
  const isAdmin = (owner: string) => owner === alice.userKey;
  const vault = new VaultService({ store: f.store, origin, notify() {}, isAdmin });
  const broker = new CapabilityBroker(join(f.root, "tools.json"), execution.runtimes, isAdmin);
  const api = new ExecutionApi({ ...execution, vault, broker, turns: new TurnTokens(), isAdmin });
  const calls: { url: string; headers: import("node:http").IncomingHttpHeaders; body: string }[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.end('{"access_token":"short"}');
  });
  const control = createServer((req, res) => { void api.handle(req, res, new URL(req.url!, "http://localhost"), false); });
  const endpoint = await listen(upstream) + "/issue", base = await listen(control);
  const value = 'fixture-密钥+"\\&';
  const enroll = (owner: string, options: object) => vault.enroll({
    token: new URL(vault.entryLink(owner)).hash.slice(1), kind: "http", scope: "me", name: "demo",
    upstream: endpoint, inject: "json", field: "secret", value, ...options,
  });
  try {
    await assert.rejects(enroll(alice.userKey, { field: "constructor" }), /JSON/);
    await assert.rejects(enroll(alice.userKey, { inject: "json-proxy" }), /HTTPS/);
    await assert.rejects(enroll(bob.userKey, { inject: "json-proxy", upstream: "https://example.invalid/" }), /管理员/);
    await enroll(alice.userKey, {});
    const chat = await execution.runtimes.ensure(execution.contexts.chat(alice.userKey));
    const cron = await execution.runtimes.ensure(execution.contexts.cron(alice.userKey, "daily"));
    for (const r of [chat, cron]) {
      const issued = await fetch(base + "/api/runtime/vault/proxy", { method: "POST",
        headers: { "x-catman-runtime": r.token }, body: JSON.stringify({ scope: "me", name: "demo" }) });
      const config = await issued.json() as { ticket: string; path: string; delivery: object };
      assert.deepEqual(config.delivery, { kind: "http", upstream: endpoint, inject: "json", field: "secret" });
      const headers = { authorization: "Bearer " + config.ticket, "content-type": "application/json; charset=utf-8" };
      const post = (body: string, path = "", extra: Record<string,string> = {}) =>
        fetch(base + config.path + path, { method: "POST", headers: { ...headers, ...extra }, body });
      const payload = { id: "fixture", refresh: false, nested: [1, true] };
      const result = await post(JSON.stringify(payload));
      assert.deepEqual(await result.json(), { access_token: "short" });
      const call = calls.at(-1)!;
      assert.equal(call.url, "/issue");
      assert.equal(call.headers.authorization, undefined);
      assert.equal(call.headers["x-catman-runtime"], undefined);
      assert.deepEqual(JSON.parse(call.body), { ...payload, secret: value });
      assert.equal(Number(call.headers["content-length"]), Buffer.byteLength(call.body));
      const before = calls.length;
      for (const bad of ["null", "[]", "1", "{", '{"secret":null}', '{"se\\u0063ret":"other"}']) {
        const response = await post(bad);
        assert.equal(response.status, 400);
        assert.doesNotMatch(await response.text(), /fixture-|vp1\.|other/);
      }
      assert.equal((await post("{}", "other")).status, 400);
      assert.equal((await post("{}", "?extra=1")).status, 400);
      assert.equal((await post("{}", "", { "content-type": "text/plain" })).status, 415);
      assert.equal((await post("{}", "", { "content-encoding": "gzip" })).status, 415);
      assert.equal((await post("x".repeat(65537))).status, 413);
      assert.equal((await fetch(base + config.path, { headers })).status, 405);
      assert.equal(calls.length, before);
    }
    const fields = [{name:"appid",label:"AppID",secret:false},{name:"secret"}];
    const pair = {field:undefined,fields,value:{appid:"fixture-id"},replace:true};
    await enroll(alice.userKey,pair);
    for (const r of [chat, cron]) {
      const issued = await fetch(base + "/api/runtime/vault/proxy", {method:"POST",
        headers:{"x-catman-runtime":r.token},body:JSON.stringify({scope:"me",name:"demo"})});
      const config = await issued.json() as {ticket:string;path:string;delivery:object};
      assert.deepEqual(config.delivery,{kind:"http",upstream:endpoint,inject:"json",fields});
      assert.doesNotMatch(JSON.stringify(config),/fixture-id|fixture-密钥/);
      const post = (data:object) => fetch(base+config.path,{method:"POST",body:JSON.stringify(data),
        headers:{authorization:"Bearer "+config.ticket,"content-type":"application/json"}});
      const n = calls.length;
      for (const key of ["secret","appid"]) assert.equal((await post({[key]:null})).status,400);
      assert.equal(calls.length,n);
      assert.equal((await post({refresh:false})).status,200);
      assert.deepEqual(JSON.parse(calls.at(-1)!.body),{appid:"fixture-id",secret:value,refresh:false});
    }
  } finally { await close(control); await close(upstream); await broker.close(); execution.cleanup(); f.clean(); }
});

test("固定出口模式使用部署指定代理，即使域名被 NO_PROXY 排除，降权后拒绝", async t => {
  const f = fixture(), ex = executionFixture();
  const hits: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket) => { hits.push(req.url!); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  const uri = await listen(proxy), old = process.env;
  process.env = { ...old, HTTPS_PROXY: uri, https_proxy: uri, NO_PROXY: ".example.invalid", no_proxy: ".example.invalid" };
  t.after(() => { process.env = old; });
  const broker = new CapabilityBroker(join(f.root, "tools.json"), ex.runtimes, () => false);
  const delivery = { kind: "http", upstream: "https://issuer.example.invalid/token", inject: "json-proxy", field: "key" } as const;
  const local = createServer((req, res) => {
    void broker.vaultProxy(req, res, new URL("http://localhost/"), "", { name: "test", value: "fixture", revision: "one", delivery },
      req.url === "/admin", () => {}).catch(e => { res.statusCode = e.status || 502; res.end(); });
  });
  try {
    const endpoint = await listen(local);
    const call = (path: string) => fetch(endpoint + path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal((await call("/ordinary")).status, 403);
    assert.equal(hits.length, 0);
    assert.equal((await call("/admin")).status, 502);
    assert.deepEqual(hits, ["issuer.example.invalid:443"]);
  } finally { await close(local); await close(proxy); await broker.close(); ex.cleanup(); f.clean(); }
});

test("个人 Bearer 的 MCP 句柄隔离并发客户端、运行环境、目标地址和密钥版本", async () => {
  const f = fixture(), ex = executionFixture(), isAdmin = () => true;
  const vault = new VaultService({ store: f.store, origin, notify() {}, isAdmin });
  const broker = new CapabilityBroker(join(f.root, "tools.json"), ex.runtimes, isAdmin);
  const api = new ExecutionApi({ ...ex, vault, broker, turns: new TurnTokens(), isAdmin });
  const seen: import("node:http").IncomingHttpHeaders[] = [];
  let status = 200;
  const upstream = createServer((req, res) => {
    req.resume();
    seen.push(req.headers);
    res.statusCode = status;
    if (!req.headers["mcp-session-id"]) res.setHeader("mcp-session-id", "upstream-" + seen.length);
    res.setHeader("set-cookie", "private");
    res.end("{}");
  });
  const control = createServer((req, res) => { void api.handle(req, res, new URL(req.url!, "http://localhost"), false); });
  const endpoint = await listen(upstream), base = await listen(control);
  const enroll = (scope: string, replace = false) => vault.enroll({
    token: new URL(vault.entryLink(alice.userKey)).hash.slice(1), kind: "http", scope, name: "demo",
    upstream: endpoint, inject: "bearer", value: "test-secret", replace,
  });
  async function client(token: string, scope = "me") {
    const issued = await fetch(base + "/api/runtime/vault/proxy", { method: "POST",
      headers: { "x-catman-runtime": token }, body: JSON.stringify({ scope, name: "demo" }) });
    const { ticket, path } = await issued.json() as { ticket: string; path: string };
    return (handle?: string, suffix = "mcp", extra: Record<string, string> = {}) =>
      fetch(base + path + suffix, { method: "POST", body: "{}", headers: {
        authorization: "Bearer " + ticket, "content-type": "application/json", "mcp-protocol-version": "2025-11-25",
        "x-catman-vault-timeout": "600", ...(handle ? { "mcp-session-id": handle } : {}), ...extra,
      } });
  }
  try {
    await enroll("me"); await enroll("shared");
    const r = await ex.runtimes.ensure(ex.contexts.chat(alice.userKey));
    const chat = await client(r.token), shared = await client(r.token, "shared");
    const cron = await client((await ex.runtimes.ensure(ex.contexts.cron(alice.userKey, "daily"))).token);
    const first = await chat(), second = await chat();
    const a = first.headers.get("mcp-session-id"), b = second.headers.get("mcp-session-id");
    assert.ok(a && b && a !== b && !a.includes("upstream") && !b.includes("upstream"));
    assert.equal(first.headers.get("set-cookie"), null);
    assert.equal(seen[0]?.authorization, "Bearer test-secret");
    assert.equal(seen[0]?.["x-catman-vault-timeout"], undefined);
    assert.equal(seen[0]?.["mcp-protocol-version"], "2025-11-25");
    assert.equal((await chat(a)).status, 200);
    assert.equal((await chat(b)).status, 200);
    assert.equal(seen[2]?.["mcp-session-id"], "upstream-1");
    assert.equal(seen[3]?.["mcp-session-id"], "upstream-2");
    assert.equal((await cron(a)).status, 404);
    assert.equal((await chat("upstream-1")).status, 404);
    assert.equal((await chat(a, "other/mcp")).status, 404);
    assert.equal((await chat(a, "mcp", { "mcp-protocol-version": "invalid" })).status, 400);
    for (const seconds of ["0", "601", "2.5"]) {
      assert.equal((await chat(a, "mcp", { "x-catman-vault-timeout": seconds })).status, 400);
    }
    assert.equal(seen.length, 4);
    for (const response of [await shared(a), await chat(a, "other")]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("mcp-session-id"), null);
    }
    for (const h of seen.slice(4)) {
      assert.equal(h["mcp-session-id"], undefined);
      assert.equal(h["mcp-protocol-version"], undefined);
    }
    status = 404;
    assert.equal((await chat(a)).status, 404);
    status = 200;
    assert.equal((await chat(a)).status, 404);
    await enroll("me", true);
    assert.equal((await chat(b)).status, 404);
    assert.equal(seen.length, 7);
  } finally { await close(control); await close(upstream); await broker.close(); ex.cleanup(); f.clean(); }
});

test("保险箱 MCP 会话有容量和空闲限制，拒绝异常响应和迟到的旧会话", t => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const sessions = new VaultMcpSessions();
  const begin = (handle?: string) => sessions.begin({ headers: { "mcp-session-id": handle } }, {},
    "client", "one", new URL("https://example.invalid/mcp"));
  assert.throws(() => begin()(200, "bad id"), /格式/);
  assert.throws(() => begin()(200, "a".repeat(1025)), /格式/);
  assert.throws(() => begin()(200, ["a", "b"]), /格式/);
  const old = begin()(200, "old")!;
  const late = begin(old);
  begin(old)(404, undefined);
  assert.equal(late(200, "old"), undefined);
  assert.throws(() => begin(old), /过期/);
  const first = begin()(200, "a")!;
  const second = begin()(200, "b")!;
  for (let i = 0; i < 511; i++) begin()(200, "id" + i);
  assert.throws(() => begin(first), /过期/);
  now += 45 * 60_000;
  begin(second)(202, undefined);
  now += 30 * 60_000;
  assert.doesNotThrow(() => begin(second));
  now += 30 * 60_000;
  assert.throws(() => begin(second), /过期/);
});

test("JSON 组合凭据支持声明文件、单字段补录及轮换，同名字段不能随地址迁移", async t => {
  const f = fixture();
  t.after(f.clean);
  const vault = new VaultService({store:f.store,origin,notify(){},isAdmin:()=>true,
    notifyEnrollment:async (_,msg)=>{f.notices.push(msg);}});
  const owner = alice.userKey;
  const base = {name:"wechat-article",kind:"http",scope:"me",upstream:"https://api.weixin.qq.com/cgi-bin/stable_token",inject:"json-proxy"};
  const fields = [{name:"appid",label:"AppID",secret:false},{name:"secret",label:"AppSecret"}];
  const def = {...base,fields};
  const file = join(f.root,"definition.json");
  writeFileSync(file,JSON.stringify(def));
  assert.deepEqual(enrollmentArgs(["--config",file]),def);
  for (const bad of [{value:"forbidden"}, {fields:[{name:"a",value:"forbidden"}]}, {fields:[]},
    {fields:[{name:"constructor"}]}, {fields:[{name:"a"},{name:"a"}]}, {fields:[{name:"a",secret:"false"}]},
    {fields:[{name:"nested.id"}]}, {fields:[{name:"a",label:"\n"}]}, {inject:"header"},{field:"extra"}]) {
    writeFileSync(file,JSON.stringify({...def,...bad}));
    assert.throws(()=>enrollmentArgs(["--config",file]),/配置文件/);
    await assert.rejects(vault.sendPrefilledLink(owner,{...def,...bad}));
  }
  assert.equal(f.notices.length,0);
  const old = "fixture-previous-key";
  await vault.enroll({...base,token:new URL(vault.entryLink(owner)).hash.slice(1),field:"secret",value:old});
  const binding = () => vault.proxyCredential(owner,"me",base.name);
  const first = binding();
  await vault.sendPrefilledLink(owner,def);
  const {token} = prefilledLink(f.notices.at(-1)!);
  assert.deepEqual(vault.preview({token}),def);
  const value = {appid:"fixture-app-id"};
  await assert.rejects(vault.enroll({token,value}),/替换/);
  await assert.rejects(vault.enroll({token,value:{},replace:true}));
  await assert.rejects(vault.enroll({token,value:{...value,unknown:"x"},replace:true}));
  await assert.rejects(vault.enroll({token,value:{appid:""},replace:true}));
  await vault.enroll({token,value,replace:true});
  assert.notEqual(binding().revision,first.revision);
  await assert.rejects(first.decrypt(),/变更/);
  const raw = readFileSync(join(f.data,tenantId(owner),"http",base.name+".json"),"utf8");
  assert.doesNotMatch(raw+f.notices.join(""),/fixture-previous-key|fixture-app-id/);
  assert.deepEqual(jsonValues(await binding().decrypt()),{...value,secret:old});
  const update = (override:object) => vault.enroll({...def,token:new URL(vault.entryLink(owner)).hash.slice(1),
    replace:true,value:{secret:"new-key"},...override});
  await assert.rejects(update({upstream:"https://elsewhere.invalid/"}),/填齐/);
  await assert.rejects(update({inject:"json"}),/填齐/);
  await assert.rejects(update({scope:"shared"}),/填齐/);
  await update({});
  assert.deepEqual(jsonValues(await binding().decrypt()),{...value,secret:"new-key"});
});

test("委派公众号固定出口绑定账号摘要和版本，只转发预定端点，撤权后不发请求",async t=>{
  const f=fixture(), ex=executionFixture();
  const {RuntimeManager}=await import("../src/core/execution/runtime.js");
  const parent=alice.userKey;
  const isAdmin=(user:string)=>user===parent;
  const vault=new VaultService({store:f.store,origin,notify(){},isAdmin});
  const name="wechat-article", appid="fixture-app-id";
  const enroll=()=>vault.enroll({token:new URL(vault.entryLink(parent)).hash.slice(1),kind:"http",scope:"me",name,
    upstream:"https://api.weixin.qq.com/cgi-bin/stable_token",inject:"json-proxy",fields:[{name:"appid"},{name:"secret"}],
    replace:true,value:{appid,secret:"fixture-app-secret"}});
  await enroll();
  const revision=vault.proxyCredential(parent,"me",name).revision;
  const d={parent,grants:["vault:"+name],bindings:{["vault:"+name]:revision}};
  const mgr=new RuntimeManager(ex.config,ex.contexts,{...ex.options,delegation:()=>d,
    docker:async (a,e)=>a[0]==="network"?"true":ex.options.docker(a,e)});
  const hits:string[]=[];
  const proxy=createServer();
  proxy.on("connect",(req,socket)=>{hits.push(req.url!);socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");});
  const uri=await listen(proxy),old=process.env;
  process.env={...old,https_proxy:uri,HTTPS_PROXY:uri};
  const broker=new CapabilityBroker(join(f.root,"tools.json"),mgr,isAdmin);
  process.env=old;
  const api=new ExecutionApi({...ex,runtimes:mgr,vault,broker,turns:new TurnTokens(),isAdmin});
  const control=createServer((req,res)=>{void api.handle(req,res,new URL(req.url!,"http://localhost"),false);});
  const base=await listen(control);
  t.after(async()=>{await close(control);await close(proxy);await broker.close();mgr.close();ex.cleanup();f.clean();});
  const r=await mgr.ensure(ex.contexts.chat("delegate:abc:worker"));
  const issue=()=>fetch(base+"/api/runtime/vault/proxy",{method:"POST",headers:{"x-catman-runtime":r.token},body:JSON.stringify({scope:"me",name})});
  const cfg=await (await issue()).json() as {account:string;revision:string;ticket:string;path:string};
  assert.equal(cfg.account,createHash("sha256").update(appid).digest("hex").slice(0,16));
  assert.equal(cfg.revision,revision);
  assert.doesNotMatch(JSON.stringify(cfg),/fixture-app/);
  const post=(action?:string,rev=revision)=>fetch(base+cfg.path,{method:"POST",headers:{authorization:"Bearer "+cfg.ticket,
    "content-type":"application/json","x-catman-vault-revision":rev,...(action?{"x-catman-wechat-action":action,"x-catman-wechat-access":"fake-token"}:{})},body:"{}"});
  for(const action of ["draft/delete","https://bad.invalid/","draft/get?x=1"]) assert.equal((await post(action)).status,403);
  assert.equal((await post("draft/get","stale")).status,409);
  assert.equal(hits.length,0);
  assert.equal((await post()).status,502);
  assert.equal((await post("draft/get")).status,502);
  assert.deepEqual(hits,["api.weixin.qq.com:443","api.weixin.qq.com:443"]);
  await enroll();
  assert.equal((await issue()).status,403);
  assert.equal((await post()).status,403);
  assert.equal(hits.length,2);
});

test("保险箱录入页按字段生成输入框，保留已有密钥不回显，预填字段不可改", async t => {
  const f = fixture();
  const vault = new VaultService({ store:f.store, origin, notify(){},
    notifyEnrollment: async (_,msg) => { f.notices.push(msg); } });
  const web = createVaultWeb(vault);
  const base = await listen(web);
  t.after(async () => { await close(web); f.clean(); });
  const def = {kind:"http", scope:"me", name:"pair", upstream:"https://api.example.invalid/token", inject:"json"};
  await vault.enroll({...def,token:new URL(vault.entryLink(alice.userKey)).hash.slice(1),field:"secret",value:"old-value"});
  await vault.sendPrefilledLink(alice.userKey,{...def,fields:[{name:"appid",label:"AppID",secret:false},{name:"secret"}]});
  const {hash,token} = prefilledLink(f.notices.at(-1)!);
  const script = await fetch(base+"/vault/enroll.js").then(res=>res.text());
  const sent: unknown[] = [];
  const elements: {id:string; type:string; value:string; textContent:string}[] = [];
  let submit!: () => Promise<void>;
  const nodes: Record<string,object> = {
    enroll: { reset(){}, addEventListener(_:string, fn:(e:{preventDefault(): void})=>Promise<void>) {
      submit = () => fn({preventDefault(){}});
    } },
    kind: {value:"ssh",addEventListener(){}}, summary: {append(){}},
    "json-inputs": {replaceChildren(){},append(...els: typeof elements) { elements.push(...els); }},
  };
  await runInNewContext(script,{
    location:{hash,pathname:"/vault/enroll"}, history:{replaceState(){}},
    document:{getElementById:(id:string)=>(nodes[id]??={}),createElement:()=>({value:""})},
    fetch:async(path:string,init:RequestInit)=>{
      sent.push(JSON.parse(String(init.body)));
      const response = await fetch(base+path,{...init,headers:{...init.headers,origin}});
      assert.doesNotMatch(await response.clone().text(),/old-value|new-app/);
      return response;
    },
  });
  const inputs = elements.filter(el=>el.id);
  assert.deepEqual(inputs.map(el=>[el.type,el.value]),[["text",""],["password",""]]);
  assert.equal(elements[0]!.textContent,"AppID (appid)");
  inputs[0]!.value="new-app";
  Object.assign(nodes.replace!,{checked:true});
  await submit();
  assert.deepEqual(sent,[{token,preview:true},{token,replace:true,value:{appid:"new-app"}}]);
  assert.deepEqual(jsonValues(await vault.proxyCredential(alice.userKey,"me","pair").decrypt()),{appid:"new-app",secret:"old-value"});
});
