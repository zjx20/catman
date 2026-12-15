import { connect, createServer } from "node:net";
import { once } from "node:events";

export const proxyPort = 18792;
export const proxyOrigin = "http://127.0.0.1:" + proxyPort;

// 只在 Worker 回环地址提供标准代理入口。权限校验与目标地址解析均留在控制面。
export async function startDelegateProxy(socketPath: string, port = proxyPort) {
  const proxy = createServer(client => {
    const remote = connect(socketPath);
    const close = () => { client.destroy(); remote.destroy(); };
    client.on("error", close).on("close", close);
    remote.on("error", close).on("close", close);
    client.pipe(remote).pipe(client);
  });
  proxy.maxConnections = 16;
  proxy.listen(port, "127.0.0.1");
  await once(proxy, "listening");
  return proxy;
}
