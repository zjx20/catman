import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ScriptDeployControl } from "../src/core/deploy.js";
import { parseDeployReport, type DeployReport } from "../src/core/deploy-report.js";
import { VaultReleasePush, parseVaultReleaseBinding, pushRelease, type VaultReleaseBinding } from "../src/core/execution/vault-release-push.js";
import { VaultStore } from "../src/core/execution/vault-store.js";
import { VaultService } from "../src/core/execution/vault.js";

const sha = "a".repeat(40), otherSha = "b".repeat(40);
const owner = "stdin:local:admin";
const credential = "catman-upstream";
const syntheticKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic\n";
const forever = new Date("2026-08-12T00:00:00.000Z").getTime();

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "catman-push-test-"));
  const releasesDir = join(root, "releases"), statePath = join(root, "ticket.json");
  mkdirSync(join(releasesDir, sha), { recursive: true });
  writeFileSync(join(releasesDir, sha, "VERSION"), JSON.stringify({ sha, preparedAt: new Date(forever).toISOString() }));
  writeFileSync(join(releasesDir, sha, "MANIFEST"), "test VERSION\n");
  for (const name of ["stable", "current"]) symlinkSync(sha, join(releasesDir, name));
  const binding: VaultReleaseBinding = { owner, credential, remote: "git@github.example:group/catman.git", branch: "main", knownHosts: join(root, "known_hosts") };
  writeFileSync(binding.knownHosts, "fixture trusted host key");
  const store = new VaultStore(join(root, "vault"), join(root, "keys"));
  let report: DeployReport | undefined, now = forever;
  const pushed: string[] = [], notices: string[] = [];
  const make = (overrides: Partial<ConstructorParameters<typeof VaultReleasePush>[0]> = {}) => new VaultReleasePush({
    statePath, releasesDir, runningSha: sha, binding, store, supportsVault: () => true,
    isAdmin: user => user === owner || user === "other-admin",
    now: () => now, latestReport: () => report,
    notify: async (to, message) => { assert.equal(to, owner); notices.push(message); },
    push: async (secret, target, validate) => {
      validate();
      assert.equal(secret.value, syntheticKey);
      assert.equal(target.remote, binding.remote);
      assert.equal(target.branch, "main");
      pushed.push(target.sha);
    },
    ...overrides,
  });
  const enrol = () => store.save(owner, credential, { kind: "ssh" }, syntheticKey, false, "release");
  const setReport = (id: string, override: Partial<DeployReport> = {}) => {
    report = parseDeployReport({ schema: 1, id: "deployed-report", outcome: "deployed", sha,
      finishedAt: new Date(now).toISOString(), detail: "", requestedBy: owner, vaultPushId: id, ...override });
  };
  return { root, releasesDir, statePath, binding, store, pushed, notices, make, enrol, setReport,
    advance: (ms: number) => { now += ms; }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("发布使用保险箱关联 ID，未绑定的管理员仅发布本机", async () => {
  const f = fixture();
  try {
    const unsupported = f.make({ supportsVault: () => false });
    assert.throws(() => unsupported.plan(sha, owner, 30), /部署脚本还不支持远端代码同步/);
    const ctl = f.make();
    assert.equal(ctl.setup(owner).enrollmentName, credential);
    assert.match(ctl.setup(owner).text, /group\/catman.git/);
    await f.enrol();
    assert.ok(ctl.setup(owner).ready);
    assert.match(ctl.setup(owner).text, /远端代码同步已就绪/);
    assert.equal(ctl.setup("other-admin").enrollmentName, undefined);
    assert.equal(ctl.plan(sha, "other-admin", 30).argument, "skip");
    const spawned: string[][] = [];
    const release = new ScriptDeployControl({
      releasePush: ctl, releasesDir: f.releasesDir, runnerPath: join(f.root, "runner"),
      seenPath: join(f.root, "seen"), reportPath: join(f.root, "report"), historyPath: join(f.root, "history"),
      spawnRunner: async (_path, args) => { spawned.push([...args]); },
    });
    assert.match(await release.requestDeploy("aaaaaaa 60", owner), /git@github.example/);
    const args = spawned[0]!;
    assert.deepEqual(args.slice(0, -1), ["deploy", sha, "--requested-by", owner, "--vault-push"]);
    assert.match(args.at(-1)!, /^vp_[a-f0-9]{32}$/);
    await release.requestDeploy("aaaaaaa 60", "other-admin");
    assert.deepEqual(spawned[1], ["deploy", sha, "--requested-by", "other-admin", "--vault-push", "skip"]);
    f.setReport(args.at(-1)!);
    await ctl.poll();
    assert.deepEqual(f.pushed, []);
  } finally { f.cleanup(); }
});

test("部署专用凭据独立录入，普通保险箱无法申请", async () => {
  const f = fixture();
  try {
    const vault = new VaultService({ store: f.store, origin: "https://vault.example", notify: () => {},
      mayEnrollRelease: (user, name) => user === owner && name === credential });
    const [token, preset] = new URL(vault.entryLink(owner, credential)).hash.slice(1).split("/");
    assert.equal(preset, credential);
    assert.throws(() => vault.entryLink("other-admin", credential), /尚未绑定/);
    const input = { token, name: credential, kind: "ssh",
      value: syntheticKey, purpose: "release" };
    await assert.rejects(vault.enroll({ ...input, name: "unbound" }), /指定的发布专用凭据/);
    await assert.rejects(vault.enroll({ ...input, purpose: undefined }), /指定的发布专用凭据/);
    await vault.enroll(input);
    assert.throws(() => vault.ask({ userKey: owner, contextId: "chat" }, { authId: "ask", credential }), /没有该凭据/);
    assert.ok(f.store.metadata(owner, credential, "release"));
    assert.ok(!f.store.metadata(owner, credential));
  } finally { f.cleanup(); }
});

test("一次 /发布 授权跨重启保留，只接受对应的成功部署报告并只推一次", async () => {
  const f = fixture();
  try {
    await f.enrol();
    const id = f.make().plan(sha, owner, 30).argument!;
    assert.doesNotMatch(readFileSync(f.statePath, "utf8"), /BEGIN OPENSSH/);
    const restarted = f.make();
    f.setReport("vp_" + "a".repeat(32));
    await restarted.poll();
    assert.deepEqual(f.pushed, []);
    f.setReport(id);
    await Promise.all([restarted.poll(), restarted.poll()]);
    await f.make().poll();
    assert.deepEqual(f.pushed, [sha]);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0]!, /代码已同步到远端仓库[\s\S]*目标分支 `main`/);
  } finally { f.cleanup(); }
});

