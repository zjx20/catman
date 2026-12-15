import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { closeSync, constants, openSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse, type IncomingHttpHeaders } from "node:http";
import { connect, isIPv4, isIP, type Socket } from "node:net";
import { proxyPort } from "../execution/worker-network.js";
import { requirePublicAddress } from "../execution/vault-http.js";
import { networkGrants, type Delegation } from "./delegation.js";

// 不接入 mynet 本身。只有网络内的容器名才匹配，不接受宿主、网关、网段或用户指定的内网 IP。
export function networkPeers(list: string, control: string) {
  const peers = new Map<string, string>();
  for (const line of list.split("\n")) {
    const [name, cidr] = line.trim().split(/\s+/);
    const address = cidr?.split("/")[0];
    if (!name || !address || !isIPv4(address) || isIP(name)) continue;
    const key = name.toLowerCase();
    if (key !== control.toLowerCase() && !/^catman(?:-|$)|^catwalk$/.test(key)) peers.set(key, address);
  }
  return peers;
}

type Resolve = (host: string) => Promise<string[]>;
const resolve: Resolve = async host => (await lookup(host, { all: true })).map(r => r.address);
const catwalk = { host: "catwalk", port: 1088 };

export async function networkTarget(url: URL, grants: readonly string[], peers: ReadonlyMap<string, string>, dns = resolve) {
  if (url.username || url.password || url.hash || !["http:", "https:"].includes(url.protocol)) throw Error();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (!port) throw Error();
  const peer = peers.get(host);
  if (peer) {
    // 再核对名称解析，避免容器重建后继续访问已被复用的 IP。
    if (!grants.includes("network:internal") || !(await dns(host)).includes(peer)) throw Error();
    return { kind: "internal" as const, host: peer, port };
  }
  if (!grants.includes("network:internet") || url.port) throw Error();
  // 只把规范化的公网目标交给 Catwalk。域名由出口解析，不能用本机 DNS 预查或回退直连。
  if (isIP(host)) requirePublicAddress(host);
  else {
    const domain = host.replace(/\.$/, "");
    if (domain.length > 253 || !domain.includes(".") ||
        /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|localdomain)$/.test(domain) ||
        !domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw Error();
  }
  return { kind: "internet" as const, authority: url.hostname + ":" + port };
}

function headers(input: IncomingHttpHeaders) {
  const result = { ...input };
  for (const name of ["connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate",
    "upgrade", "te", "trailer", "transfer-encoding", ...(input.connection ?? "").toLowerCase().split(",")]) delete result[name.trim()];
  for (const name of Object.keys(result)) if (name.startsWith("x-catman-")) delete result[name];
  return result;
}

