import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { t } from './i18n'
import { DAY, groupStatus, type BoardRow, type Subagent } from './protocol'
import type { Parsed } from './usage'

type Session={path:string;usage:Parsed}
type Workspace={id:string;path?:string;name?:string}
export type SubagentMeta={description?:string;agentType?:string;model?:string;pickedEffortModel?:string;spawnDepth?:number;finished?:boolean}

// Claude Code 把子代理记录写在 <会话>/subagents/agent-*.jsonl，旁边的 .meta.json 给名字、类型和是否已结束。
export function subagentOf(id:string,p:Parsed,m:SubagentMeta):Subagent|undefined{
  if(!m.description||p.first===undefined||p.last===undefined)return
  const done=m.finished===true
  return {id,title:m.description,type:m.agentType??'',model:m.pickedEffortModel??m.model??'',status:done?'done':'working',startedAt:p.first,
    completedAt:done?p.last:undefined,activityAt:done||p.pending?.length?undefined:p.last,tokens:p.context,depth:m.spawnDepth??1}
}
// 父会话是派活 worker 时挂到开始时间不晚于子代理的最近一次派活行；否则单独成一个会话行。
function ownerRow(rows:BoardRow[],parent:Parsed|undefined,startedAt:number){
  const owned=rows.filter(r=>parent?.dispatches.get(r.id)?.sessionId===r.sessionId).sort((a,b)=>b.startedAt-a.startedAt)
  return owned.find(r=>r.startedAt<=startedAt)??owned[0]
}
function sessionRow(id:string,parent:Parsed|undefined,subagents:Subagent[],workspaces:Workspace[]):BoardRow{
  const cwd=parent?.cwd,workspace=workspaces.find(w=>cwd&&w.path&&resolve(w.path).toLowerCase()===resolve(cwd).toLowerCase())
  const status=groupStatus(subagents),startedAt=Math.min(...subagents.map(s=>s.startedAt))
  const at=Math.max(...subagents.map(s=>s.completedAt??s.activityAt??s.startedAt)),completedAt=status==='done'?at:undefined
  return {id:`session:${id}`,title:parent?.title??t('未命名会话'),agent:'claude',model:'',effort:'',speed:'',chatId:`session:${id}`,chat:parent?.title??workspace?.name??'Claude Code',
    workspace:workspace?.name??'',branch:'',workspaceId:workspace?.id,status,note:'',startedAt,at,progressAt:at,completedAt,group:true,subagents}
}
export async function attachSubagents(rows:BoardRow[],sessions:Session[],workspaces:Workspace[],now:number):Promise<BoardRow[]>{
  const parents=new Map<string,Parsed>(),bySession=new Map<string,Subagent[]>()
  for(const {usage:p} of sessions)if(!p.child&&p.sessionId)parents.set(p.sessionId,p)
  for(const {path,usage:p} of sessions){
    if(!p.child||p.last===undefined||now-p.last>=DAY)continue
    const parentId=basename(dirname(dirname(path)));if(p.sessionId!==parentId)continue
    let meta:SubagentMeta;try{meta=JSON.parse(await readFile(path.replace(/\.jsonl$/,'.meta.json'),'utf8'))}catch{continue}
    const subagent=subagentOf(`${parentId}:${basename(path,'.jsonl')}`,p,meta);if(!subagent)continue
    bySession.set(parentId,[...bySession.get(parentId)??[],subagent])
  }
  const attached=new Map<string,Subagent[]>(),extra:BoardRow[]=[]
  for(const [id,subagents] of bySession){
    const parent=parents.get(id),orphans:Subagent[]=[]
    for(const s of subagents.sort((a,b)=>a.startedAt-b.startedAt)){const owner=ownerRow(rows,parent,s.startedAt);if(owner)attached.set(owner.id,[...attached.get(owner.id)??[],s]);else orphans.push(s)}
    if(orphans.length)extra.push(sessionRow(id,parent,orphans,workspaces))
  }
  return [...rows.map(r=>attached.has(r.id)?{...r,subagents:attached.get(r.id)}:r),...extra]
}