test("回滚、已切换的稳定版、轮换凭据或主机公钥会阻止推送", async () => {
  for (const fault of ["rollback", "stable", "key", "trust", "expired"]) {
    const f = fixture();
    try {
      await f.enrol();
      const ctl = f.make();
      const id = ctl.plan(sha, owner, 30).argument!;
      f.setReport(id, fault === "rollback" ? { outcome: "rolled-back" } : {});
      if (fault === "stable") {
        rmSync(join(f.releasesDir, "stable"));
        symlinkSync(otherSha, join(f.releasesDir, "stable"));
      }
      if (fault === "key") await f.store.save(owner, credential, { kind: "ssh" }, "-----BEGIN OPENSSH PRIVATE KEY-----\nnew", true, "release");
      if (fault === "trust") writeFileSync(f.binding.knownHosts, "new fingerprint");
      if (fault === "expired") f.advance(4_000_000);
      await ctl.poll();
      assert.deepEqual(f.pushed, [], fault);
      assert.match(f.notices[0]!, /同步未完成/, fault);
    } finally { f.cleanup(); }
  }
});

test("进程中断不自动重推，绑定只接受明确的 SSH 仓库和分支", async () => {
  const f = fixture();
  try {
    assert.deepEqual(parseVaultReleaseBinding(JSON.stringify(f.binding)), f.binding);
    assert.throws(() => parseVaultReleaseBinding(JSON.stringify({ ...f.binding, remote: "ext::other" })));
    assert.throws(() => parseVaultReleaseBinding(JSON.stringify({ ...f.binding, branch: "-main" })));
    await f.enrol();
    const id = f.make().plan(sha, owner, 30).argument!;
    f.setReport(id);
    const ticket = JSON.parse(readFileSync(f.statePath, "utf8"));
    mkdirSync(dirname(f.statePath), { recursive: true });
    writeFileSync(f.statePath, JSON.stringify({ ...ticket, state: "running" }));
    await f.make().poll();
    assert.deepEqual(f.pushed, []);
    assert.match(f.notices[0]!, /请核对远端分支/);
  } finally { f.cleanup(); }
});

test("实际固定 Git 命令可快进和重复确认同一 SHA，拒绝倒退分支", async () => {
  const f = fixture();
  try {
    const work = join(f.root, "work");
    const remote = join(f.root, "upstream.git");
    execFileSync("git", ["init", "--quiet", work]);
    execFileSync("git", ["init", "--quiet", "--bare", remote]);
    const createCommit = (text: string) => {
      execFileSync("git", ["-C", work, "-c", "user.name=Vault Test", "-c", "user.email=vault@example.invalid",
        "commit", "--quiet", "--allow-empty", "-m", text]);
      return execFileSync("git", ["-C", work, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    };
    const first = createCommit("first"), second = createCommit("second");
    for (const revision of [first, second]) symlinkSync(work, join(f.releasesDir, revision));
    const key = join(f.root, "test-key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    const target = { ...f.binding, remote, releasesDir: f.releasesDir };
    const secret = { name: credential, revision: "test", delivery: { kind: "ssh" } as const, value: readFileSync(key, "utf8") };
    const validate = () => {};
    await pushRelease(secret, { ...target, sha: first }, validate);
    await pushRelease(secret, { ...target, sha: first }, validate);
    await pushRelease(secret, { ...target, sha: second }, validate);
    await assert.rejects(pushRelease(secret, { ...target, sha: first }, validate), /请核对远端版本/);
    assert.equal(execFileSync("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"], { encoding: "utf8" }).trim(), second);
  } finally { f.cleanup(); }
});
