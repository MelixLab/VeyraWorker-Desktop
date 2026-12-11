export type Account = {name:string; sub?:string; username?:string; avatar?:string};
/** Model entries arrive as names today; objects are tolerated so a native build can
 *  carry provider/multiplier metadata without breaking the existing string list. */
export type ModelInfo = string | {id:string; name?:string; provider?:string; multiplier?:number};
export type Boot = {
  account:Account|null;
  models:ModelInfo[];
  paired:boolean;
  /** Native may publish a paired desktop origin/version; purely informational. */
  origin?:string;
};
export type Turn = {role:'user'|'assistant';content:string};
export type Session = {id:string; title:string; updatedAt?:number};
export type DetailMessage = {role:'user'|'assistant'; text:string; images?:string[];
  /** Optional native-authored tool/status/notice metadata (desktop parity when present). */
  kind?:'message'|'tool'|'notice'|'error'|'status'; tool?:string; status?:'running'|'ok'|'failed'; label?:string; detail?:string; busy?:boolean; action?:{label:string;run:()=>void}};
export type Detail = Session & {messages:DetailMessage[]};
/** A timeline row: real bridge messages plus locally derived tool/status rows. */
export type TurnItem =
  | {kind:'message'; role:'user'|'assistant'; text:string; images?:string[]}
  | {kind:'tool'; label:string; detail?:string; status?:'running'|'ok'|'failed'; images?:string[]}
  | {kind:'notice'|'error'|'status'; text:string; busy?:boolean; label?:string; action?:{label:string;run:()=>void}; images?:string[]};
type Methods = {bootstrap:Boot;login:unknown;logout:unknown;pair:unknown;openExternal:unknown;cloudChat:{text:string};cloudChatStream:{text:string};sessions:{sessions:Session[]};detail:Detail;create:{sessionId:string};send:{sessionId:string}};
/** Native opens a browser / scanner / OAuth consent UI, so these outlive a request timeout. */
const interactive = new Set<string>(['login', 'pair']);
declare global {interface Window {
  WorkHost?:{call(id:string,method:string,json:string):void};
  workReply:(id:string,ok:boolean,value:unknown)=>void;
  workEvent:(type:string,data:unknown)=>void;
}}
let seq=0;
const pending=new Map<string,(ok:boolean,value:unknown)=>void>();
window.workReply=(id,ok,value)=>pending.get(id)?.(ok,value);
window.workEvent=(type,data)=>window.dispatchEvent(new CustomEvent('work:'+type,{detail:data}));
export function call<K extends keyof Methods>(method:K,args:object={},onId?:(id:string)=>void):Promise<Methods[K]>{
  return new Promise((resolve,reject)=>{
    const host=window.WorkHost;
    if(!host){reject(new Error('此页面需要在 Work 安卓应用中打开。'));return;}
    const id=String(++seq);
    // The id is handed out before the native call so streamed deltas can be matched.
    onId?.(id);
    const timer=interactive.has(method)?undefined:setTimeout(()=>{pending.delete(id);reject(new Error('请求超时，请刷新确认状态。'));},120000);
    pending.set(id,(ok,value)=>{
      if(timer!==undefined)clearTimeout(timer);pending.delete(id);
      if(ok) resolve(value as Methods[K]);
      else reject(new Error(typeof value==='string'?value:'操作失败，请重试。'));
    });
    try {host.call(id,method,JSON.stringify(args));} catch(e){clearTimeout(timer);pending.delete(id);reject(e);}
  });
}
