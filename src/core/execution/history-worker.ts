import { queryHistory, type HistoryQuery } from "./history-query.js";

process.once("message",(input:HistoryQuery)=>{
  try { process.send?.({text:queryHistory(input)}); }
  catch (err) {
    const msg=err instanceof Error && !("path" in err) && !(err instanceof SyntaxError) ?
      err.message.slice(0,160) : "检索失败，请检查正则表达式和会话范围";
    process.send?.({error:msg});
  } finally { process.disconnect?.(); }
});
