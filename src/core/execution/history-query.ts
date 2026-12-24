import { parseArgs } from "node:util";
import type { ExecutionContext, ContextPaths } from "./contexts.js";
import { clip, historyRows, type HistoryRow } from "./history.js";

export type HistorySource = { c:ExecutionContext; paths:ContextPaths };
export type HistoryQuery = { sources:HistorySource[]; current:string; args:string[] };
const flag = (short:string)=>({type:"boolean" as const,short});
const str = (short?:string)=>({type:"string" as const,...(short?{short}:{})});
function integer(value:string|undefined,fallback:number,max:number,min=0) {
  if (value===undefined) return fallback;
  if (!/^\d+$/.test(value) || +value>max || +value<min) throw Error("数字参数应在 "+min+" 到 "+max+" 之间");
  return +value;
}
function time(value:string|undefined,fallback:number) {
  if (!value) return fallback;
  const n=Date.parse(value);
  if (!Number.isFinite(n)) throw Error("日期无效");
  return n;
}
const idOf=(s:HistorySource)=>s.c.logicalId ?? s.c.sdkSessionId;
type Hit={session:string; n?:number; at?:string; engine?:string; role?:string; text:string; match?:boolean};

export function queryHistory({sources,current,args}:HistoryQuery):string {
  const {values:v,positionals:[command,...rest]}=parseArgs({args,allowPositionals:true,options:{
    session:str("s"),all:flag("a"),regex:flag("E"),fixed:flag("F"),ignore:flag("i"),
    limit:str("m"),context:str("C"),after:str("A"),before:str("B"),count:flag("c"),
    list:flag("l"),role:str(),engine:str(),since:str(),until:str(),offset:str(),
    chars:str(),start:str(),json:{type:"boolean"},
  }});
  const search=command==="search";
  if (!["sessions","tail","range","get","checkpoints","search"].includes(command??"")) throw Error("未知命令，请使用 --help");
  if ((v.session!==undefined && (!v.session || v.all)) || (v.fixed && v.regex) || (v.count && v.list))
    throw Error("参数冲突或会话 ID 为空");
  if (v.all && (command==="get" || command==="range")) throw Error("编号仅在会话内唯一，请用 -s 指定会话");
  if (rest.length!==(command==="range"?2:command==="tail" && rest.length?1:command==="get"||search?1:0)) throw Error("参数数量不正确");
  const limit=integer(v.limit,command==="checkpoints"?5:20,100,1);
  const skip=integer(v.offset,0,10000000);
  const start=integer(v.start,0,128000);
  const chars=integer(v.chars,12000,32000,1024);
  const around=integer(v.context,0,20);
  const before=integer(v.before,around,20),after=integer(v.after,around,20);
  const since=time(v.since,0),until=time(v.until,Infinity);
  const from=command==="range"||command==="get" ? integer(rest[0],0,1e9,1):0;
  const end=command==="range"?integer(rest[1],0,1e9,from):command==="get"?from:Infinity;
  const tail=command==="tail" || command==="checkpoints";
  const take=command==="tail"?integer(rest[0],limit,100,1):limit;
  if (tail && skip>500) throw Error("倒序查询最多跳过 500 条，请缩短日期范围");
  const pattern=rest[0]??"";
  if (search && (!pattern || pattern.length>512)) throw Error("检索表达式限 1 到 512 字符");
  const re=search ? new RegExp(v.regex ? pattern : pattern.replace(/[.*+?^$(){}|[\]\\]/g,"\\$&"),v.ignore?"imu":"mu"):undefined;
  const scope=sources.filter(s=>v.session ? [idOf(s),s.c.sdkSessionId,...s.c.previousSessionIds??[]].some(id=>id.startsWith(v.session!))
    : v.all || command==="sessions" || s.c.id===current).sort((a,b)=>b.c.lastActivityAt-a.c.lastActivityAt);
  if (v.session && scope.length!==1) throw Error("会话不可用或前缀不唯一");
  const hits:Hit[]=[];
  let used=0,more=false,seen=0,returned=0,nextStart=0;
  const recent:Hit[]=[];
  const emit=(hit:Hit)=>{
    if (more) return;
    const size=(h:Hit)=>JSON.stringify(h).length+2;
    if (used+size(hit)>chars-180) {
      if (hits.length) { more=true; return; }
      let n=hit.text.length;
      while(n>0 && size(hit)>chars-200) { n=Math.floor(n*0.8); hit.text=hit.text.slice(0,n).replace(/[\uD800-\uDBFF]$/,""); }
      nextStart=start+hit.text.length;
      more=true;
    }
    used+=size(hit); hits.push(hit);
  };
  for(const source of scope) {
    if (more) break;
    const session=idOf(source);
    let count=0,preview="",remaining=0,last=0,rows=0;
    const engines=new Set<string>(),prior:HistoryRow[]=[];
    const hit=(r:HistoryRow,idx=-1):Hit=>({
      session,n:r.n,engine:r.engine,role:r.role,at:new Date(r.at).toISOString(),
      text:command==="checkpoints" ? (r.text?"有摘要，"+r.text.length+" 字":"无摘要") :
        search ? clip(r.text.slice(Math.max(0,idx-100)),300) : r.text.slice(start),
      ...(search?{match:idx>=0}:{}),
    });
    const show=(r:HistoryRow,idx=-1)=>{
      if (r.n<=last) return;
      last=r.n; emit(hit(r,idx));
    };
    for(const r of historyRows(source.paths,source.c)) {
      if (more || r.n>end) break;
      if (r.n<from || r.at<since || r.at>until) continue;
      if (command==="sessions") {
        rows++; engines.add(r.engine);
        if (!preview && r.role==="user") preview=clip(r.text,70);
        continue;
      }
      const filter=(!v.role || v.role===r.role) && (!v.engine || v.engine===r.engine);
      if (tail) {
        if (filter && (command!=="checkpoints" || r.role==="checkpoint")) {
          const h=hit(r);
          h.text=clip(h.text,chars);
          recent.push(h);
          recent.sort((a,b)=>b.at!.localeCompare(a.at!) || b.n!-a.n!);
          if (recent.length>take+skip+1) recent.pop();
        }
        continue;
      }
      if (search) {
        const idx=filter?r.text.search(re!):-1;
        if (idx>=0) {
          count++;
          if (v.list) break;
          if (v.count) continue;
          if (seen++>=skip) {
            if (returned>=take) {more=true;break;}
            for (const prev of prior) show(prev);
            show(r,idx); returned++; remaining=after;
          }
        } else if (remaining>0) {show(r); remaining--;}
        if (before) {prior.push(r);if(prior.length>before) prior.shift();}
      } else if (filter && seen++>=skip) {
        if (returned++>=take) {more=true;break;}
        show(r);
      }
    }
    if (command==="sessions" || (search && (v.list || v.count) && count)) {
      if (seen++<skip) continue;
      if (returned++>=take) {more=true;break;}
      emit(command==="sessions"?
        {session,at:new Date(source.c.lastActivityAt).toISOString(),engine:[...engines].join(","),text:rows+" 条 "+preview}:
        {session,text:v.list?"":String(count)});
    }
  }
  if (tail) {
    for (const r of recent.slice(skip,skip+take)) emit(r);
    if (command==="tail") hits.reverse();
    more ||= recent.length>take+skip;
  }
  if (v.count && search && !hits.length && !skip) emit({session:"",text:"0"});
  const hint=more ? command==="get" ? "结果截断，继续使用 --start "+nextStart :
    "结果截断，使用 --offset 跳过已读条目，或按会话和编号 get 查看详情" : undefined;
  return v.json ? JSON.stringify({hits,more,hint}) :
    [...hits.map(h=>[h.session,h.n?"#"+h.n:"",h.at,h.engine,h.role,h.match===false?"-":"",h.text].filter(Boolean).join(" ")),hint].filter(Boolean).join("\n")||"无匹配记录";
}
