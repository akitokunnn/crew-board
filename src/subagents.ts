import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { t } from './i18n'
import { DAY, STUCK_AFTER, groupStatus, type BoardRow, type Subagent } from './protocol'
import type { Provider } from './local-transcripts'
import type { Parsed } from './usage'

type Session={path:string;provider:Provider;usage:Parsed}
type Workspace={id:string;path?:string;name?:string}
/** 会话标题：Claude Code 写在会话里，Codex 另记在 ~/.codex/session_index.jsonl。 */
export type Titles=Map<string,string>
export type SubagentMeta={description?:string;agentType?:string;model?:string;pickedEffortModel?:string;spawnDepth?:number;finished?:boolean;stoppedByUser?:boolean}

// Claude Code 把子代理记录写在 <会话>/subagents/agent-*.jsonl，旁边的 .meta.json 给名字、类型和是否已结束。
// 被停掉的子代理没有正常完成：meta 可能写 stoppedByUser，也可能什么都不写（被主会话停掉时），记录末尾都有打断标记。
export function subagentOf(id:string,p:Parsed,m:SubagentMeta):Subagent|undefined{
  if(!m.description||p.first===undefined||p.last===undefined)return
  const stopped=m.stoppedByUser===true||p.interrupted===true,done=m.finished===true||stopped
  return {id,title:m.description,type:m.agentType??'',model:m.pickedEffortModel??m.model??'',status:done?'done':'working',...stopped?{outcome:'aborted' as const}:{},startedAt:p.first,
    completedAt:done?p.last:undefined,activityAt:done||p.pending?.length?undefined:p.last,tokens:p.context,depth:m.spawnDepth??1}
}
// Codex 子代理是独立的 rollout 会话；没有在跑的 turn 且至少结束过一次才算完成，被追加任务后重新算在干。
export function codexSubagentOf(p:Parsed):Subagent|undefined{
  const s=p.spawn;if(!s||!p.sessionId||p.first===undefined||p.last===undefined)return
  const done=!p.turns?.length&&p.end!==undefined
  return {id:`${s.root}:${p.sessionId}`,title:s.name||s.nickname||p.sessionId,type:[s.nickname,s.role].filter(Boolean).join(' · '),model:p.model??'',status:done?'done':'working',startedAt:p.first,
    completedAt:done?p.end:undefined,activityAt:done||p.pending?.length?undefined:p.last,tokens:p.context,depth:s.depth}
}
async function claudeSubagent(path:string,p:Parsed):Promise<[string,Subagent]|undefined>{
  const parentId=basename(dirname(dirname(path)));if(p.sessionId!==parentId)return
  let meta:SubagentMeta;try{meta=JSON.parse(await readFile(path.replace(/\.jsonl$/,'.meta.json'),'utf8'))}catch{return}
  const subagent=subagentOf(`${parentId}:${basename(path,'.jsonl')}`,p,meta);if(subagent)return [`claude:${parentId}`,subagent]
}
// Claude 退出时可能没有写回 tool_result。只在登记表可读时判断进程消失，信号 0 只探测 PID。
async function liveClaudeSessions(path:string){
  const dir=resolve(dirname(path),'../../../../sessions'),live=new Set<string>()
  try{
    for(const file of await readdir(dir)){
      if(!/^\d+\.json$/.test(file))continue
      const {pid,sessionId}=JSON.parse(await readFile(join(dir,file),'utf8'))
      if(!Number.isSafeInteger(pid)||pid<=0||!sessionId)return
      try{process.kill(pid,0)}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')continue}
      live.add(sessionId)
    }
    return live
  }catch{return}
}
// 父会话是派活 worker 时挂到子代理开始时间落在其起止区间内的那次派活；落不进任何一次就不挂（单独成会话行）。
// 必须确有这次派活的记录：外派行没有 sessionId，不能让 undefined===undefined 把它们都当成本会话的派活。
function ownerRow(rows:BoardRow[],key:string,parent:Parsed|undefined,startedAt:number){
  const launched=rows.filter(r=>r.transcript===key&&r.startedAt<=startedAt&&(r.completedAt===undefined||startedAt<=r.completedAt)).sort((a,b)=>b.startedAt-a.startedAt)
  if(launched.length)return launched[0]
  const owned=rows.filter(r=>{const d=parent?.dispatches.get(r.id);return !!d&&d.sessionId===r.sessionId}).sort((a,b)=>b.startedAt-a.startedAt)
  return owned.find(r=>r.startedAt<=startedAt&&(r.completedAt===undefined||startedAt<=r.completedAt))
}
// 会话行：不是派活、只承载子代理的聊天；或宣布开 war 的领头会话（可能还没有子代理）。
function sessionRow(key:string,parent:Parsed|undefined,subagents:Subagent[],workspaces:Workspace[],titles:Titles,now:number):BoardRow{
  const [agent,id]=key.split(/:(.*)/),cwd=parent?.cwd,workspace=workspaces.find(w=>cwd&&w.path&&resolve(w.path).toLowerCase()===resolve(cwd).toLowerCase())
  const status=groupStatus(subagents),startedAt=Math.min(parent?.first??now,...subagents.map(s=>s.startedAt))
  const at=Math.max(startedAt,...subagents.map(s=>s.completedAt??s.activityAt??s.startedAt)),completedAt=status==='done'?at:undefined,title=parent?.title??titles.get(key)??parent?.inputTitle
  const war=parent?.war?{war:parent.war}:parent?.declared?{war:parent.declared,lead:true}:{}
  return {id:`session:${id}`,title:title??t('未命名会话'),agent,model:'',effort:'',speed:'',chatId:`session:${id}`,chat:title??workspace?.name??(agent==='codex'?'Codex':'Claude Code'),
    workspace:workspace?.name??'',branch:'',workspaceId:workspace?.id,status,note:'',startedAt,at,progressAt:at,completedAt,group:true,subagents,transcript:key,...war}
}
// 连父会话记录都找不到、判断不出归属的子代理：自己单独成一行，不挂任何父级。
function subagentRow(key:string,s:Subagent):BoardRow{
  const agent=s.type.replace(/-/g,' ').replace(/^./,c=>c.toUpperCase())||(key.startsWith('codex:')?'Codex':'Claude Code')
  return {id:`subagent:${s.id}`,title:s.title,agent,model:s.model,effort:'',speed:'',tokens:s.tokens,chatId:'',chat:'',workspace:'',branch:'',status:s.status==='done'?'done':'working',note:'',
    startedAt:s.startedAt,at:s.completedAt??s.activityAt??s.startedAt,progressAt:s.startedAt,activityAt:s.activityAt,completedAt:s.completedAt}
}
export async function attachSubagents(rows:BoardRow[],sessions:Session[],workspaces:Workspace[],now:number,titles:Titles=new Map()):Promise<BoardRow[]>{
  const parents=new Map<string,Parsed>(),bySession=new Map<string,Map<string,Subagent>>()
  let claudeSessions:Promise<Set<string>|undefined>|undefined
  for(const {provider,usage:p} of sessions)if(!p.child&&p.sessionId)parents.set(`${provider}:${p.sessionId}`,p)
  for(const {path,provider,usage:p} of sessions){
    if(!p.child||p.last===undefined||now-p.last>=DAY)continue
    // Codex 的孙代理也记着根会话 session_id，直接挂到根会话所属的行。
    const found=provider==='claude'?await claudeSubagent(path,p):p.spawn?[`codex:${p.spawn.root}`,codexSubagentOf(p)] as const:undefined
    if(!found?.[1])continue
    const [key,subagent]=found,children=bySession.get(key)??new Map<string,Subagent>()
    if(provider==='claude'&&subagent.status==='working'&&p.pending?.length&&now-p.last>=STUCK_AFTER){
      const live=await (claudeSessions??=liveClaudeSessions(path))
      if(live&&!live.has(p.sessionId!))subagent.activityAt=p.last
    }
    const old=children.get(subagent.id)
    if(!old||(old.completedAt??old.activityAt??old.startedAt)<=(subagent.completedAt??subagent.activityAt??subagent.startedAt))children.set(subagent.id,subagent)
    bySession.set(key,children)
  }
  const attached=new Map<string,Subagent[]>(),extra:BoardRow[]=[]
  for(const [key,subagents] of bySession){
    const parent=parents.get(key),orphans:Subagent[]=[]
    for(const s of [...subagents.values()].sort((a,b)=>a.startedAt-b.startedAt)){const owner=ownerRow(rows,key,parent,s.startedAt);if(owner)attached.set(owner.id,[...attached.get(owner.id)??[],s]);else orphans.push(s)}
    if(!parent)extra.push(...orphans.map(s=>subagentRow(key,s)));else if(orphans.length)extra.push(sessionRow(key,parent,orphans,workspaces,titles,now))
  }
  // 领头不是派活，没有子代理时也要在它的 War Room 里占一行。
  const linked=new Set([...rows,...extra].map(r=>r.transcript))
  for(const [key,p] of parents)if(p.declared&&!p.war&&!p.dispatches.size&&!linked.has(key))extra.push(sessionRow(key,p,[],workspaces,titles,now))
  return [...rows.map(r=>attached.has(r.id)?{...r,subagents:attached.get(r.id)}:r),...extra]
}
// Codex 桌面版把会话标题追加在 session_index.jsonl（同一会话改名会追加新行，取最后一条）；文件没变就沿用上次结果。
export function createCodexTitles(home:string){
  const path=join(home,'.codex','session_index.jsonl');let cached={mtime:-1,titles:new Map() as Titles}
  return async():Promise<Titles>=>{
    try{
      const s=await stat(path);if(s.mtimeMs===cached.mtime)return cached.titles
      const titles:Titles=new Map()
      for(const line of (await readFile(path,'utf8')).split(/\r?\n/)){try{const j=JSON.parse(line);if(typeof j.id==='string'&&typeof j.thread_name==='string'&&j.thread_name.trim())titles.set(`codex:${j.id}`,j.thread_name.trim())}catch{/* 未写完的行 */}}
      cached={mtime:s.mtimeMs,titles};return titles
    }catch{return new Map()}
  }
}
