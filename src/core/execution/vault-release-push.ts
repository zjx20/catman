import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { readJsonFile, writeJsonFileAtomic } from "../file-store.js";
import type { DeployReport } from "../deploy-report.js";
import { canonicalOf } from "../commands.js";
import { inlineCode } from "../markdown.js";
import { credentialName, type VaultStore, type VaultSecret } from "./vault-store.js";
import { runWithVaultCredentials } from "./vault-cli.js";

const run = promisify(execFile);
const shaPattern = /^[a-f0-9]{40}$/;
const ticketPattern = /^vp_[a-f0-9]{32}$/;

export interface VaultReleaseBinding {
  owner: string;
  credential: string;
  remote: string;
  branch: string;
  knownHosts: string;
}

export function parseVaultReleaseBinding(raw: string): VaultReleaseBinding {
  const { owner, credential, remote, branch, knownHosts } = JSON.parse(raw) as Record<string, unknown>;
  const host = "[a-zA-Z0-9][a-zA-Z0-9.-]*";
  const user = "[a-zA-Z0-9][a-zA-Z0-9_-]*";
  const path = "[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*";
  const ssh = new RegExp(`^(?:${user}@${host}:|ssh://${user}@${host}(?::[0-9]{1,5})?/)${path}$`);
  if (typeof owner !== "string" || !owner.length || owner.length > 256 || /[\x00-\x1f]/.test(owner)
    || typeof remote !== "string" || !ssh.test(remote) || remote.length > 512
    || typeof branch !== "string" || branch.length > 128 || branch === "HEAD"
    || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*$/.test(branch)
    || branch.includes("..") || branch.endsWith(".") || branch.split("/").some(part => part.endsWith(".lock"))
    || typeof knownHosts !== "string" || !isAbsolute(knownHosts)) {
    throw new Error("自进化保险箱绑定配置无效");
  }
  return { owner, credential: credentialName(credential), remote, branch, knownHosts };
}

interface PushTicket {
  id: string;
  sha: string;
  createdAt: number;
  expiresAt: number;
  binding: VaultReleaseBinding;
  revision: string;
  trustHash: string;
  state: "pending" | "running" | "done";
  result?: string;
  announced?: boolean;
}

export interface VaultPublishPlan {
  argument?: string;
  description: string;
}

class ReleasePushFailure extends Error {}

interface PushTarget { sha: string; remote: string; branch: string; knownHosts: string; releasesDir: string }

function hostKeyHash(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) return undefined;
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch { return undefined; }
}