// 每个任务单独的 Unix socket，仅挂入该 Worker 的只读投影。没有宿主监听端口或可转交的代理口令。
export async function openNetwork(projection: string, scope: Delegation, peers: ReadonlyMap<string, string>,
  current: () => Delegation | undefined,
  media?: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void>,
  proxy = catwalk) {
  const grants = [...networkGrants,"service:mediacenter"].filter(g => scope.grants.includes(g));
  if (!grants.length || scope.signal?.aborted) throw Error("网络未授权");
  const sockets = new Set<Socket>();
  let closed = false, start = Date.now(), hits = 0;
  function allowed() {
    if (closed || scope.signal?.aborted) return false;
    const live = current();
    return !!live && grants.every(g => live.grants.includes(g));
  }
  function check() {
    if (Date.now() - start >= 60_000) { start = Date.now(); hits = 0; }
    if (++hits > 120 || !allowed()) throw Error();
  }
  async function target(url: URL) {
    check();
    const result = await networkTarget(url, grants, peers);
    if (!allowed()) throw Error();
    return result;
  }
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 60_000 }, async (req, res) => {
    const fail = (status: number) => {
      if (res.headersSent) res.destroy();
      else res.writeHead(status, { connection: "close" }).end();
    };
    try {
      const raw = req.url ?? "";
      // 公共 mc 客户端显式禁用了系统代理。用 MC_URL 走同一个受检入口。
      if (raw.startsWith("/")) {
        check();
        if (!media || !grants.includes("service:mediacenter") ||
            req.headers.host !== "127.0.0.1:" + proxyPort || raw.startsWith("//")) throw Error();
        await media(req,res,"/api/runtime/services/mediacenter" + raw.split("?")[0]!);
        return;
      }
      if (!/^http:\/\//i.test(raw)) throw Error();
      const url = new URL(raw);
      const route = await target(url);
      if (res.destroyed) return;
      const endpoint = route.kind === "internet" ? { ...proxy, path: url.href } :
        { host: route.host, port: route.port, path: url.pathname + url.search };
      const upstream = request({ ...endpoint, agent: false, method: req.method,
        headers: { ...headers(req.headers), host: url.host, connection: "close" } }, reply => {
        reply.on("error", () => res.destroy());
        if (!reply.statusCode || reply.statusCode < 200 || reply.statusCode > 599) {
          reply.destroy(); fail(502); return;
        }
        res.writeHead(reply.statusCode, { ...headers(reply.headers), connection: "close" });
        reply.pipe(res);
      });
      res.on("close", () => upstream.destroy());
      upstream.on("error", () => fail(502)).setTimeout(200_000, () => upstream.destroy());
      req.pipe(upstream);
    } catch { fail(403); }
  });
  server.on("connect", async (req, client, head) => {
    try {
      const raw = req.url ?? "";
      if (!/^(?:\[[\da-f:]+\]|[\w.-]+):\d{1,5}$/i.test(raw)) throw Error();
      const route = await target(new URL("https://" + raw));
      if (client.destroyed) return;
      const tunnel = (upstream: Socket, extra?: Buffer) => {
        if (client.destroyed || !allowed()) { upstream.destroy(); client.destroy(); return; }
        client.once("close", () => upstream.destroy());
        upstream.on("error", () => client.destroy()).on("close", () => client.destroy());
        upstream.setTimeout(200_000);
        upstream.once("timeout", () => upstream.destroy());
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (extra?.length) client.write(extra);
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      };
      if (route.kind === "internal") {
        const peer = connect(route.port, route.host);
        client.once("close", () => peer.destroy());
        peer.once("error", () => client.destroy()).setTimeout(15_000, () => peer.destroy());
        peer.once("connect", () => tunnel(peer));
        return;
      }
      // 独立构造 CONNECT，绝不透传 Worker 提供的认证头。上游确认后才向 Worker 应答。
      const pending = request({ ...proxy, method: "CONNECT", path: route.authority,
        headers: { host: route.authority }, agent: false });
      const cancel = () => pending.destroy();
      client.once("close", cancel);
      const unavailable = () => {
        if (!client.destroyed && !client.writableEnded)
          client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      };
      pending.once("error", unavailable);
      pending.setTimeout(15_000, () => pending.destroy(new Error("代理连接超时")));
      pending.once("connect", (reply, socket, extra) => {
        client.off("close", cancel);
        if (reply.statusCode !== 200) { socket.destroy(); unavailable(); return; }
        tunnel(socket, extra);
      });
      pending.end();
    } catch { client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); }
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(200_000);
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy()).once("close", () => sockets.delete(socket));
  });
  function close() {
    if (closed) return;
    closed = true;
    scope.signal?.removeEventListener("abort", close);
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  // Linux 的 Unix socket 路径上限很短，固定投影目录 fd，直到服务关闭。
  const fd = openSync(projection, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    server.listen("/proc/self/fd/" + fd + "/network.sock");
    await once(server, "listening");
  } catch (e) { closeSync(fd); throw e; }
  server.once("close", () => closeSync(fd));
  server.on("error", close);
  scope.signal?.addEventListener("abort", close, { once: true });
  if (scope.signal?.aborted) { close(); throw Error("委派已失效"); }
  return close;
}
