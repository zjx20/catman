import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { sshTarget, type SshTarget } from "./vault-delivery.js";

const scan = promisify(execFile);
const alias = "catman-vault-target";

// 扫描只用于找回与预存指纹对应的公钥。实际连接还要由 OpenSSH 严格校验这把公钥。
// 固定别名和独立文件避开 DNS 别名、非默认端口和 IPv6 的 known_hosts 格式差异。
function pinnedHostKey(output: string, fingerprint: string): string {
  for (const line of output.split("\n")) {
    const [, type, key] = line.trim().split(/\s+/);
    if (!type || !key || !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/.test(type) ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) continue;
    const hash = createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "");
    if (`SHA256:${hash}` === fingerprint) return `${alias} ${type} ${key}\n`;
  }
  throw new Error("SSH 服务器指纹不匹配，已停止连接。请通过可信控制台核对主机公钥");
}

export async function sshCommand(target: SshTarget, command: string[], directory: string): Promise<string[]> {
  const { host, user, port, fingerprint, trustAlways } = sshTarget(target);
  const args = ["ssh", "-F", "/dev/null", "-o", "BatchMode=yes", "-o", "PreferredAuthentications=publickey",
    "-o", "IdentityFile=none", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10",
    "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UpdateHostKeys=no", "-o", `HostKeyAlias=${alias}`];
  if (trustAlways) {
    console.error("警告：此凭据已选择始终信任，未校验 SSH 服务器身份。");
    args.push("-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR");
  } else {
    let output: string;
    try {
      ({ stdout: output } = await scan("ssh-keyscan", ["-T", "5", "-p", String(port), "-t", "ed25519,ecdsa,rsa", host],
        { timeout: 12_000, maxBuffer: 64 * 1024, env: { PATH: process.env.PATH } }));
    } catch {
      throw new Error("无法读取 SSH 主机公钥，请检查服务器地址、端口和网络");
    }
    const file = join(directory, "known_hosts");
    writeFileSync(file, pinnedHostKey(output, fingerprint), { flag: "wx", mode: 0o600 });
    args.push("-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${file}`);
  }
  return [...args, "-p", String(port), "-l", user, "--", host, ...command];
}
