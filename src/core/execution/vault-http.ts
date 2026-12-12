import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import { Agent } from "undici";
import ipaddr from "ipaddr.js";
import type { RuntimeManager, RuntimeRecord } from "./runtime.js";
import { credentialName, VaultError } from "./vault-store.js";

export const HTTP_PROXY_ROOT = "/api/proxy/";

export function proxyTicket(runtime: RuntimeRecord, scope: string, name: string): string {
  const mac = createHmac("sha256", runtime.token).update(JSON.stringify(["vault-http-v1", scope, name])).digest("base64url");
  return `vp1.${runtime.contextId}.${mac}`;
}

export function proxyCaller(req: IncomingMessage, url: URL, runtimes: RuntimeManager) {
  const [scope, alias, ...parts] = url.pathname.slice(HTTP_PROXY_ROOT.length).split("/");
  if (scope !== "me" && scope !== "shared") throw new VaultError("凭据范围无效", 404);
  const name = credentialName(alias);
  const pathTicket = parts[0]?.startsWith("~vp1.") ? parts.shift()!.slice(1) : undefined;
  const bearer = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  const standard = pathTicket ?? bearer ?? req.headers["x-api-key"] ?? req.headers["x-goog-api-key"];
  // SDKs with a provider-specific credential slot can put the ticket directly there.
  const native = standard ? undefined : [
    ...Object.entries(req.headers).map(([field, value]) => ({ inject: "header", field, value })),
    ...Array.from(url.searchParams, ([field, value]) => ({ inject: "query", field, value })),
  ].find(item => typeof item.value === "string" && item.value.startsWith("vp1."));
  const ticket = standard ?? native?.value;
  if (typeof ticket !== "string") throw new VaultError("需要代理票据", 401);
  const match = /^vp1\.(c_[0-9a-f]{24})\.[A-Za-z0-9_-]{43}$/.exec(ticket);
  const runtime = match && runtimes.all().find(r => r.contextId === match[1]);
  if (!runtime || !timingSafeEqual(Buffer.from(ticket), Buffer.from(proxyTicket(runtime, scope, name)))) {
    throw new VaultError("代理票据无效或运行环境已回收", 401);
  }
  for (const [key, value] of url.searchParams) {
    if (value.includes(ticket) && (native?.inject !== "query" || native.field !== key)) throw new VaultError("查询串重复携带票据");
  }
  const suffix = parts.join("/");
  checkProxyPath(req, suffix);
  return { runtime, scope, name, suffix, native };
}

export function checkProxyPath(req: IncomingMessage, suffix: string): void {
  const rawPath = (req.url ?? "").split("?")[0]!;
  if (/\\|%2e|%2f|%5c|%25|(?:^|\/)\.{1,2}(?:\/|$)/i.test(rawPath) || suffix.startsWith("/")) throw new VaultError("上游路径无效");
}

// Private bindings can be created by any user. Enforce the destination on the
// actual connection lookup (and on IP literals, for which Node skips lookup).
export function requirePublicAddress(address: string): void {
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast" || (ip instanceof ipaddr.IPv6 && (ip.parts[0]! & 0xe000) !== 0x2000)
    || (ip instanceof ipaddr.IPv4 && ip.match(ipaddr.IPv4.parse("198.18.0.0"), 15))) {
    throw new VaultError("个人代理仅支持公网 HTTPS 上游");
  }
}

export function checkPersonalUpstream(target: URL): void {
  if (target.protocol !== "https:") throw new VaultError("个人代理仅支持公网 HTTPS 上游");
  const host = target.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) requirePublicAddress(host);
}

export function publicUpstreamAgent(): Agent {
  return new Agent({ connect: { lookup(host, options, cb) {
    void lookup(host, { all: true, family: options.family }).then(records => {
      if (!records.length) throw new Error("DNS lookup failed");
      for (const record of records) requirePublicAddress(record.address);
      if (options.all) cb(null, records);
      else cb(null, records[0]!.address, records[0]!.family);
    }).catch(() => cb(new Error("上游地址不可用"), "", 0));
  } } });
}