export async function pushRelease(secret: VaultSecret, target: PushTarget, validate: () => void): Promise<void> {
  // Use a fresh Git directory to avoid release or workspace hooks, configuration and remotes.
  const temp = mkdtempSync("/tmp/catman-release-push-");
  const repo = join(temp, "repo"), hosts = join(temp, "known_hosts");
  const source = join(target.releasesDir, target.sha, ".git");
  const env = {
    PATH: "/usr/bin:/bin:/usr/local/bin",
    HOME: temp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: `ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${hosts} -o GlobalKnownHostsFile=/dev/null -o IdentityFile=none -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=10`,
  };
  try {
    copyFileSync(target.knownHosts, hosts);
    await run("git", ["init", "--quiet", "--bare", "--template=", repo], { env, timeout: 10_000 });
    mkdirSync(join(repo, "objects", "info"), { recursive: true });
    writeFileSync(join(repo, "objects", "info", "alternates"), `${join(source, "objects")}\n`);
    if (existsSync(join(source, "shallow"))) copyFileSync(join(source, "shallow"), join(repo, "shallow"));
    let output = "";
    const code = await runWithVaultCredentials([secret], [
      "git", "--git-dir", repo, "-c", "core.hooksPath=/dev/null", "push", "--", target.remote, `${target.sha}:refs/heads/${target.branch}`,
    ], { env, beforeSpawn: validate, timeout: 120_000, onOutput: chunk => { output = (output + chunk).slice(-4096); } });
    if (code !== 0) {
      if (/non-fast-forward|fetch first|behind its remote/i.test(output)) {
        throw new ReleasePushFailure("远端分支已有其他提交。请核对远端版本，再决定是否合并。");
      }
      if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(output)) {
        throw new ReleasePushFailure("SSH 主机公钥验证失败，请核对绑定配置。");
      }
      if (/Permission denied|authentication failed/i.test(output)) throw new ReleasePushFailure("SSH 认证失败，请核对部署专用凭据。");
      throw new ReleasePushFailure("远端拒绝更新或连接失败，请核对网络与远端分支。");
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export class VaultReleasePush {
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  constructor(private readonly opts: {
    binding?: VaultReleaseBinding;
    store?: VaultStore;
    statePath: string;
    releasesDir: string;
    runningSha?: string;
    supportsVault: () => boolean;
    latestReport: () => DeployReport | undefined;
    isAdmin: (userKey: string) => boolean;
    notify: (userKey: string, text: string) => Promise<void>;
    now?: () => number;
    push?: typeof pushRelease;
  }) {}

  private now(): number { return this.opts.now?.() ?? Date.now(); }
  private read(): PushTicket | undefined {
    const value = readJsonFile<PushTicket | undefined>(this.opts.statePath, undefined);
    if (!value || typeof value.id !== "string" || !ticketPattern.test(value.id)
      || typeof value.sha !== "string" || !shaPattern.test(value.sha)
      || !Number.isFinite(value.createdAt) || !Number.isFinite(value.expiresAt)
      || typeof value.binding?.owner !== "string" || typeof value.binding.branch !== "string"
      || typeof value.revision !== "string" || typeof value.trustHash !== "string"
      || !["pending", "running", "done"].includes(value.state)) return undefined;
    return value;
  }
  private write(ticket: PushTicket): void { writeJsonFileAtomic(this.opts.statePath, ticket, 0o600); }

  setup(userKey: string): { text: string; enrollmentName?: string; ready: boolean } {
    const bound = this.opts.binding;
    if (!bound) return { ready: false, text: "请在主人格配置 CATMAN_RELEASE_VAULT_PUSH，指定管理员、凭据名、SSH 仓库、分支和已核验的主机公钥文件。" };
    if (bound.owner !== userKey || !this.opts.isAdmin(userKey)) {
      return { ready: false, text: "当前账户可以发布到本机。远端代码仓库由负责配置的管理员同步。" };
    }
    const lines = [`目标仓库 ${inlineCode(bound.remote)}，分支 ${inlineCode(bound.branch)}。专用凭据为 ${inlineCode(bound.credential)}。`];
    const supported = this.opts.supportsVault();
    const trusted = !!hostKeyHash(bound.knownHosts);
    let stored = false;
    try { stored = this.opts.store?.metadata(userKey, bound.credential, "release")?.delivery.kind === "ssh"; }
    catch { lines.push("专用凭据文件无法读取。"); }
    if (!supported) lines.push("请先更新已固化的部署脚本，以启用远端代码同步。");
    if (!trusted) lines.push("请挂载并配置已核验的 SSH 主机公钥文件。");
    if (!this.opts.store) lines.push("请先配置保险箱 HTTPS 入口和私钥目录。");
    else if (!stored) lines.push("请在 Git 托管平台登记具备该仓库写权限的公钥，然后用录入链接上传对应的 SSH 私钥。");
    const ready = supported && trusted && stored;
    if (ready) lines.push("远端代码同步已就绪。发布通过观察期后会同步代码，结果另行通知。");
    return { text: lines.join("\n\n"), ready, ...(!stored && this.opts.store ? { enrollmentName: bound.credential } : {}) };
  }

  preview(userKey: string): string {
    const status = this.setup(userKey);
    return status.ready
      ? status.text
      : `${status.text}\n\n管理员可用 ${inlineCode(canonicalOf("setupReleaseVault"))} 查看引导。`;
  }

  cancel(id?: string): void {
    const previous = this.read();
    if (previous && previous.state !== "done" && (!id || previous.id === id)) {
      const result = previous.state === "running"
        ? "新的发布或回滚中断了代码同步。请核对远端分支的当前版本。"
        : "新的发布或回滚已取消本次代码同步。";
      this.write({ ...previous, state: "done", result });
    }
  }

  plan(sha: string, userKey: string, bakeSeconds: number): VaultPublishPlan {
    if (!this.opts.supportsVault()) throw new Error("当前部署脚本还不支持远端代码同步，请先更新已固化的部署脚本，再发布。");
    this.cancel();
    const bound = this.opts.binding;
    if (!bound || bound.owner !== userKey || !this.opts.isAdmin(userKey) || !this.opts.store) {
      return { argument: "skip", description: "本次仅发布到本机。同步到远端代码仓库需要由绑定的管理员发起。" };
    }
    let credential;
    try { credential = this.opts.store.metadata(userKey, bound.credential, "release"); }
    catch { return { argument: "skip", description: "本次仅发布到本机。部署专用凭据无法读取。" }; }
    const trustHash = hostKeyHash(bound.knownHosts);
    if (credential?.delivery.kind !== "ssh" || !trustHash) {
      return { argument: "skip", description: "本次仅发布到本机。请检查部署专用凭据和 SSH 主机公钥文件。" };
    }
    const now = this.now(), id = `vp_${randomBytes(16).toString("hex")}`;
    this.write({ id, sha, createdAt: now, expiresAt: now + (bakeSeconds + 3600) * 1000,
      binding: bound, revision: credential.revision, trustHash, state: "pending" });
    return { argument: id, description: this.preview(userKey) };
  }

  start(): void {
    this.timer ??= setInterval(() => this.schedule(), 15_000).unref();
    this.schedule();
  }
  close(): void { clearInterval(this.timer); }

  private schedule(): void {
    void this.poll().catch(() => console.error("[vault-release] 代码同步状态处理失败"));
  }

  private validate(ticket: PushTicket): void {
    const bound = this.opts.binding;
    if (!bound || JSON.stringify(bound) !== JSON.stringify(ticket.binding)
      || !this.opts.isAdmin(bound.owner) || this.now() >= ticket.expiresAt
      || !shaPattern.test(ticket.sha) || this.opts.runningSha !== ticket.sha
      || hostKeyHash(bound.knownHosts) !== ticket.trustHash || !ticket.trustHash
      || this.opts.store?.metadata(bound.owner, bound.credential, "release")?.revision !== ticket.revision) {
      throw new Error("发布授权、凭据或运行版本已变更");
    }
    const report = this.opts.latestReport();
    if (report?.vaultPushId !== ticket.id || report.sha !== ticket.sha || report.outcome !== "deployed" || report.requestedBy !== bound.owner
      || !(Date.parse(report.finishedAt) >= ticket.createdAt)) {
      throw new Error("部署报告已变更");
    }
    for (const pointer of ["current", "stable"]) {
      if (basename(readlinkSync(join(this.opts.releasesDir, pointer))) !== ticket.sha) throw new Error("当前稳定版已变更");
    }
    const active = this.read();
    if (active?.id !== ticket.id || active.state === "done") throw new Error("发布授权已撤销");
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    const ticket = this.read();
    if (!ticket) return;
    this.polling = true;
    try {
      if (ticket.state === "running") {
        this.write({ ...ticket, state: "done", result: "代码同步曾被中断。请核对远端分支的当前版本。" });
      } else if (ticket.state === "pending") {
        const report = this.opts.latestReport();
        if (report?.vaultPushId !== ticket.id && this.now() < ticket.expiresAt) return;
        let result: string;
        try {
          this.validate(ticket);
          // Persist consumption before handing the credential to the fixed runner.
          this.write({ ...ticket, state: "running" });
          const store = this.opts.store!;
          const { owner, credential, remote, branch, knownHosts } = ticket.binding;
          const secret = await store.decrypt(owner, { name: credential, revision: ticket.revision, delivery: { kind: "ssh" } }, "release");
          await (this.opts.push ?? pushRelease)(secret, { sha: ticket.sha, remote, branch, knownHosts, releasesDir: this.opts.releasesDir },
            () => this.validate(ticket));
          result = "代码已同步到远端仓库。";
        } catch (error) {
          result = error instanceof ReleasePushFailure ? error.message : "同步未完成。请核对发布状态、凭据、SSH 主机公钥和远端分支。";
        }
        const active = this.read();
        if (active?.id !== ticket.id || active.state === "done") return;
        this.write({ ...ticket, state: "done", result });
      }
      const done = this.read();
      if (done?.id === ticket.id && done.state === "done" && !done.announced) {
        await this.opts.notify(done.binding.owner, `${done.result}\n\n版本 ${inlineCode(done.sha.slice(0, 7))}，目标分支 ${inlineCode(done.binding.branch)}。`);
        if (this.read()?.id === done.id) this.write({ ...done, announced: true });
      }
    } finally { this.polling = false; }
  }
}
