import { applyChildStates, localChildStates, paneState, createActivityReader, remoteChildren } from './activity'
import { t } from './i18n'
import { cli, isNoReply, isUnreachable } from './cli'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Behind, BoardRow, MainSession, Report, War } from './protocol'
import { warOf } from './war'
import { freeSessions, mergeTasks, type BotWorks, type Holder, type Task } from './roster'
import { DAY, STUCK_AFTER, activeStatus, isSettled, isWaiting, running } from './protocol'
import { createDispatchReader } from './dispatch'
import { createQueue, LOCAL_MAX, type Queue } from './queue'
import { existsSync } from 'node:fs'
import { relative, isAbsolute } from 'node:path'
import { CORE_KEY,packedGet,packedSet,type CacheStore } from './cache'

export type Bot = { id: string; name: string; server?: { name: string; on: string } }
type BotList = { bots: Bot[]; unreachable?: { name?: string }[] }
/** linked：bot work list 漏了、从事项里补的。 */
export type Work = { linked?: boolean; idle?: boolean; id: string; title: string; agent: string; state: string; dispatchId: string; workspace?: string; server?: string | null; pr?: string | null; startedAt: number; progressNote?: string; progressUpdatedAt?: number; source?: { title?: string; source?: string } }
/** 从列表里消失、还没记下结束时间的派活：哪个 bot 的、什么时候开始找的、问过几次还没结束。 */
type Left = { bot: string; work: Work; at: number; asked?: number }
/** 带 latest 时，其余字段写的都是最新那条派活。 */
export type ItemLink = { kind: string; ref: string; latest?: string | null; title?: string; agent?: string | null; host?: string | null; startedAt?: number; settledAt?: number | null; state?: string; report?: Report | null; reason?: string | null; pr?: string | null }
export type Item = { uid?:string; number: number; title: string; status?:string; chat?: { id: string; title: string; kind?: string }; links: ItemLink[]; question?: string | { text?:string; body?:string; decisions?:{question:string}[] } | null; updatedAt?: number }
export type Worker = { asking?:boolean; activity?:string; dispatchId?:string; agentTerminalHandle?: string; resource?: { worktreeId?: string; endpointIncarnation?: string }; projection?: { provider?: { id?: string; model?: string }; workspace?: { id?: string } } }
export type Launch = {model?:string|null;effort?:string|null;speed?:string|null}
export type Detail = { dispatch?: { status?: string; assigneePaneKey?: string; completedAt?: string | null; progressNote?: string; progressUpdatedAt?: string | number; followUpOf?:string|null }; worker?: { agentTerminalHandle?:string; worktreeId?:string; startOptions?: { launch?: { effective?: Launch } } }; projection?:Worker['projection']; terminalResource?: { worktreeId?:string; endpointIncarnation?:string; terminalHandle?:string } }
export type Agent = { orcaSessionId: string; paneKey?: string; state?: string; updatedAt?: number; kind?: string; worktreeId?:string; title?:string; workspace?:string }
export type Workspace = { id: string; name: string; branch: string | null; path?: string; projectId?: string | null }
export type TerminalAgent = { terminalId: string | null; sessionId?: string | null; state: string; stateStartedAt: number }
export type History = { state?:string; entries?:{ kind:string; name?:string; state?:string }[]; limited?:boolean }
export type OpenTarget = 'terminal' | 'worker' | 'workspace'
/** kept：没等到回应、但有旧数据或默认值可用的，整轮读成了才显示。 */
/** unreachable：bot list 报的不可达主机名（配对时存的名字），由 hosts 写成警告，已单独提示连不上的不重复写。 */
export type SourceResult={rows:BoardRow[];warnings:string[];limits?:string[];kept?:string[];unreachable?:string[];behind?:Behind[];seen?:Record<string,number>;observedAt:number;sessions?:MainSession[]}
type LocalReader={load(now:number,workspaces:Workspace[],rows:BoardRow[],store?:CacheStore,hints?:string[]):Promise<BoardRow[]>}
/** core=false 只重读本机会话（tokens、外派），沿用上次 Orca CLI 结果；fresh：手动刷新，不用缓存的 bot 列表；late：全部主机模式下慢主机晚到时补推合并结果；covered：另外单独读的配对主机名，bot 列表说它们不可达时不为此反复重读；filled：本机的详情在后台补到了，再用 rebuild 读一次就能拿到；rebuild：只拿已经读到的重拼，不发任何列表命令；wanted：还要不要这台机器的数据，停用或切走后后台补读就此停下，已经发出的让它跑完。 */
export type LoadOptions={core?:boolean;rebuild?:boolean;fresh?:boolean;covered?:string[];late?:(result:SourceResult)=>Promise<void>;filled?:()=>void;wanted?:()=>boolean}
export type Source = {
  localRows?(orca:OrcaWorkerApi,rows:BoardRow[],hints:string[]):Promise<BoardRow[]>
  prepare?(orca:OrcaWorkerApi):Promise<void>;load(orca: OrcaWorkerApi,onCore?:(result:SourceResult)=>Promise<void>,options?:LoadOptions): Promise<SourceResult>; open(orca: OrcaWorkerApi, row: BoardRow): Promise<OpenTarget>; openReport?(orca:OrcaWorkerApi,path:string):Promise<void>; openPanel(): Promise<unknown> }
