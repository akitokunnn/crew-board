import { stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { type BoardRow, type War } from './protocol'
import { inputTitle,warOf } from './war'
import { readNewLines,type Cursor,type Provider } from './local-transcripts'
import { attachSubagents,type Titles } from './subagents'
type Usage={tokens?:number;speed?:'fast'}
type Entry={at:number;tokens:number;id?:string;fast?:boolean}
/** war：这次派活的任务书带的 war 标记；declared：这次派活期间本会话自己宣布开的 war（它是领头）。 */
type DispatchUsage={sessionId:string;baseline:number;entries:Entry[];war?:War;declared?:War}
/** Codex 子代理的派生信息（来自其会话第一条 session_meta 的 thread_spawn）；from 之前是从父会话复制来的历史。 */
export type Spawn={parent:string;root:string;depth:number;name:string;nickname?:string;role?:string;from:number}
/** 子代理记录（child）另记：last 最后一条记录时间，context 最新一条回复的上下文总量（与 Claude Code/Orca 显示一致），pending 尚无结果的工具调用，interrupted 最后一条是被打断的标记；Codex 子代理另有 spawn、在跑的 turns 和 model。prompt 是首条用户消息的摘要，用于认出启动器起的会话。
 *  war：会话开头（第一条回复之前）的输入带的 war 标记；declared：不在派活里时本会话自己宣布开的 war；replied：已有回复。
 *  inputTitle：Codex 会话首条用户输入得出的标题，会话没在 session_index 里起名时用。 */
export type Parsed=Cursor&{dispatches:Map<string,DispatchUsage>;entries:Entry[];first?:number;end?:number;effort?:string;sessionId?:string;cwd?:string;title?:string;current?:string;total:number;fast:boolean;child:boolean;last?:number;context?:number;pending?:string[];interrupted?:boolean;prompt?:string;spawn?:Spawn;turns?:string[];model?:string;war?:War;declared?:War;replied?:boolean;inputTitle?:string}
export const createUsageState=(child=false):Parsed=>({offset:0,mtime:0,dispatches:new Map(),entries:[],total:0,fast:false,child,...(child?{pending:[]}:{})})
function trackTools(result:Parsed,content:unknown){
  if(!Array.isArray(content))return
  for(const c of content){
    if(c?.type==='tool_use'&&c.id)result.pending!.push(c.id)
    if(c?.type==='tool_result')result.pending=result.pending!.filter(id=>id!==c.tool_use_id)
  }
}
export const promptKey=(text:string)=>createHash('sha256').update(text.replace(/\r\n/g,'\n').trim()).digest('hex')
// 消息正文：Claude 是字符串或 text 块，Codex 是 input_text / output_text 块；工具调用与结果不算。
const messageText=(content:unknown)=>typeof content==='string'?content:Array.isArray(content)?content.map((c:any)=>(c?.type==='text'||c?.type==='input_text'||c?.type==='output_text')&&typeof c.text==='string'?c.text:'').join('\n'):''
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
export function ingestUsage(result:Parsed,line:string,provider:Provider,parse:()=>any=()=>JSON.parse(line)){
  if(provider==='codex'&&!result.spawn&&!/token_count|thread_settings_applied|Your Orca session ID is:|"type":\s*"(?:session_meta|UserMessage)"|"role":\s*"assistant"|War: \d{8}/.test(line))return
  if(provider==='claude'&&!/"type":\s*"(?:assistant|attachment|user|custom-title|ai-title)"/.test(line))return
  let j:any;try{j=parse()}catch{return}
  if(provider==='claude'){
    if(j.sessionId)result.sessionId=j.sessionId
    if(j.cwd)result.cwd=j.cwd
    if(j.type==='custom-title'&&j.customTitle)result.title=j.customTitle
    if(j.type==='ai-title'&&j.aiTitle&&!result.title)result.title=j.aiTitle
    if(!result.child&&result.prompt===undefined&&j.type==='user'&&!j.isSidechain&&typeof j.message?.content==='string')result.prompt=promptKey(j.message.content)
  }
  // 只认第一条 session_meta：子代理会话随后还会复制父会话的 session_meta 与历史。
  if(provider==='codex'&&j.type==='session_meta'){
    if(result.sessionId===undefined){
      codexMeta(result,j.payload)
      const at=ms(j.timestamp)
      if(result.spawn&&Number.isFinite(at))result.first=result.last=at
    }
    return
  }
  // 真正的用户输入是 UserMessage 项；response_item 里的 user 消息还混有 AGENTS.md 和环境说明。
  if(provider==='codex'&&!result.child&&j.payload?.type==='item_completed'&&j.payload.item?.type==='UserMessage')result.inputTitle??=inputTitle(messageText(j.payload.item.content))
  if(result.spawn&&typeof j.ordinal==='number'&&j.ordinal<result.spawn.from)return
  const at=ms(j.timestamp);if(!Number.isFinite(at))return
  if(result.spawn){ingestCodexChild(result,j,at);return}
  const q=j.payload
  const role=provider==='codex'?(j.type==='response_item'&&q?.type==='message'?q.role:undefined):j.isSidechain?undefined:j.type
  const content=provider==='codex'?q?.content:j.message?.content
  if(role==='user'){
    const mark=dispatchMarker(line)
    if(mark){result.current=mark.id;if(!result.dispatches.has(mark.id))result.dispatches.set(mark.id,{sessionId:mark.sessionId,baseline:result.total,entries:[],war:warOf(messageText(content))})}
    else if(!result.replied&&!result.child)result.war??=warOf(messageText(content))
  }
  if(role==='assistant'){
    result.replied=true
    const declared=result.child?undefined:warOf(messageText(content)),d=result.current?result.dispatches.get(result.current):undefined
    if(declared){if(d)d.declared??=declared;else result.declared??=declared}
  }
  const current=result.current?result.dispatches.get(result.current):undefined
  if(provider==='codex'){
    if(q?.type==='thread_settings_applied')result.fast=['fast','ultrafast'].includes(q.thread_settings?.service_tier)
    if(q?.type==='token_count'&&typeof q.info?.total_token_usage?.total_tokens==='number'){
      result.total=q.info.total_token_usage.total_tokens;current?.entries.push({at,tokens:result.total,fast:result.fast})
    }
  }else{
    result.first=Math.min(result.first??at,at)
    // 子代理被停掉（主人在界面停、主会话 TaskStop）时 Claude Code 只在末尾写一条打断标记，meta 不一定记 finished/stoppedByUser；之后再有记录说明又被续上了。
    if(result.child){result.last=Math.max(result.last??at,at);trackTools(result,j.message?.content);result.interrupted=j.type==='user'&&messageText(j.message?.content).startsWith('[Request interrupted by user')}
    if(j.type!=='assistant')return
    const tokens=claudeTokens(j.message?.usage)
    if(j.message?.stop_reason==='end_turn')result.end=at
    if(j.effort)result.effort=j.effort
    if(tokens!==undefined&&j.message?.id){
      const e={at,tokens,id:j.message.id,fast:j.message.usage.speed==='fast'}
      if(result.child)result.context=tokens
      else if(!j.isSidechain)current?.entries.push(e)
    }
  }
}
function codexMeta(result:Parsed,p:any){
  if(typeof p?.id!=='string')return
  result.sessionId=p.id;if(typeof p.cwd==='string')result.cwd=p.cwd
  const spawn=p.source?.subagent?.thread_spawn
  if(typeof spawn?.parent_thread_id!=='string')return
  const path=typeof spawn.agent_path==='string'?spawn.agent_path:''
  result.spawn={parent:spawn.parent_thread_id,root:typeof p.session_id==='string'?p.session_id:spawn.parent_thread_id,depth:typeof spawn.depth==='number'?spawn.depth:1,
    name:path.split('/').filter(Boolean).at(-1)??'',nickname:spawn.agent_nickname??undefined,role:spawn.agent_role??undefined,from:typeof p.subagent_history_start_ordinal==='number'?p.subagent_history_start_ordinal:0}
  result.child=true;result.pending=[];result.turns=[]
}
// Codex 子代理：task_started/task_complete/turn_aborted 记在跑的 turn，token_count 的 last_token_usage 是最新上下文。
function ingestCodexChild(result:Parsed,j:any,at:number){
  const q=j.payload??{}
  result.first=Math.min(result.first??at,at);result.last=Math.max(result.last??at,at)
  if(q.type==='thread_settings_applied'&&typeof q.thread_settings?.model==='string')result.model=q.thread_settings.model
  if(q.type==='task_started'&&q.turn_id)result.turns!.push(q.turn_id)
  if((q.type==='task_complete'||q.type==='turn_aborted')&&q.turn_id){result.turns=result.turns!.filter(id=>id!==q.turn_id);result.end=at}
  if(q.type==='token_count'&&typeof q.info?.last_token_usage?.total_tokens==='number')result.context=q.info.last_token_usage.total_tokens
  if(j.type==='response_item'&&q.call_id){
    if(q.type==='function_call'||q.type==='custom_tool_call')result.pending!.push(q.call_id)
    if(q.type==='function_call_output'||q.type==='custom_tool_call_output')result.pending=result.pending!.filter(id=>id!==q.call_id)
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
export async function enrichUsage(rows:BoardRow[],sessions:LocalSession[],workspaces:Workspace[],now:number,titles?:Titles):Promise<BoardRow[]>{
  const usageById=new Map<string,Usage>()
  const wars=new Map<string,Pick<BoardRow,'war'|'lead'>>()
  for(const {usage:p,provider} of sessions)for(const row of rows){
    const usage=dispatchUsage(p,row,provider);if(usage.tokens!==undefined||usage.speed)usageById.set(row.id,usage)
    // 派活的任务书带 war 标记即为成员；没带但在这次派活里宣布开 war 的是领头。
    const d=p.dispatches.get(row.id);if(!d||d.sessionId!==row.sessionId)continue
    if(d.war)wars.set(row.id,{war:d.war});else if(d.declared)wars.set(row.id,{war:d.declared,lead:true})
  }
  return attachSubagents(rows.map(r=>({...r,...(usageById.get(r.id)??{}),speed:usageById.get(r.id)?.speed??r.speed,...wars.get(r.id)})),sessions,workspaces,now,titles)
}
