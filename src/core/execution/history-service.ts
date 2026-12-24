import { fork } from "node:child_process";
import type { ContextStore } from "./contexts.js";
import { delegated } from "../mcp/delegation.js";

let busy=false;
// 正则与遍历都隔离在短命子进程中。全站串行，限制堆和运行时间，绝不将表达式交给 shell。
export async function lookup(store:ContextStore,user:string,current:string,args:unknown):Promise<string> {
  if (busy) throw Error("历史检索忙，请稍后重试");
  if (!Array.isArray(args) || args.length>40 || args.some(a=>typeof a!=="string" || a.length>1024))
    throw Error("参数无效");
  if (delegated(user) || store.get(current,user)?.kind!=="chat") throw Error("仅普通聊天可检索");
  const sources=store.all(user).filter(c=>c.kind==="chat" && (c.sdkStarted || c.id===current))
    .map(c=>({c,paths:store.paths(c)}));
  busy=true;
  try {
    return await new Promise<string>((resolve,reject)=>{
      const ts=import.meta.url.endsWith(".ts");
      const child=fork(new URL(ts?"history-worker.ts":"history-worker.js",import.meta.url),[],{
        execArgv:["--max-old-space-size=64",...(ts?["--import","tsx"]:[])],
        env:{TZ:process.env.TZ},stdio:["ignore","ignore","ignore","ipc"],
      });
      const timer=setTimeout(()=>{child.kill("SIGKILL");reject(Error("检索超时，请缩小范围或简化正则"));},6000);
      child.once("message",(m:{error?:string;text:string})=>{
        if (m.error) reject(Error(m.error)); else resolve(m.text);
      });
      child.once("error",()=>reject(Error("检索进程不可用")));
      child.once("close",()=>{clearTimeout(timer);reject(Error("检索中断，请缩小范围"));});
      child.send({sources,current,args});
    });
  } finally {busy=false;}
}