// 事项所在的 bot 聊天（主题聊天 chat、Home 聊天 home）就是那个主会话，ID 与 Orca 会话 ID 相同。
const sessionChat=(chat?:Item['chat']):chat is NonNullable<Item['chat']>=>!!chat&&(!chat.kind||chat.kind==='chat'||chat.kind==='home')
const CACHE = 10*60*1000
const LIMIT = 100
const workspaceKey = (id:string) => id.replace(/\\/g,'/').replace(/::([A-Z]:.*)$/i,(_m,p:string)=>'::'+p.toLowerCase())
export function workspaceIndex(workspaces:Workspace[]) {
  const byId = new Map<string,Workspace>()
  for(const w of workspaces) {
    byId.set(w.id,w)
    if(w.projectId&&w.path) byId.set(workspaceKey(`${w.projectId}::${w.path}`),w)
  }
  return (id?:string) => id ? byId.get(workspaceKey(id)) : undefined
}
function date(value?: string | number | null): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (!value) return undefined
  const ms = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + 'Z' : value)
  return Number.isFinite(ms) ? ms : undefined
}
// 同一 bot 内统一按来源标题筛选，未关联事项也不会产生第二个同名选项。
function chatInfo(bot:Bot,item?:Item,work?:Work) {
  const title=item?.chat?.title || work?.source?.title || work?.workspace || ''
  return {bot:bot.name,chatId:title?`${bot.id}:${title}`:'',chat:title?`${bot.name} · ${title}`:''}
}
export function taskTitle(work:Work,item?:Item,agent?:Agent) {
  if(!/^(new messages|new chat|新消息|新聊天)$/i.test(work.title.trim()))return work.title
  return agent?.title && !/^(new messages|new chat|新消息|新聊天)$/i.test(agent.title.trim()) ? agent.title : item ? `#${item.number} ${item.title}${t('（重派）')}` : `${work.source?.title ?? t('未命名任务')}${t('（重派）')}`
}
export const launchOf=(d?:Detail)=>d?.worker?.startOptions?.launch?.effective
export function sameWorker(a?:Detail,b?:Detail) {
  const aa=a?.terminalResource,bb=b?.terminalResource
  const ah=aa?.terminalHandle??a?.worker?.agentTerminalHandle,bh=bb?.terminalHandle??b?.worker?.agentTerminalHandle
  return aa?.endpointIncarnation&&bb?.endpointIncarnation ? aa.endpointIncarnation===bb.endpointIncarnation : !!(ah&&ah===bh)
}
// 沿 followUpOf 回溯同一 worker 的首发配置；lookup 可直接读缓存，也可补查。
export async function inheritedLaunch(detail:Detail|undefined,lookup:(id:string)=>Detail|undefined|Promise<Detail|undefined>):Promise<Launch|undefined> {
  const own=launchOf(detail),result={...own}
  const visited=new Set<string>();let prior=detail?.dispatch?.followUpOf
  while(prior&&(!result.model||!result.effort)&&!visited.has(prior)){
    visited.add(prior);const d=await lookup(prior);if(!sameWorker(detail,d))break
    const config=launchOf(d);result.model||=config?.model;result.effort||=config?.effort;result.speed||=config?.speed
    prior=d?.dispatch?.followUpOf
  }
  return result
}
export function mergeRow(bot: Bot, work: Work, item?: Item, link?: ItemLink, worker?: Worker, detail?: Detail, workspace?: Workspace, agent?: Agent, terminal?: TerminalAgent, activityAt?: number, observedCompletion?:number, inherited?:Launch): BoardRow {
  const effective = inherited??launchOf(detail)
  const settled = isSettled(work.state)
  const knownCompletion=settled?date(link?.settledAt ?? detail?.dispatch?.completedAt):undefined
  const completedAt = settled ? knownCompletion ?? observedCompletion : undefined
  const activity = isWaiting(worker?.activity) ? worker?.activity : terminal?.state ?? agent?.state ?? worker?.activity ?? work.state
  const status = settled ? 'done' : activeStatus(activity,work.idle,worker?.asking)
  const progressAt = Math.max(work.progressUpdatedAt ?? 0, date(detail?.dispatch?.progressUpdatedAt) ?? 0, work.startedAt)
  const report = link?.report ?? (link?.pr || work.pr ? { subject: t('查看 PR'), body: '', url: link?.pr ?? work.pr ?? undefined } : undefined)
  const progress = work.progressNote?.trim() || detail?.dispatch?.progressNote?.trim()
  const note = settled ? report?.subject || link?.reason || progress || t('已结束') : ''
  const agentAt = date(terminal?.stateStartedAt) ?? date(agent?.updatedAt)
  const since = settled ? undefined : status==='idle' ? agentAt : status==='working' ? Math.max(progressAt, agentAt ?? 0) : agentAt ?? progressAt
  return { id: work.dispatchId, title: taskTitle(work,item,agent), agent: work.agent || worker?.projection?.provider?.id || '',
    model: effective?.model || worker?.projection?.provider?.model || '', effort: effective?.effort || '', speed:effective?.speed==='fast'?'fast':'',
    ...chatInfo(bot,item,work), workspace: workspace?.name ?? work.workspace ?? '', branch: workspace?.branch ?? '',
    workspaceId: workspace?.id, terminalId: terminal?.terminalId ?? undefined, sessionId: agent?.orcaSessionId ?? (worker?.resource?.endpointIncarnation?.startsWith('structured:') ? worker.resource.endpointIncarnation.slice(11) : undefined),
    paneKey: agent?.paneKey ?? detail?.dispatch?.assigneePaneKey, terminalHandle: worker?.agentTerminalHandle,
    status, note, progress:settled?undefined:progress, startedAt:work.startedAt, at: settled ? completedAt ?? work.startedAt : Math.max(progressAt, activityAt ?? 0), progressAt, activityAt, since, completedAt, durationKnown:settled?knownCompletion!==undefined:undefined,
    outcome:['failed','cancelled','canceled','stopped','abandoned'].includes(work.state)?'failed':undefined,report: report ?? undefined }
}
// 不看 TUI 文本。只用明确匹配的会话更新时间；达到阈值时还需最新聊天/终端历史证实没有执行中的工具。
export function activityEvidence(agent:Agent|undefined,progressAt:number,now:number,history?:History):number|undefined {
  const at=date(agent?.updatedAt)
  if(at===undefined || at<=0 || agent?.state!=='working') return undefined
  if(now-Math.max(progressAt,at)<STUCK_AFTER)return at
  const tools=history?.entries?.filter(e=>e.kind==='tool')
  if(history?.state!=='working'||!tools?.length)return undefined
  if(tools.some(e=>!e.state||!['completed','failed','cancelled','canceled'].includes(e.state)))return undefined
  return at
}
export function resolvePluginKey(plugins:{pluginKey:string;status?:string;panels?:{id:string}[]}[]) {
  const matches=plugins.filter(p=>p.pluginKey.endsWith('.crew-board')&&p.panels?.some(panel=>panel.id==='crew-board'))
  const running=matches.filter(p=>p.status==='running')
  const candidates=running.length?running:matches
  if(candidates.length!==1)throw new Error(t('无法唯一识别 Crew 插件'))
  return candidates[0].pluginKey
}
export function createSource(readCli:typeof cli=cli,clock=Date.now,local:LocalReader|null=createDispatchReader(),coreKey=CORE_KEY,queue:Queue=local?createQueue(LOCAL_MAX):run=>run()): Source {
  // 采集用的列表命令。点击跳转直接用 readCli，不排队。配对主机由 remotes 安排，这里也不排。
  const list=((...args:string[])=>queue(()=>readCli(...args))) as typeof cli
  type CachedDetail={value?:Detail;at:number;settled:boolean}
  type CoreCache={botCache?:BotList;botAt:number;details:[string,CachedDetail][];completion:[string,number][];previouslyActive:string[];pluginKey?:string;reports?:[string,string|null][];wars?:[string,War|null][];open?:[string,Left][];replaced?:[string,Left][]}
  let botCache:CoreCache['botCache'],botAt=0,pluginKey:string|undefined,restoring:Promise<void>|undefined,keyPending:Promise<string>|undefined
  const details=new Map<string,CachedDetail>(),completion=new Map<string,number>(),previouslyActive=new Set<string>()
  // dispatchId → worker_done 带的 reportPath；null 表示确认没有，不再查。
  const reports=new Map<string,string|null>()
  // dispatchId → 它所属的 war（沿续派链找到的）；null 表示确认不在 war 里。任务书不会变，读过就不再读。
  const wars=new Map<string,War|null>()
  // 任务书读过、自己没写 war 标记的，还差续派关系才知道归谁；ended：已结束的问过几次。
  const unmarked=new Set<string>(),endedAsked=new Map<string,number>()
  // 行和主会话每次现拼：同一份列表，后台补到的详情随时能用上。
  let lastCore:{read():Promise<{rows:BoardRow[];sessions:MainSession[]}>;warnings:string[];limits:string[];unreachable:string[];observedAt:number;workspaces:Workspace[]}|undefined
  // 补详情一次只有一轮在跑；来了新列表就换成新的清单，已经补到的不会重读。
  let filling:Promise<void>|undefined,plan:(()=>Promise<void>)|undefined,got=false
  const start=(fill:()=>Promise<void>)=>{
    plan=fill
    return filling??=(async()=>{while(plan){const f:()=>Promise<void>=plan;await f();if(plan===f)plan=undefined}})().finally(()=>{filling=undefined})
  }
  // 每个 bot 上次读到的派活和事项，这一轮没读到时先用着。配对主机只用事项的：派活决定谁在干，要整份读到。
  type Lists={works?:Work[];items?:{items:Item[];nextCursor?:string;counts?:{needs_you?:number}};waiting?:Item[]}
  const lastLists=new Map<string,Lists>()
  // 上一轮没结束的派活。续派后 bot work list 只留新的一条，旧的移到 replaced，补到结束时间再列进已完成。都存盘，重启后接着追。
  let open=new Map<string,Left>()
  const replaced=new Map<string,Left>()
  // 上一轮在用、却没有派活行的 worker。
  let strays=new Set<string>()
  // 安静太久的会话最近一次读到的记录；updatedAt 没变就还有效。
  const histories=new Map<string,{updatedAt:number;readAt:number;history?:History}>(),asking=new Map<string,Promise<Detail|undefined>>()
  // 聊天 ID → 所属 bot 和「bot · 聊天标题」；looked 记下已经问过 bot chats 的会话，不反复查；没问成的下一轮列表再问。
  const chatTitles=new Map<string,{bot:string;title:string}>(),looked=new Set<string>(),askAgain=new Set<string>()
  // 主会话第一次列出来的时刻。
  const listed=new Map<string,number>()
  // 文件事件不等 CLI 返回，但同一份会话游标只能串行更新。
  let reading=Promise.resolve()
  const activity=createActivityReader(list)
  let childStates:ReturnType<typeof localChildStates>=new Map()
  const readLocal=(orca:OrcaWorkerApi,rows:BoardRow[],hints?:string[])=>{
    if(!local)return Promise.resolve(rows)
    const run=reading.then(()=>local.load(clock(),lastCore?.workspaces??[],rows,orca.storage,hints)).then(rows=>applyChildStates(rows,childStates))
    reading=run.then(()=>{},()=>{})
    return run
  }
  const restore=(orca:OrcaWorkerApi)=>restoring??=(async()=>{
    const c=(await packedGet<CoreCache>(orca.storage,coreKey))?.value;if(!c)return
    botCache=c.botCache;botAt=c.botAt;pluginKey=c.pluginKey
    for(const [id,d] of c.details)details.set(id,d)
    for(const [id,t] of c.completion)completion.set(id,t)
    for(const id of c.previouslyActive)previouslyActive.add(id)
    for(const [id,path] of c.reports??[])reports.set(id,path)
    for(const [id,war] of c.wars??[])wars.set(id,war)
    for(const [id,x] of c.open??[])open.set(id,x)
    for(const [id,x] of c.replaced??[])replaced.set(id,x)
  })()
  const findKey=()=>pluginKey?Promise.resolve(pluginKey):keyPending??=(async()=>{
    try{return pluginKey=resolvePluginKey((await readCli<{plugins:{pluginKey:string;status?:string;panels?:{id:string}[]}[]}>('plugin','list')).plugins)}finally{keyPending=undefined}
  })()
  // 仅保存 board 所需元数据，绝不把 worker-show 完整记录或任务正文存进缓存。
  function compact(d:Detail):Detail{
    const x=d.dispatch,w=d.worker,p=d.projection,r=d.terminalResource
    return {dispatch:x&&{status:x.status,assigneePaneKey:x.assigneePaneKey,completedAt:x.completedAt,progressNote:x.progressNote,progressUpdatedAt:x.progressUpdatedAt,followUpOf:x.followUpOf},worker:w&&{agentTerminalHandle:w.agentTerminalHandle,worktreeId:w.worktreeId,startOptions:{launch:{effective:launchOf(d)}}},projection:p&&{provider:p.provider&&{id:p.provider.id,model:p.provider.model},workspace:p.workspace&&{id:p.workspace.id}},terminalResource:r&&{worktreeId:r.worktreeId,endpointIncarnation:r.endpointIncarnation,terminalHandle:r.terminalHandle}}
  }
  let lastCoreSaved=''
  async function persistCore(orca:OrcaWorkerApi){
    const value:CoreCache={botCache,botAt,details:[...details],completion:[...completion],previouslyActive:[...previouslyActive],pluginKey,reports:[...reports],wars:[...wars],open:[...open],replaced:[...replaced]}
    const sig=JSON.stringify(value);if(sig!==lastCoreSaved&&await packedSet(orca.storage,coreKey,sig))lastCoreSaved=sig
  }
  // 只在有新结算的 dispatch 时读一次收件箱（只读，不改已读状态），取 worker_done 的 reportPath。
  async function findReports(ask:typeof cli,settled:{id:string;at?:number}[]){
    const missing=settled.filter(x=>!reports.has(x.id));if(!missing.length)return
    let inbox:{messages?:{type?:string;payload?:unknown}[]}
    try{inbox=await ask('orchestration','inbox','--full','--limit','200')}catch{return}
    const found=new Map<string,string>()
    for(const m of inbox.messages??[])if(m.type==='worker_done'){
      try{const p=typeof m.payload==='string'?JSON.parse(m.payload):m.payload;if(typeof p?.dispatchId==='string'&&typeof p.reportPath==='string'&&p.reportPath.trim())found.set(p.dispatchId,p.reportPath.trim())}catch{/* 非 JSON payload */}
    }
    const at=clock()
    // 刚结算的可能还没收到 worker_done，一分钟内下轮再查。
    for(const x of missing){const path=found.get(x.id);if(path)reports.set(x.id,path);else if(x.at===undefined||at-x.at>60000)reports.set(x.id,null)}
  }
  return {
    localRows:readLocal,
    async prepare(orca){await restore(orca);void queue(findKey,true).catch(()=>{})},
    async load(orca,onCore,options) {
      await restore(orca)
      // 有 bot 主机不可达时每轮都完整重读，主机恢复后下一轮就去掉警告、补上它的数据。
      const missing=()=>botCache?.unreachable?.some(u=>!options?.covered?.includes(u.name??''))
      if(lastCore&&(options?.rebuild||options?.core===false&&!missing())){
        const {warnings,limits,unreachable,observedAt}=lastCore,{rows,sessions}=await lastCore.read()
        return {rows:await readLocal(orca,rows),warnings,limits,unreachable,observedAt,sessions}
      }
      const now=clock(),warnings:string[]=[],limits:string[]=[],unreachable:string[]=[],seen=new Set<string>(),terminalByWorkspace=new Map<string,TerminalAgent[]>()
      for(const id of askAgain)looked.delete(id)
      askAgain.clear()
      let partial=false
      // 补读的命令都走这里，排在列表后面：发之前看这一轮的清单还算不算数、数据还要不要。没发出去的按连不上报，不会被当成问过一次。
      const stale=()=>plan!==fill||options?.wanted?.()===false
      const ask=((...args:string[])=>queue(async()=>{if(stale())throw Object.assign(new Error('stale'),{code:'remote_runtime_unavailable'});return readCli(...args)},true)) as typeof cli
      const unlisted=strays
      // 配对主机没回应的不直接警告：这一轮整份不用时，由 remotes 合成一条提示。
      const kept:string[]=[],fail=(e:unknown,warning:string,to=warnings)=>{(local||!isNoReply(e)?to:kept).push(warning)}
      const botsPromise=(async()=>{
        if(!botCache||now-botAt>=CACHE||options?.fresh||missing()){try{botCache=await list('bot','list');botAt=now}catch(e){if(!botCache&&(local||!isNoReply(e)))throw e;fail(e,t('bot 列表读取失败，使用上次发现的 bot'))}}
        unreachable.push(...(botCache?.unreachable??[]).map(u=>u.name||'?'))
        // 配对主机上的 bot 也在列表里，但 bot work / item 只认本机 bot。
        return botCache?.bots.filter(b=>!b.server)??[]
      })()
      // 事项停在等你定的聊天。派活读不到时也要有，不放在 context 里。
      const asks=new Set<string>()
      // 缓存 bot 列表已在内存时，三个常规 CLI 查询并行，不再串成 agent -> work/item 两轮。
      const contextPromise=(async()=>{
        type Context=BotWorks&{reused:boolean}
        const readBot=async(bot:Bot):Promise<{context?:Context;warnings:string[];limits:string[]}>=>{
          const warnings:string[]=[],limits:string[]=[]
          let reused=false,lost:{error:unknown}|undefined
          try{
            const last=lastLists.get(bot.id)??{},reuse=(e:unknown)=>{const text=`${bot.name}${t(' 的列表暂不可读，沿用上次的')}`;if(!warnings.includes(text))fail(e,text,warnings)}
            const [w,i]=await Promise.all([
              list<{items:Work[]}>('bot','work','list','--bot',bot.id).catch(e=>{if(!local||!last.works){lost={error:e};return {items:[]}}partial=reused=true;reuse(e);return {items:last.works}}),
              list<NonNullable<Lists['items']>>('bot','item','list','--bot',bot.id,'--all','--limit',String(LIMIT)).catch(e=>{if(last.items)reuse(e);else fail(e,`${bot.name}${t(' 报告关联暂不可读')}`,warnings);return last.items})
            ]).then(([w,i])=>{lastLists.set(bot.id,{...last,works:lost?last.works:w.items,items:i});return [w,i??{items:[],nextCursor:undefined}] as const})
            for(const {chat} of i.items)if(sessionChat(chat))chatTitles.set(chat.id,{bot:bot.name,title:`${bot.name} · ${chat.title}`})
            // 事项按最近动静排，久没动的待答问题会被挤出这一页；总数对不上才另查一次，只补待答的聊天。
            let waiting=i.items.filter(x=>x.status==='needs_you')
            if((i.counts?.needs_you??0)>waiting.length){
              const more=await list<{items:Item[]}>('bot','item','list','--bot',bot.id,'--status','needs_you','--limit',String(LIMIT)).then(r=>r.items,e=>{if(last.waiting?.length)reuse(e);else fail(e,`${bot.name}${t('：')}${t('暂时看不全谁在干、谁在等你、谁卡住')}`,warnings);return undefined})
              // 查到就以它为准（空的也算）；没查到才在这一页之外沿用上次的。
              waiting=more??[...waiting,...(last.waiting??[]).filter(x=>!i.items.some(y=>y.number===x.number))]
              if(more){
                for(const {chat} of more)if(sessionChat(chat))chatTitles.set(chat.id,{bot:bot.name,title:`${bot.name} · ${chat.title}`})
              }
            }
            lastLists.set(bot.id,{...lastLists.get(bot.id),waiting})
            for(const x of waiting)if(x.question&&sessionChat(x.chat))asks.add(x.chat.id)
            // 派活没读到就到此为止，这个 bot 的事项和聊天归属已经记下了。
            if(lost)throw lost.error
            // 只有真的截掉了 24 小时内的记录才提示，旧历史超过上限不算。
            const lastItem=i.items.at(-1);if(i.nextCursor&&lastItem?.updatedAt&&now-lastItem.updatedAt<DAY)limits.push(`${bot.name}${t(' 较早完成的任务可能没有报告')}`)
            const linked=new Map<string,{item:Item;link:ItemLink}>(),existing=new Set(w.items.map(x=>x.dispatchId)),chatByTitle=new Map<string,string|null>()
            for(const {chat} of i.items)if(sessionChat(chat)){
              // 同名聊天不止一个时，没关联事项的派活不靠标题认主会话。
              const known=chatByTitle.get(chat.title);chatByTitle.set(chat.title,known===undefined||known===chat.id?chat.id:null)
            }
            for(const item of i.items)for(const link of item.links)if(link.kind==='dispatch'){
              if(link.latest)linked.set(link.latest,{item,link});if(!link.latest||!existing.has(link.latest))linked.set(link.ref,{item,link})
            }
            const works=w.items.slice()
            for(const item of i.items)for(const l of item.links)if(l.kind==='dispatch'){
              const id=l.latest??l.ref
              if(existing.has(id)||l.host||!l.title||!l.startedAt||!(l.state==='working'||isSettled(l.state)&&l.settledAt&&now-l.settledAt<DAY))continue
              existing.add(id);works.push({linked:true,id,dispatchId:id,title:l.title,agent:l.agent??'',state:l.state!,startedAt:l.startedAt,source:{title:item.chat?.title}})
            }
            works.sort((a,b)=>b.startedAt-a.startedAt)
            const doneAt=(x:Work)=>linked.get(x.dispatchId)?.link.settledAt??date(details.get(x.dispatchId)?.value?.dispatch?.completedAt)??completion.get(x.dispatchId)
            // 超过 24 小时的不显示，但详情要留着：靠它的结束时间才知道不用再读，删了下一轮又会逐条重读。
            for(const x of works)if(details.has(x.dispatchId))seen.add(x.dispatchId)
            const active=works.filter(x=>!isSettled(x.state)),recent=works.filter(x=>isSettled(x.state)).filter(x=>{const at=doneAt(x);return at===undefined||now-at<DAY}),done=recent.slice(0,LIMIT)
            // 列表按开始时间倒序；被截掉的第一条之前那条仍在 24 小时内（完成时间不早于开始），才说明真的少显示了。
            const edge=done.at(-1);if(recent.length>LIMIT&&edge&&now-(doneAt(edge)??edge.startedAt)<DAY)limits.push(`${bot.name}${t(' 一天内完成超过 {} 条，更早的可能没列全').replace('{}',String(LIMIT))}`)
            const candidates=[...active,...done]
            // Orca 重启时在跑的 dispatch 会短暂报结束，恢复后同一个 ID 又在干：之前看到的结束时间要作废，否则一直算已完成。
            for(const work of candidates){
              const id=work.dispatchId
              seen.add(id)
              if(isSettled(work.state)){
                if(previouslyActive.delete(id))completion.set(id,now)
              }else{
                if(!reused&&!work.linked&&details.get(id)?.settled){details.delete(id);reports.delete(id)}
                previouslyActive.add(id);completion.delete(id)
              }
            }
            return {context:{bot,candidates,linked,chatByTitle,reused},warnings,limits}
          }catch(e){partial=true;fail(e,`${bot.name}${t(' 不可达，暂不计入该 bot')}`,warnings);return {warnings,limits}}
        }
        // 三个一批同时读，再多容易把 Orca 压到超时。结果按 bot 顺序合并，警告不会因为谁先读完而换位。
        const contexts:Context[]=[],bots=await botsPromise
        for(let i=0;i<bots.length;i+=3)for(const r of await Promise.all(bots.slice(i,i+3).map(readBot))){
          if(r.context)contexts.push(r.context)
          warnings.push(...r.warnings);limits.push(...r.limits)
        }
        return contexts
      })()
      const children=activity.start()
      // worker-list 的 activity 和 attention 只用本轮结果，不能复用首发时缓存的 worker-show。
      type ActiveWorker={dispatchId:string;agentTerminalHandle?:string;resource?:Worker['resource'];projection?:Worker['projection']&{stage?:{activity?:string};attention?:{categories?:string[]}}}
      let active:Promise<ActiveWorker[]>|undefined,nextPage:string|null|undefined,paged=false
      const byDispatch=new Map<string,ActiveWorker>()
      const workerPage=async(cursor?:string)=>{
        const r=await list<{workers?:ActiveWorker[];page?:{nextCursor?:string|null}}>('orchestration','worker-list','--terminal-state','active','--full','--limit','100',...cursor?['--cursor',cursor]:[]).catch(()=>undefined),workers=r?.workers??[]
        nextPage=r?.page?.nextCursor;for(const w of workers)byDispatch.set(w.dispatchId,w)
        return workers
      }
      const sessionOf=(w:ActiveWorker)=>w.resource?.endpointIncarnation?.match(/^structured:(.+)/)?.[1]
      // 一页最多 100 个，先给最近派的。第一帧只用第一页，之后才接着翻。
      const activeWorkers=async()=>{
        const workers=await (active??=workerPage())
        while(paged&&nextPage)workers.push(...await workerPage(nextPage))
        return workers
      }
      const agentList=list<{agents:Agent[];truncated?:boolean}>('agent','list').catch(e=>{fail(e,t('暂时看不全谁在干、谁在等你、谁卡住'));return {agents:[],truncated:false}})
      // 本机有认不出的会话在跑就一定要读 worker-list，不等各个 bot；配对主机可能读到一半掉线，不抢着多发。排在 agent list 后面：同时读的话，两条命令之间刚启动的 worker 会被当成主会话。
      const mine=new Set([...details.values()].flatMap(({value:d})=>[d?.terminalResource?.endpointIncarnation?.replace(/^structured:/,''),d?.dispatch?.assigneePaneKey]))
      if(local)void agentList.then(l=>{if(l.agents.some(a=>a.state!=='done'&&!mine.has(a.orcaSessionId)&&!(a.paneKey&&mine.has(a.paneKey))))void activeWorkers()})
      const [listing,{workspaces},contexts]=await Promise.all([
        agentList,orca.host.call('workspace.list').catch(()=>{warnings.push(t('暂时读不到工作区，点任务可能打不开'));return {workspaces:[],truncated:false}}),contextPromise
      ])
      // 还没读到详情的派活，会话、工作区和模型先用 worker-list 的。
      const checkWorkers=contexts.some(c=>c.candidates.some(w=>w.idle||!isSettled(w.state)&&(w.linked||!local||!details.get(w.dispatchId)?.value)))
      if(checkWorkers)await activeWorkers()
      // 配对主机的子任务只有这一个来源，等它读完；本机有会话文件，不等。
      if(!local)await children
      const panes=activity.take(warnings,!local,new Map(listing.agents.map(a=>[a.orcaSessionId,a.updatedAt??0])))
      const bySession=new Map(panes.filter(p=>p.orcaSessionId).map(p=>[p.orcaSessionId,p]))
      const agents=listing.agents.map(a=>{
        const pane=bySession.get(a.orcaSessionId)
        return pane?{...a,state:paneState(pane),updatedAt:pane.updatedAt}:a
      })
      if(listing.truncated)warnings.push(t('agent 太多，可能漏掉在等你或卡住的'))
      const findWorkspace=workspaceIndex(workspaces),agentBySession=new Map(agents.map(a=>[a.orcaSessionId,a]))
      // 每条派活只有一份，显示、去重和补详情都从这里出。补到详情后会变，每次现算。
      const left=({bot,work:w}:Task):Left=>({bot:bot.id,at:now,work:{id:w.id,dispatchId:w.dispatchId,title:w.title,agent:w.agent,state:w.state,startedAt:w.startedAt,workspace:w.workspace,source:w.source}})
      const merged=()=>mergeTasks(contexts,id=>byDispatch.has(id),id=>details.get(id)?.value?.dispatch?.followUpOf)
      const endOf=(id:string)=>date(details.get(id)?.value?.dispatch?.completedAt),gaveUp=(x:Left)=>(x.asked??0)>=5
      // 只读 replaced，不增删：上一轮的补读还没收尾时也会来拼，它手上的列表已经过时。
      const roster=():Task[]=>{
        const {tasks}=merged(),ids=new Set(tasks.map(x=>x.work.dispatchId))
        for(const [id,x] of replaced){
          const d=details.get(id)?.value?.dispatch,at=endOf(id),context=contexts.find(c=>c.bot.id===x.bot);seen.add(id)
          if(at&&context&&!ids.has(id)&&now-at<DAY)tasks.push({bot:context.bot,chatByTitle:context.chatByTitle,work:{...x.work,idle:undefined,state:isSettled(d?.status)?d!.status!:'completed'},item:[...context.linked.values()].find(l=>l.link.ref===id||l.link.latest===id)?.item})
        }
        return tasks
      }
      function current(w:Work){
        const d=details.get(w.dispatchId)?.value,resource=d?.terminalResource
        const live=byDispatch.get(w.dispatchId)
        const asking=live?.projection?.attention?.categories?.some(c=>c==='input'||c==='approval')
        const worker:Worker={asking,activity:live?.projection?.stage?.activity,projection:d?.projection??live?.projection,resource:live?.resource??resource,agentTerminalHandle:resource?.terminalHandle??d?.worker?.agentTerminalHandle??live?.agentTerminalHandle}
        const inc=live?.resource?.endpointIncarnation??resource?.endpointIncarnation,sessionId=inc?.startsWith('structured:')?inc.slice(11):undefined
        const agent=sessionId?agentBySession.get(sessionId):agents.find(a=>a.paneKey&&a.paneKey===d?.dispatch?.assigneePaneKey)
        const workspace=findWorkspace(d?.projection?.workspace?.id??resource?.worktreeId??d?.worker?.worktreeId??live?.projection?.workspace?.id??live?.resource?.worktreeId??agent?.worktreeId)
        const progressAt=Math.max(w.progressUpdatedAt??0,date(d?.dispatch?.progressUpdatedAt)??0,w.startedAt)
        return {d,worker,sessionId,agent,workspace,progressAt,place:resource?.worktreeId??d?.worker?.worktreeId??live?.resource?.worktreeId??live?.projection?.workspace?.id}
      }
      // 派这条活的主会话：先按来源标题认，同名不止一个或认不出时，用事项所在的聊天（事项可能记在别的聊天下）。
      const owned=(row:BoardRow,bot:Bot,chatByTitle:Map<string,string|null>,w:Work,item?:Item):BoardRow=>{
        const source=w.source?.title&&chatByTitle.get(w.source.title)
        if(source)return {...row,...chatInfo(bot,undefined,w),owner:source}
        return sessionChat(item?.chat)?{...row,owner:item.chat.id}:row
      }
      // 空闲的也给，显示哪些由 worker.ts 定：它再开始干时，不用重读就能列出来。
      const mainSessions=async(rows:BoardRow[],tasks:Task[]):Promise<MainSession[]>=>{
        const owners=new Set(rows.filter(running).map(r=>r.owner)),idle=(a:Agent)=>a.state==='done'||a.state==='idle'
        // 认不出会话的，只有正显示为在干时才可能就是某个在干的会话。
        const working=new Set(rows.filter(r=>r.status==='working').map(r=>r.id))
        const holders=tasks.flatMap(({work:w}):Holder[]=>{
          const {d,sessionId,agent,place}=current(w),keys=[sessionId,agent?.orcaSessionId,agent?.paneKey,d?.dispatch?.assigneePaneKey].filter(x=>x!==undefined)
          // 详情读到了也没写是哪个会话的，就当认不出，不去猜。
          return keys.length||!d&&working.has(w.dispatchId)?[{keys,place,startedAt:w.startedAt}]:[]
        })
        const live=agents.filter(a=>a.state==='working'||isWaiting(a.state)||idle(a)),others=live.filter(a=>!isWaiting(a.state))
        let free=freeSessions(others,holders,()=>false,()=>undefined,()=>false)
        // 只剩没显示的空闲会话时，不为它们去问 worker-list。
        if(free.some(a=>!idle(a)||owners.has(a.orcaSessionId))){
          // 不是 bot 派的 worker 没有派活行，按在跑的会话列，不然哪边都没有。
          // 有 bot 没读到时分不清，都不列；刚派的可能只是派活列表先读了，下一轮还没有行才列。
          const ids=new Set(tasks.map(x=>x.work.dispatchId)),workers=await activeWorkers(),known=new Set(workers.map(sessionOf))
          const busy=new Set(workers.filter(w=>partial||ids.has(w.dispatchId)||contexts.length&&!unlisted.has(w.dispatchId)).map(sessionOf))
          free=freeSessions(others.filter(a=>!busy.has(a.orcaSessionId)),holders,a=>a.state==='working'&&!known.has(a.orcaSessionId)&&!chatTitles.has(a.orcaSessionId),a=>listed.get(a.orcaSessionId),(a,b)=>workspaceKey(a)===workspaceKey(b))
        }
        // 等人回复的，除非有派活行已经写着它在等，不然一律列出来：拿不准时宁可多一条，不能漏。
        const asking=new Set(rows.filter(r=>r.status==='waiting-person').flatMap(r=>[r.sessionId,r.paneKey]))
        const shown=live.filter(a=>free.includes(a)||isWaiting(a.state)&&!asking.has(a.orcaSessionId)&&!(a.paneKey&&asking.has(a.paneKey)))
        for(const a of shown)if(!listed.has(a.orcaSessionId))listed.set(a.orcaSessionId,now)
        // 会话已经关了的聊天也带上，当空闲给：派出去的活还在时，它的标题在面板上。
        const closed=[...asks].filter(id=>!shown.some(a=>a.orcaSessionId===id))
        return [...shown.map(a=>({...session(a),...asks.has(a.orcaSessionId)&&{asks:true}})),...closed.map(id=>({...session({orcaSessionId:id,state:'idle'}),asks:true}))]
      }
      const session=(a:Agent):MainSession=>{
        const known=chatTitles.get(a.orcaSessionId),title=known?.title||a.title||a.workspace||t('未命名会话')
        return {id:a.orcaSessionId,title,paneKey:a.paneKey,...known&&{bot:known.bot},...a.state!=='working'&&{status:isWaiting(a.state)?'waiting-person' as const:'idle' as const}}
      }
      const inWar=(row:BoardRow,war?:War|null)=>war?{...row,war}:row
      const withReport=(row:BoardRow)=>{const path=local&&row.status==='done'?reports.get(row.id):undefined;return path&&existsSync(path)?{...row,reportPath:path}:row}
      // 只用已经读到的拼行，不发命令；缺的详情由后台补。
      const terminals=new Map<string,TerminalAgent|undefined>(),cached=(id:string)=>{seen.add(id);return details.get(id)?.value}
      const quiet=(w:Work,agent:Agent|undefined,progressAt:number):agent is Agent=>!isSettled(w.state)&&!w.idle&&agent?.state==='working'&&!!agent.updatedAt&&now-Math.max(progressAt,agent.updatedAt)>=STUCK_AFTER
      const build=async(tasks:Task[])=>{
        const rows:BoardRow[]=[]
        for(const {bot,chatByTitle,work:w,item,link} of tasks){
          const {d,worker,agent,workspace,progressAt}=current(w),checked=agent&&histories.get(agent.orcaSessionId)
          const activityAt=activityEvidence(agent,progressAt,now,quiet(w,agent,progressAt)&&checked?.updatedAt===agent.updatedAt?checked?.history:undefined)
          const row=inWar(owned(withReport(mergeRow(bot,w,item,link,worker,d,workspace,agent,terminals.get(w.dispatchId),activityAt,completion.get(w.dispatchId),await inheritedLaunch(d,cached))),bot,chatByTitle,w,item),wars.get(w.dispatchId))
          // 停着、事项又已经取消或完成的，没人在等它，不放进行中；再动起来自己就回来。在等人或等协调 AI 的不是停着，照常列。
          if(row.status!=='idle'||!['done','canceled','cancelled'].includes(item?.status??''))rows.push(row)
        }
        return local?rows:remoteChildren(rows,panes)
      }
      const read=async()=>{const tasks=roster(),rows=await build(tasks);return {rows,sessions:await mainSessions(rows,tasks)}}
      // 第一帧只依赖 Orca 快速列表；不等本机会话文件。
      if(onCore)await onCore({...await read(),warnings:[...warnings],limits:[...limits],unreachable,observedAt:now})
      paged=true;if(nextPage)await activeWorkers()
      const lookup=async(id:string,settled:boolean,force=false)=>{
        seen.add(id);const old=details.get(id);if(!force&&old?.value)return old.value
        if(!force&&old&&now-old.at<CACHE)return
        let run=asking.get(id)
        if(!run)asking.set(id,run=ask<Detail>('orchestration','worker-show','--dispatch',id,'--full').then(compact).then(value=>{details.set(id,{value,at:now,settled});got=true;return value},e=>{if(!isUnreachable(e))details.set(id,{value:old?.value,at:now,settled});return old?.value}).finally(()=>asking.delete(id)))
        return run
      }
      // Crew-War 的 war 标记写在每份任务书第一行，续派（followUpOf）的任务书不再写：自己没有就沿链找首发那份。
      // 返回 undefined 表示这次没读成，不记住，下轮再读。
      const warOfDispatch=async(id:string,visited=new Set<string>()):Promise<War|null|undefined>=>{
        if(wars.has(id))return wars.get(id);if(visited.has(id))return null;visited.add(id)
        let own:War|undefined
        if(!unmarked.has(id)){
          let brief:{preamble?:string}
          try{brief=await ask('orchestration','brief','--dispatch',id)}catch{return}
          own=warOf(String(brief?.preamble??'').split('=== TASK ===').at(-1)!)
          if(!own)unmarked.add(id)
        }
        const d=own?undefined:await lookup(id,true),prior=d?.dispatch?.followUpOf
        // 详情没读到，不知道它接在谁后面，不等于不在 war 里。
        if(!own&&!d)return
        const war=own??(prior?await warOfDispatch(prior,visited):null)
        if(war!==undefined){wars.set(id,war);got=true}
        return war
      }
      // 最新的列表读齐了，待追查的只在这里增删。
      const latest=merged(),present=new Set(latest.tasks.map(x=>x.work.dispatchId))
      for(const x of latest.superseded)if(!replaced.has(x.work.dispatchId))replaced.set(x.work.dispatchId,left(x))
      for(const [id,x] of replaced)if(present.has(id)||gaveUp(x)||now-(endOf(id)??x.at)>=DAY)replaced.delete(id)
      const tasks=roster(),found=new Set(tasks.map(x=>x.work.dispatchId))
      // 续派后 bot work list 只留新的一条，旧的就这样不见了。没读到新列表的 bot 不算。
      const fresh=new Set(contexts.filter(c=>!c.reused).map(c=>c.bot.id))
      for(const [id,x] of open)if(!found.has(id)&&fresh.has(x.bot)&&!replaced.has(id))replaced.set(id,{...x,at:now})
      if(local)for(const {work:w} of tasks){
        const {sessionId,agent,workspace}=current(w)
        if(!workspace||sessionId||isSettled(w.state)||!agent)continue
        if(!terminalByWorkspace.has(workspace.id)){try{terminalByWorkspace.set(workspace.id,(await orca.host.call('agents.list',{workspaceId:workspace.id})).agents)}catch{terminalByWorkspace.set(workspace.id,[])}}
        terminals.set(w.dispatchId,terminalByWorkspace.get(workspace.id)?.find(a=>a.sessionId&&a.sessionId===agent.orcaSessionId))
      }
      // 会发命令的都在这里，最多两条同时跑，免得压住 Orca。来了新一轮列表就停下，由那一轮接着补。
      const all=tasks.map(x=>x.work).sort((a,b)=>Number(isSettled(a.state))-Number(isSettled(b.state))||b.startedAt-a.startedAt)
      const fill=async()=>{
        // agent list 里 bot 聊天的标题是 bot 名；Home 这类没有事项的聊天，标题要问 bot chats。
        const titles=async()=>{
          const {rows,sessions}=await read(),owners=new Set(rows.filter(running).map(r=>r.owner))
          const unknown=sessions.filter(s=>(s.status!=='idle'||owners.has(s.id))&&!chatTitles.has(s.id)&&!looked.has(s.id))
          if(!unknown.length)return
          for(const s of unknown)looked.add(s.id)
          const workers=new Set((await activeWorkers()).map(sessionOf))
          if(unknown.every(s=>workers.has(s.id)))return
          for(const bot of await botsPromise){try{for(const c of (await ask<{chats:{id:string;title:string}[]}>('bot','chats','--bot',bot.id)).chats)chatTitles.set(c.id,{bot:bot.name,title:`${bot.name} · ${c.title}`})}catch(e){/* 标题退回 agent list 的 */if(isNoReply(e))for(const s of unknown)askAgain.add(s.id)}}
          if(unknown.some(s=>chatTitles.has(s.id)))got=true
        }
        await titles()
        // 每轮最多查三个安静太久的会话，没查过的和最久没查的先来，不然总是同样三个占着。
        const checkedAt=(a:Agent)=>histories.get(a.orcaSessionId)?.readAt??0
        const due=all.flatMap(w=>{
          const {agent,progressAt}=current(w)
          return quiet(w,agent,progressAt)&&!(histories.get(agent.orcaSessionId)?.updatedAt===agent.updatedAt&&now-checkedAt(agent)<3*60000)?[agent]:[]
        }).sort((a,b)=>checkedAt(a)-checkedAt(b)).slice(0,3)
        for(const agent of due){
          if(stale())return
          let history:History|undefined
          try{const h=await ask<History>('agent','read',`orca_session_id:${agent.orcaSessionId}`,'--limit','20');history={state:h.state,entries:h.entries?.map(e=>({kind:e.kind,name:e.name,state:e.state}))};got=true}catch{/* 未知不判卡 */}
          histories.set(agent.orcaSessionId,{updatedAt:agent.updatedAt!,readAt:now,history})
        }
        for(const w of all){
          if(stale())return
          const id=w.dispatchId,d=details.get(id),settled=isSettled(w.state)
          // 进行中的派活才读任务书；这里有 War Room 时，看着在干、还没认出归属就结束了的也补读，不然它会从 War Room 里掉出来。
          const asked=endedAsked.get(id)??0,ended=settled&&completion.has(id)&&!wars.has(id)&&asked<5&&all.some(x=>wars.get(x.dispatchId))
          if(ended)endedAsked.set(id,asked+1)
          await Promise.all([(!d||(!d.value&&now-d.at>=CACHE)||(settled&&!d.settled))&&lookup(id,settled,true),(!settled||ended)&&warOfDispatch(id)])
          await inheritedLaunch(details.get(id)?.value,x=>lookup(x,true))
        }
        for(const [id,x] of replaced)if(!stale()&&!endOf(id)&&!gaveUp(x)){
          const old=details.get(id),value=await lookup(id,true,true)
          // 没读到的下一轮再读。读到了还没写结束的，可能只是记得晚，多问几轮，一直没结束就不算。
          if(value===old?.value){if(old)details.set(id,old);else details.delete(id)}
          else if(!endOf(id))x.asked=(x.asked??0)+1
        }
        if(local&&!stale())await findReports(ask,roster().filter(x=>isSettled(x.work.state)).map(({work:w,link})=>({id:w.dispatchId,at:link?.settledAt??date(details.get(w.dispatchId)?.value?.dispatch?.completedAt)??completion.get(w.dispatchId)})))
        // 读到详情后才分得清的主会话，这时再问一次标题。
        await titles()
        if(!got||stale())return
        got=false
        await persistCore(orca)
        options?.filled?.()
      }
      // 配对主机本来就是晚到补推，读齐了再给。
      if(!local)await start(fill)
      const result=await read()
      const bots=await botsPromise
      open=new Map([...[...open].filter(([id,x])=>!fresh.has(x.bot)&&!replaced.has(id)&&bots.some(b=>b.id===x.bot)),...tasks.filter(x=>!isSettled(x.work.state)).map(x=>[x.work.dispatchId,left(x)] as const)])
      strays=new Set((active?await active:[]).filter(w=>!found.has(w.dispatchId)).map(w=>w.dispatchId))
      for(const seenBefore of [histories,listed])for(const id of seenBefore.keys())if(!agentBySession.has(id))seenBefore.delete(id)
      // 有 bot 没读到时不清理：它的派活只是这一轮没看见。
      if(!partial){
        for(const id of details.keys())if(!seen.has(id)){details.delete(id);completion.delete(id);previouslyActive.delete(id);reports.delete(id)}
        for(const known of [wars,unmarked,endedAsked])for(const id of known.keys())if(!seen.has(id))known.delete(id)
      }
      await persistCore(orca)
      if(local)childStates=localChildStates(panes)
      lastCore={read,warnings,limits,unreachable,observedAt:now,workspaces}
      if(local)void start(fill)
      return {rows:await readLocal(orca,result.rows),warnings,limits,kept,unreachable,observedAt:now,sessions:result.sessions}
    },
    // editor.open 只开工作区内的文件，且只在该工作区里加标签页、不切过去；先 workspace.open 才看得见。
    async openReport(orca,path){
      const {workspaces}=await orca.host.call('workspace.list')
      const inside=workspaces.filter(w=>w.path&&(!w.hostId||w.hostId==='local')).map(w=>({w,rel:relative(w.path,path)})).filter(x=>x.rel&&!x.rel.startsWith('..')&&!isAbsolute(x.rel)).sort((a,b)=>a.rel.length-b.rel.length)[0]
      if(!inside)throw new Error(t('报告不在任何 Orca 工作区内，无法打开'))
      await orca.host.call('workspace.open',{workspaceId:inside.w.id})
      await orca.host.call('editor.open',{workspaceId:inside.w.id,path:inside.rel.replace(/\\/g,'/')})
    },
    async open(orca,row){
      if(row.terminalId){try{if((await orca.host.call('terminal.focus',{terminalId:row.terminalId})).focused)return 'terminal'}catch{/* 已关闭 */}}
      if(row.terminalHandle&&row.status!=='done'){try{await readCli('terminal','switch','--terminal',row.terminalHandle);return 'worker'}catch{/* 回退工作区 */}}
      if(row.workspaceId){await orca.host.call('workspace.open',{workspaceId:row.workspaceId});return 'workspace'}
      throw new Error(t('该工作区已不可用，来源聊天见悬停提示'))
    },
    async openPanel(){if(restoring)await restoring;return readCli('plugin','open',await findKey(),'--panel','crew-board')}
  }
}
