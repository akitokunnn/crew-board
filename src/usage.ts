import { stat,readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { DAY, type BoardRow } from './protocol'
import { readNewLines,type Cursor,type Provider } from './local-transcripts'
type Usage={tokens?:number;speed?:'fast'}
type Entry={at:number;tokens:number;id?:string;fast?:boolean}
type DispatchUsage={sessionId:string;baseline:number;entries:Entry[]}
export type Parsed=Cursor&{dispatches:Map<string,DispatchUsage>;entries:Entry[];first?:number;end?:number;effort?:string;sessionId?:string;cwd?:string;title?:string;current?:string;total:number;fast:boolean;child:boolean}
export const createUsageState=(child=false):Parsed=>({offset:0,mtime:0,dispatches:new Map(),entries:[],total:0,fast:false,child})
const ms=(s:unknown)=>typeof s==='string'?Date.parse(s):typeof s==='number'?s:NaN
function dispatchMarker(text:string){
  if(!text.includes('You are working inside Orca')||!text.includes('Your task ID is:'))return
  const sessionId=text.match(/Your Orca session ID is:\s*orca_session_id:([\w-]+)/)?.[1],id=text.match(/--dispatch-id (ctx_[a-z0-9]+)/)?.[1]
  if(sessionId&&id)return {sessionId,id}
}
export function claudeTokens(usage:any):number|undefined{
  if(!usage||typeof usage.input_tokens!=='number'||typeof usage.output_tokens!=='number')return
  return usage.input_tokens+usage.output_tokens+(usage.cache_creation_input_tokens??0)+(usage.cache_read_input_tokens??0)
}
export function ingestUsage(result:Parsed,line:string,provider:Provider){
  if(provider==='codex'&&!/token_count|thread_settings_applied|Your Orca session ID is:/.test(line))return
  if(provider==='claude'&&!/"type":"assistant"|"type":"attachment"|"type":"user"|"type":"custom-title"|"type":"ai-title"/.test(line))return
  let j:any;try{j=JSON.parse(line)}catch{return}
  if(provider==='claude'){
    if(j.sessionId)result.sessionId=j.sessionId
    if(j.cwd)result.cwd=j.cwd
    if(j.type==='custom-title'&&j.customTitle)result.title=j.customTitle
    if(j.type==='ai-title'&&j.aiTitle&&!result.title)result.title=j.aiTitle
  }
  const at=ms(j.timestamp);if(!Number.isFinite(at))return
  const q=j.payload
  if((provider==='codex'&&j.type==='response_item'&&q?.type==='message'&&q.role==='user')||(provider==='claude'&&j.type==='user'&&!j.isSidechain)){
    const mark=dispatchMarker(line)
    if(mark){result.current=mark.id;if(!result.dispatches.has(mark.id))result.dispatches.set(mark.id,{sessionId:mark.sessionId,baseline:result.total,entries:[]})}
  }
  const current=result.current?result.dispatches.get(result.current):undefined
  if(provider==='codex'){
    if(q?.type==='thread_settings_applied')result.fast=['fast','ultrafast'].includes(q.thread_settings?.service_tier)
    if(q?.type==='token_count'&&typeof q.info?.total_token_usage?.total_tokens==='number'){
      result.total=q.info.total_token_usage.total_tokens;current?.entries.push({at,tokens:result.total,fast:result.fast})
    }
  }else{
    result.first=Math.min(result.first??at,at)
    if(j.type!=='assistant')return
    const tokens=claudeTokens(j.message?.usage)
    if(j.message?.stop_reason==='end_turn')result.end=at
    if(j.effort)result.effort=j.effort
    if(tokens!==undefined&&j.message?.id){
      const e={at,tokens,id:j.message.id,fast:j.message.usage.speed==='fast'}
      if(result.child)result.entries.push(e)
      else if(!j.isSidechain)current?.entries.push(e)
    }
  }
}
// 独立解析入口供测试；生产入口与 dispatch 共用同一次 JSONL 增量扫描。
export async function parseTranscript(path:string,provider:Provider,old?:Parsed):Promise<Parsed>{
  const s=await stat(path),p=old&&s.size>=old.offset?old:createUsageState(/[/\\]subagents[/\\]/.test(path))
  await readNewLines(path,p,s,line=>ingestUsage(p,line,provider),provider);return p
}
export function summed(entries:Entry[],end=Infinity):Usage{
  const messages=new Map<string,number>();let fast=false
  for(const e of entries)if(e.at<=end&&e.id){messages.set(e.id,Math.max(messages.get(e.id)??0,e.tokens));fast||=!!e.fast}
  return {tokens:messages.size?[...messages.values()].reduce((a,b)=>a+b,0):undefined,speed:fast?'fast':undefined}
}
export function dispatchUsage(parsed:Parsed,row:BoardRow,provider:Provider):Usage{
  const d=parsed.dispatches.get(row.id);if(!d||d.sessionId!==row.sessionId)return {}
  const end=row.completedAt??Infinity
  if(provider==='claude')return summed(d.entries,end)
  const entries=d.entries.filter(e=>e.at<=end);if(!entries.length)return {}
  const total=entries.at(-1)!.tokens-d.baseline
  return {tokens:total>=0?total:undefined,speed:entries.some(e=>e.fast)?'fast':undefined}
}
type LocalSession={path:string;provider:Provider;usage:Parsed}
type Workspace={id:string;path?:string;name?:string}
export async function enrichUsage(rows:BoardRow[],sessions:LocalSession[],workspaces:Workspace[],now:number):Promise<BoardRow[]>{
  const usageById=new Map<string,Usage>(),parents=new Map<string,Parsed>(),children:BoardRow[]=[]
  for(const {usage:p,provider} of sessions){
    if(provider==='claude'&&!p.child&&p.sessionId)parents.set(p.sessionId,p)
    for(const row of rows){const usage=dispatchUsage(p,row,provider);if(usage.tokens!==undefined||usage.speed)usageById.set(row.id,usage)}
  }
  for(const {path,usage:p} of sessions){
    if(!p.child||p.first===undefined||p.end===undefined||now-p.end>=DAY)continue
    const parentId=basename(dirname(dirname(path)));if(p.sessionId!==parentId)continue
    let m:any;try{m=JSON.parse(await readFile(path.replace(/\.jsonl$/,'.meta.json'),'utf8'))}catch{continue}
    if(m.finished!==true||!m.description||!m.agentType)continue
    const parent=parents.get(parentId),cwd=parent?.cwd??p.cwd,workspace=workspaces.find(w=>cwd&&w.path&&resolve(w.path).toLowerCase()===resolve(cwd).toLowerCase()),usage=summed(p.entries,p.end)
    children.push({id:`subagent:${parentId}:${basename(path,'.jsonl')}.meta.json`,title:m.description,agent:`子代理 · ${m.agentType}`,model:m.pickedEffortModel??m.model??'',effort:p.effort??'',speed:usage.speed??'',tokens:usage.tokens,chatId:`subagent:${parentId}`,chat:parent?.title??workspace?.name??'本机 Claude Code',workspace:workspace?.name??'',branch:'',workspaceId:workspace?.id,status:'done',note:'',startedAt:p.first,at:p.end,progressAt:p.end,completedAt:p.end})
  }
  return [...rows.map(r=>({...r,...(usageById.get(r.id)??{}),speed:usageById.get(r.id)?.speed??r.speed})),...children]
}
