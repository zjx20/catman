import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const codexWorkerCa = "/runtime/harness/codex-ca.pem";
export const codexCaCertificate = (dataDir: string): string => join(dataDir, "execution", "codex-ca", "ca.pem");

function openssl(cwd: string, args: string[]): void {
  execFileSync("openssl", args, { cwd, stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 });
}

function ensureCa(dataDir: string): string {
  const cert = codexCaCertificate(dataDir);
  if (existsSync(cert)) return cert;
  const dir = dirname(cert), parent = dirname(dir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(parent, ".codex-ca-"));
  try {
    openssl(staging, ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", "ca.key", "-out", "ca.pem", "-days", "3650", "-subj", "/CN=Catman Codex broker CA",
      "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0", "-addext", "keyUsage=critical,keyCertSign"]);
    try { renameSync(staging, dir); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") || !existsSync(cert)) throw error;
    }
  } finally { rmSync(staging, { recursive: true, force: true }); }
  return cert;
}

/** Keep the worker trust anchor across controller restarts. The listener key lives only in the controller. */
export function createCodexAccountTls(dataDir: string, accountOrigin: string): { key: Buffer; cert: Buffer; caPath: string } {
  const hostname = new URL(accountOrigin).hostname.replace(/^\[|\]$/g, "");
  const ip = isIP(hostname);
  if (!ip && !/^[a-z0-9.-]+$/i.test(hostname)) throw new Error("无效的 Codex 账号 broker 主机名");
  const caPath = ensureCa(dataDir);
  const work = mkdtempSync(join(tmpdir(), "catman-codex-tls-"));
  try {
    openssl(work, ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=Catman Codex account broker"]);
    writeFileSync(join(work, "extensions"), `subjectAltName=${ip ? "IP" : "DNS"}:${hostname}\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n`);
    openssl(work, ["x509", "-req", "-in", "server.csr", "-CA", caPath, "-CAkey", join(dirname(caPath), "ca.key"),
      "-set_serial", `0x${randomBytes(16).toString("hex")}`, "-out", "server.pem", "-days", "365", "-extfile", "extensions"]);
    return { key: readFileSync(join(work, "server.key")), cert: readFileSync(join(work, "server.pem")), caPath };
  } finally { rmSync(work, { recursive: true, force: true }); }
}
