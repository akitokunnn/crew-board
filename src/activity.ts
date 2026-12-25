import { isNoReply, type cli } from './cli'
import { parseInvocations } from './dispatch'
import { t } from './i18n'
import { isWaiting, type BoardRow, type Subagent } from './protocol'

// worktree ps 会给出 prompt、命令等原文。只在本轮解析，快照只留展示字段。
type Child={
  id:string; providerId?:string; kind?:string; state:string; membership?:string; outcome?:string
  name?:string; description?:string; agentType?:string; model?:string; parentChildWorkId?:string
  firstObservedAt?:number; startedAt?:number; settledAt?:number; totalTokens?:number
}
type Pane={
  orcaSessionId?:string; paneKey?:string; agentType?:string; conversationName?:string
  state:string; mainAgent?:{state:string}; activity?:{status?:string}; updatedAt:number; toolName?:string; toolInput?:string
  children?:Child[]; subagents?:Child[]; subagentObservation?:string
}
type Listing={worktrees:{agents?:Pane[]}[]; truncated?:boolean}
// 每台机器只留一个在途查询。其他列表先到时不等它，晚到的数据给下一轮用一次。
export function createActivityReader(read:typeof cli){
  let run:Promise<boolean>|undefined,pending=false,latest:{panes:Pane[];partial:boolean}|undefined
  return {
    /** 读完时给出是不是没等到回应。 */
    start():Promise<boolean>{
      if(run&&pending)return run
      pending=true
      return run=read<Listing>('worktree','ps','--limit','100').then(listing=>{
        const panes=listing.worktrees.flatMap(w=>w.agents??[]).map(p=>({
          orcaSessionId:p.orcaSessionId,paneKey:p.paneKey,agentType:p.agentType,conversationName:p.conversationName,
          state:p.state,mainAgent:p.mainAgent,activity:p.activity,updatedAt:p.updatedAt,children:p.children,subagents:p.subagents,
          subagentObservation:p.subagentObservation,toolName:p.toolName,toolInput:p.toolInput
        }))
        latest={panes,partial:!!listing.truncated||panes.some(a=>!a.children&&!a.subagents&&!a.subagentObservation)}
        return false
      }).catch(e=>{latest={panes:[],partial:true};return isNoReply(e)}).finally(()=>{pending=false})
    },
    take(warnings:string[],remote:boolean,agents:Map<string,number>){
      const sample=latest
      latest=undefined
      if(remote&&(!sample||sample.partial))warnings.push(t('远程子任务列表可能不完整'))
      return sample?.panes.filter(p=>p.orcaSessionId&&(!pending||agents.has(p.orcaSessionId))&&p.updatedAt>=(agents.get(p.orcaSessionId)??0))??[]
    }
  }
}
export function ownState(state:string|undefined,main?:string){
  return isWaiting(state)?state:main??state
}
// 工作区的 state 可能包含子任务。人机交互优先，其次看主代理本轮和 Orca 的 Agents 列表。
export function paneState(p:Pane){
  const state=ownState(p.state,p.mainAgent?.state),display=p.activity?.status
  if(isWaiting(state)||isWaiting(display)||display==='permission')return 'waiting'
  return display==='idle'?'idle':state
}
function statusOf(c:Child):Subagent['status']|undefined{
  if(c.membership==='settled')return 'done'
  if(c.state==='done')return c.membership==='live'?'idle':'done'
  if(c.state==='working'||c.state==='idle')return c.state
  if(isWaiting(c.state))return 'waiting-person'
}
function childrenOf(p:Pane){
  return (p.children??p.subagents?.map(c=>({...c,kind:'agent',providerId:c.id}))??[])
    .filter(c=>p.subagentObservation!=='unverifiable'||c.membership==='settled')
}

// 本机仍用会话文件做归属和历史。只有能对上 provider ID 的活动子代理才采用 Orca 的空闲、等待信号。
export function localChildStates(panes:Pane[]){
  const states=new Map<string,Subagent['status']>()
  for(const p of panes)for(const c of childrenOf(p)){
    const state=statusOf(c)
    if(c.kind==='agent'&&c.providerId&&(state==='idle'||state==='waiting-person'))states.set(c.providerId,state)
  }
  return states
}
export function applyChildStates(rows:BoardRow[],states:Map<string,Subagent['status']>){
  if(!states.size)return rows
  const status=(id:string)=>states.get(id.split(':').at(-1)!.replace(/^agent-/,''))
  return rows.map(r=>{
    if(r.id.startsWith('subagent:')&&r.status==='working')return {...r,status:status(r.id)??r.status}
    if(!r.subagents)return r
    return {...r,subagents:r.subagents.map(s=>s.status==='working'?{...s,status:status(s.id)??s.status}:s)}
  })
}

