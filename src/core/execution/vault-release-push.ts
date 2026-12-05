import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { readJsonFile, writeJsonFileAtomic } from "../file-store.js";
import type { DeployReport } from "../deploy-report.js";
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
        throw new ReleasePushFailure("远端分支已领先或分叉，快进推送被拒绝。");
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
    mode: "legacy" | "vault";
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

  preview(userKey: string): string {
    if (this.opts.mode === "legacy") return "";
    const bound = this.opts.binding;
    if (bound?.owner === userKey && this.opts.supportsVault() && this.opts.isAdmin(userKey)) {
      try {
        if (this.opts.store?.metadata(userKey, bound.credential, "release")?.delivery.kind !== "ssh" || !hostKeyHash(bound.knownHosts)) {
          return "保险箱推送尚未就绪。请检查部署专用凭据和 SSH 主机公钥文件。";
        }
      } catch { return "保险箱推送尚未就绪。请检查部署专用凭据。"; }
      return `本次发布也授权观察期通过后快进推送至 ${inlineCode(bound.remote)} 的 ${inlineCode(bound.branch)}。`;
    }
    return "保险箱推送尚未就绪。发布时会说明可用路径。";
  }

  cancel(id?: string): void {
    const previous = this.read();
    if (previous && previous.state !== "done" && (!id || previous.id === id)) {
      const result = previous.state === "running"
        ? "发布或回滚请求终止了后续处理。请先核对远端分支，系统不会重复推送。"
        : "授权已被新的发布或回滚取消。";
      this.write({ ...previous, state: "done", result });
    }
  }

  plan(sha: string, userKey: string, bakeSeconds: number, legacy: boolean): VaultPublishPlan {
    if (legacy || this.opts.mode === "legacy") {
      this.cancel();
      return { description: "远端推送使用旧 deployer SSH key 路径。" };
    }
    if (!this.opts.supportsVault()) throw new Error("固化部署器还未支持保险箱推送。可加 --legacy-push 走旧路径。");
    this.cancel();
    const bound = this.opts.binding;
    if (!bound || bound.owner !== userKey || !this.opts.isAdmin(userKey) || !this.opts.store) {
      return { argument: "skip", description: "本次仅发布到本机。保险箱推送需由配置绑定的管理员发起。" };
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
    void this.poll().catch(() => console.error("[vault-release] 推送状态处理失败"));
  }

  private validate(ticket: PushTicket): void {
    const bound = this.opts.binding;
    if (this.opts.mode !== "vault" || !bound || JSON.stringify(bound) !== JSON.stringify(ticket.binding)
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
        this.write({ ...ticket, state: "done", result: "推送任务曾被中断，请先核对远端分支，系统未重复执行。" });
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
          result = "已快进推送，远端分支指向这个提交。";
        } catch (error) {
          result = error instanceof ReleasePushFailure ? error.message : "推送未完成。请核对发布状态、凭据、SSH 主机公钥和远端分支。";
        }
        const active = this.read();
        if (active?.id !== ticket.id || active.state === "done") return;
        this.write({ ...ticket, state: "done", result });
      }
      const done = this.read();
      if (done?.id === ticket.id && done.state === "done" && !done.announced) {
        await this.opts.notify(done.binding.owner, `保险箱推送 ${inlineCode(done.sha.slice(0, 7))} 至 ${inlineCode(done.binding.branch)}。\n\n${done.result}`);
        if (this.read()?.id === done.id) this.write({ ...done, announced: true });
      }
    } finally { this.polling = false; }
  }
}
