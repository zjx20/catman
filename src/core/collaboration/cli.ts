// Thin worker client. No command can approve a request.
const [cmd, id, arg] = process.argv.slice(2);
const group = "groups/" + encodeURIComponent(id ?? "");
const routes:Record<string,string> = {
  models:"models", request:"requests", list:"groups", status:group, send:group+"/batches",
  events:group+"/events?after="+encodeURIComponent(arg ?? "0"),
  result:group+"/messages/"+encodeURIComponent(arg ?? ""),
  cancel:group+"/messages/"+encodeURIComponent(arg ?? "")+"/cancel",
  remove:group+"/members/"+encodeURIComponent(arg ?? "")+"/close", close:group+"/close",
};
async function run() {
  if (!cmd || !Object.hasOwn(routes,cmd) ||
      (!["models","list","request"].includes(cmd) && !id) ||
      (["result","cancel","remove"].includes(cmd) && !arg)) {
    throw Error("catman-collab models | list | request < JSON | status GROUP | send GROUP < JSON | events GROUP [CURSOR] | result GROUP MESSAGE | cancel GROUP MESSAGE | remove GROUP MEMBER | close GROUP");
  }
  const token = process.env.CATMAN_RUNTIME_TOKEN;
  if (!token) throw Error("请在普通聊天运行环境内调用");
  let body:string|undefined;
  if (cmd==="request" || cmd==="send") {
    const chunks:Buffer[]=[];
    let bytes=0;
    for await (const part of process.stdin) {
      if ((bytes+=part.length)>1024*1024) throw Error("请求超过 1 MiB");
      chunks.push(part);
    }
    body=JSON.stringify(JSON.parse(Buffer.concat(chunks).toString()));
  } else if (["cancel","remove","close"].includes(cmd)) body="{}";
  const response=await fetch(process.env.CATMAN_API_BASE+"/api/runtime/collab/"+routes[cmd],{
    method:body ? "POST" : "GET",body,headers:{"X-Catman-Runtime":token,"content-type":"application/json"},
    redirect:"error",signal:AbortSignal.timeout(20_000)
  });
  const text=await response.text();
  if (!response.ok) throw Error("HTTP "+response.status+" "+text);
  console.log(text);
}
run().catch(e=>{console.error(String(e));process.exitCode=1;});
export {};