// 对端不需要装 Crew。命令预览被截断、只是普通命令或已脱离启动进程时，不猜外派的身份和结局。
function launches(command?:string){
  // Orca 的 AGENT_CHILD_WORK_LABEL_MAX_LENGTH 为 512，达到上限可能已被裁切。
  if(!command||command.length>=512||/…|\.\.\.$|\b(start-process|start-job|nohup|setsid)\b|&\s*$/i.test(command))return []
  return parseInvocations(command.replace(/\\/g,'/'))
}
export function remoteChildren(rows:BoardRow[],panes:Pane[]):BoardRow[]{
  const result=rows.slice(),seen=new Set<string>()
  for(const p of panes){
    const session=p.orcaSessionId
    if(!session||seen.has(session))continue
    seen.add(session)
    const parents=rows.filter(r=>r.sessionId===session||(!r.sessionId&&p.paneKey&&r.paneKey===p.paneKey)).sort((a,b)=>b.startedAt-a.startedAt)
    const parentAt=(at:number)=>parents.find(r=>r.startedAt<=at&&(!r.completedAt||at<=r.completedAt))
    const children=childrenOf(p)
    const title=p.conversationName||parents[0]?.title||t('未命名会话')
    const base={chatId:'session:'+session,chat:title,workspace:'',branch:'',model:'',effort:'',speed:'',note:''}
    const commands=children.filter(c=>c.kind==='command').flatMap(c=>launches(c.description).map((run,i)=>({run,c,i})))
    if(!commands.length&&p.subagentObservation!=='unverifiable'&&paneState(p)==='working'&&/^(Bash|shell|exec_command|powershell)$/i.test(p.toolName??'')){
      const c={id:'foreground-'+p.updatedAt,state:'working',firstObservedAt:p.updatedAt}
      launches(p.toolInput).forEach((run,i)=>commands.push({run,c,i}))
    }
    for(const {run,c,i} of commands){
      const startedAt=c.firstObservedAt,status=statusOf(c)
      if(!startedAt||!status||status==='done'&&!c.settledAt)continue
      const parent=parentAt(startedAt)
      result.push({...base,id:`dispatch:${session}:${c.id}:${i}`,agent:'dispatch·'+run.executor,title:run.title,model:run.model??'',effort:run.effort??'',speed:run.fast?'fast':'',
        owner:parent?parent.owner:session,chat:parent?.chat||title,chatId:parent?.chatId||base.chatId,status,startedAt,at:c.settledAt??startedAt,progressAt:startedAt,completedAt:c.settledAt,
        outcome:c.outcome==='failed'?'failed':c.outcome==='cancelled'?'aborted':undefined})
    }
    for(const c of children){
      const startedAt=c.firstObservedAt??c.startedAt,status=statusOf(c)
      if(c.kind!=='agent'||!startedAt||!status||status==='done'&&!c.settledAt)continue
      const child:Subagent={id:c.id,title:c.description||c.name||c.agentType||t('未命名任务'),type:c.agentType??'',model:c.model??'',status,
        startedAt,completedAt:c.settledAt,outcome:c.outcome==='cancelled'?'aborted':undefined,tokens:c.totalTokens,depth:c.parentChildWorkId?2:1}
      const parent=parentAt(startedAt)
      if(parent){
        const index=rows.indexOf(parent)
        result[index]={...result[index],subagents:[...result[index].subagents??[],child]}
      }else{
        result.push({...base,id:`subagent:${session}:${c.id}`,owner:session,title:child.title,agent:child.type||p.agentType||'',model:child.model,
          status,startedAt,at:c.settledAt??startedAt,progressAt:startedAt,completedAt:c.settledAt,tokens:child.tokens,outcome:child.outcome})
      }
    }
  }
  return result
}
