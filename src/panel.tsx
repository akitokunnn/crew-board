import { Progress, Skeleton, Spinner, Badge, Callout, List, ListItem, Separator, env, atom, Box, Button, IconButton, Collapsible, Heading, plugin, read, Row, Select, set, shell, Stack, storage, Text, type PanelContext } from 'orca'
import { EMPTY, counts, longAway, recall, running, mainWorking, workingTotal, type Behind, type BoardRow, type HostMode, type HostView, type MainSession, type Snapshot, type Subagent, type War } from './protocol'
import { unsettledCount, warGroups, type WarGroup } from './war'
import { HISTORY_KEY, dateLabel, dayStart, finishedItems, historyInView, inPeriod, rowKey } from './history'
import { ALL_SNAPSHOT_KEY, SNAPSHOT_KEY } from './cache-key'
import { language, t, generatedText } from './i18n'
const tr=(key:Parameters<typeof t>[0])=>t(key,language(env.locale))
// 带 key 的界面状态跨数据推送与热重载保留；首次打开仍默认折叠。
const snapshot=atom<Snapshot>('board.snapshot.memory',EMPTY),chat=atom('chat','*'),completedOpen=atom('board.completed.open',false)
const completedPage=atom('board.completed.page',0),period=atom('today'),history=atom<BoardRow[]>([]),PAGE=30
let historyRead=0
async function loadHistory(){
  const request=++historyRead
  try{
    const rows=await storage.get(HISTORY_KEY)
    if(request===historyRead)set(history,Array.isArray(rows)?rows as BoardRow[]:[])
  }catch{if(request===historyRead)say(tr('历史暂不可读'))}
}
function toggleCompleted(open:boolean){
  set(completedOpen,open)
  if(open)return loadHistory()
  historyRead++
  set(chosen,null)
}
const chosen=atom<string|null>(null),reportDetail=atom<{subject?:string;body?:string;path?:string}|null>(null)
// 进行中各组默认展开；收起的组按 key 记住，重开面板也保持。
const collapsed=atom<string[]>('board.collapsed',[],{persist:'plugin'}),loosePage=atom<Record<string,number>>('board.loose.page',{})
// 点开、切主机、开报告失败时的一句轻提示：下次操作或几秒后自己消失，不常驻。
export const notice={ms:5000}
const actionNote=atom(''),slowRead=atom(false),refreshing=atom(false)
let noteTimer:ReturnType<typeof setTimeout>|undefined
function say(text:string){clearTimeout(noteTimer);noteTimer=undefined;set(actionNote,text);if(text)noteTimer=setTimeout(()=>{noteTimer=undefined;set(actionNote,'')},notice.ms)}
const message=(e:unknown)=>e instanceof Error?e.message:String(e)
// worker 只在内容变化时推送；用时、多久没动靠面板每分钟重画。
const clock=atom('board.clock',Date.now())
function updateClock(now:number){
  if(dayStart(now)!==dayStart(read(clock))){set(period,'today');set(completedPage,0)}
  set(clock,now)
}
const tone={idle:'neutral',stuck:'danger','waiting-person':'warning','waiting-coordinator':'neutral',working:'success','last-seen':'neutral',done:'success'} as const
const icon={idle:'○',stuck:'●', 'waiting-person':'●','waiting-coordinator':'●',working:'●','last-seen':'○',done:'✓'}
const stateLabel=(row:BoardRow):string=>row.status==='last-seen'?tr('上次看到：')+stateLabel({...row,status:row.seen??'working'}):row.lead&&row.group?'':row.outcome==='aborted'?[tr('已中止'),row.takenOverBy&&tr('已由 {} 接手').replace('{}',row.takenOverBy)].filter(Boolean).join(' · '):row.status==='done'?'':row.status==='idle'?tr('空闲'):row.status==='waiting-coordinator'?tr('等派活的 AI'):row.status==='waiting-person'?tr('等你回复'):row.status==='stuck'?(row.progress?.startsWith('可能已中断')?tr('可能已中断'):tr('卡住')):tr('在干')
export function setup(ctx:PanelContext){
  void plugin.request("board.locale",{locale:env.locale}).catch(()=>{})
  updateClock(Date.now())
  const timer=setInterval(()=>updateClock(Date.now()),60000)
  if(read(completedOpen))void loadHistory()
  ctx.subscriptions.push(storage.onDidChange(change=>{if(change.key===HISTORY_KEY&&read(completedOpen))void loadHistory()}))
  let delay:ReturnType<typeof setTimeout>|undefined
  function trackRead(data:Snapshot){
    if(!data.error&&(data.updatedAt===null||data.enriching||data.fromCache)){
      delay??=setTimeout(()=>set(slowRead,true),350)
    }else if(delay!==undefined){
      clearTimeout(delay);delay=undefined;set(slowRead,false)
    }
  }
  trackRead(read(snapshot))
  ctx.subscriptions.push({dispose:()=>{historyRead++;clearInterval(timer);clearTimeout(noteTimer);clearTimeout(delay)}})
  const accept=(data:Snapshot)=>{if(ctx.signal.aborted)return;const old=read(snapshot);if(data.updatedAt===null&&old.updatedAt!==null)return;if(data.updatedAt!==null&&(old.updatedAt??0)>data.updatedAt)return;updateClock(Math.max(Date.now(),data.updatedAt??0));trackRead(data);set(snapshot,data)}
  ctx.subscriptions.push(plugin.on('board.changed',accept))
  // 首屏直接读已经保存的完整快照，不经 worker 的长扫描队列。
  if(read(snapshot).updatedAt===null)void storage.get(ALL_SNAPSHOT_KEY).then(value=>value??storage.get(SNAPSHOT_KEY)).then(value=>{if(value&&read(snapshot).updatedAt===null)accept({...recall(value as Snapshot),fromCache:true,enriching:true})},()=>{})
  void plugin.request('board.get',undefined,{signal:ctx.signal,timeoutMs:10000}).then(accept,e=>{if(read(snapshot).updatedAt===null)accept({...EMPTY,error:String(e)})})
}
async function openRow(row:BoardRow){
  say('')
  try{const r=await plugin.request('board.open',row.host?{id:row.id,host:row.host}:{id:row.id});if(!r.ok)say(r.error||tr('跳转失败'))}catch(e){say(message(e))}
}
async function setHost(mode:HostMode){
  say('');set(chosen,null)
  try{await plugin.request('board.host',{mode})}catch(e){say(message(e))}
}
// 读取中按钮禁用，连点只发一次；完整读取可能要等远程主机，超时放宽。
async function refreshNow(){
  if(read(refreshing))return
  say('');set(refreshing,true)
  try{await plugin.request('board.refresh',undefined,{timeoutMs:120000})}catch(e){say(message(e))}finally{set(refreshing,false)}
}
async function openReport(row:BoardRow){
  say('')
  try{
    if(row.report?.url&&/^https?:\/\//i.test(row.report.url)){await shell.openExternal(row.report.url);return}
    if(read(chosen)===rowKey(row)){set(chosen,null);return}
    const r=await plugin.request('board.report',row.host?{id:row.id,host:row.host}:{id:row.id})
    if(r.opened)return
    if(r.error)say(r.error)
    if(r.body||r.path||!r.error){set(reportDetail,{subject:r.subject??row.report?.subject,body:r.body,path:r.path});set(chosen,rowKey(row))}
  }catch(e){say(message(e))}
}
function compactTitle(title:string) {
  // 官方 Button 没有 truncate 属性；按 300px 窄栏里「机器 → bot → 聊天」最深一级的宽度截断，全名在悬停里。
  const width=(ch:string)=>ch.codePointAt(0)!>255||/[WM@#]/.test(ch)?2:1
  if([...title].reduce((n,ch)=>n+width(ch),0)<=30)return title
  let units=0,result=''
  for(const ch of title){units+=width(ch);if(units>28)break;result+=ch}
  return result+'…'
}
export function elapsed(start:number,end:number){
  if(!Number.isFinite(start)||start<=0||!Number.isFinite(end)||end<start)return ''
  const sec=Math.floor((end-start)/1000),min=Math.floor(sec/60),hours=Math.floor(min/60)
  return hours?`${hours}${tr('小时')}${min%60?` ${min%60}${tr('分')}`:''}`:min?`${min}${tr('分')}`:`${sec}${tr('秒')}`
}
const QUIET=5*60*1000
function shortAge(ms:number){const min=Math.floor(ms/60000);return min<60?`${Math.max(1,min)}${tr('分')}`:`${Math.floor(min/60)}${tr('小时')}`}
// 在干且安静超过 5 分钟写「12分没动」；等待写进入等待多久。
export function stateText(row:BoardRow,now=Date.now()){
  const label=stateLabel(row);if(row.since===undefined||!label)return label
  const quiet=Math.max(0,now-row.since)
  if(row.status==='working')return quiet>=QUIET?`${label} ${shortAge(quiet)}${tr('没动')}`:label
  return row.status==='waiting-person'||row.status==='waiting-coordinator'||row.status==='idle'?`${label} ${shortAge(quiet)}`:label
}
// 没结束的行状态写最前；模型名已经说明是 Claude 时不再写一遍。
export function metadata(row:BoardRow,now=Date.now()){
  const type=row.agent==='codex'?'Codex':row.agent==='claude'?'Claude':row.agent,done=row.status==='done',lead=row.lead&&row.group
  const time=lead||row.status==='last-seen'?'':done?(row.completedAt&&row.durationKnown!==false?elapsed(row.startedAt,row.completedAt):''):elapsed(row.startedAt,now)
  const claude=row.agent==='claude'&&row.model.startsWith('claude-'),model=claude?row.model.slice(7):row.model,state=stateText(row,now)
  return [...done||lead?[!claude&&type,row.lead&&tr('领头'),time,state]:[state,time,!claude&&type],model,row.effort,row.speed==='fast'?'fast':undefined].filter(v=>v&&v.toLowerCase()!=='unknown').join(' · ')
}
export function formatTokens(tokens?:number){
  if(tokens===undefined)return ''
  return `${tokens>=999_950?(tokens/1_000_000).toFixed(2)+'m':tokens>=1000?(tokens/1000).toFixed(1)+'k':tokens} ${"tokens"}`
}
export function rowTooltip(row:BoardRow){
  const meaning=row.outcome==='failed'?tr('× 已失败'):row.outcome==='aborted'?tr('■ 已中止（启动进程已结束，没有最终结果）'):{idle:tr('○ 空闲（本轮已停，任务未结算）'),stuck:tr('● 卡住（或可能已中断）'),'waiting-person':tr('● 等你回复（等待真人处理）'),'waiting-coordinator':tr('● 等待协调 AI 回复'),working:tr('● 进行中'),'last-seen':tr('○ 上次看到的状态（这台机器现在读不到）'),done:tr('✓ 已完成')}[row.status]
  return [meaning,row.status!=='done'&&[metadata(row),formatTokens(row.tokens)].filter(Boolean).join(' · '),row.chat&&`${tr('来源：')}${row.chat}`,row.workspace&&`${tr('工作区：')}${row.workspace}`,row.branch&&`${tr('分支：')}${row.branch}`,row.title,row.note&&!meaning.includes(row.note)&&generatedText(row.note,language(env.locale)),row.status!=='done'&&row.progress&&row.progress!==row.note&&`${tr('最新进度：')}${generatedText(row.progress,language(env.locale))}`].filter(Boolean).join('\n').slice(0,1000)
}
const subagentTone={...tone,done:'neutral'} as const
export function subagentText(s:Subagent,now=Date.now()){
  const state=s.outcome==='aborted'?tr('已停止'):s.status==='idle'?tr('空闲'):s.status==='waiting-person'?tr('等你回复'):s.status==='working'?tr('在干'):s.status==='stuck'?tr('卡住'):s.status==='last-seen'?tr('状态未知'):''
  return [`${s.depth>1?'└ ':''}${s.outcome==='aborted'?'■':icon[s.status]} ${s.title}`,state,s.status==='last-seen'?'':elapsed(s.startedAt,s.completedAt??now),formatTokens(s.tokens)].filter(Boolean).join(' · ')
}
function TaskRow({row}:{row:BoardRow}){
  const tooltip=rowTooltip(row)
  const idle=row.status==='idle',highlighted=row.status==='stuck'||row.status==='waiting-person'
  const hasReport=row.status==='done'&&(!!row.report||!!row.reportPath),tokens=formatTokens(row.tokens)
  return <Box border={highlighted?tone[row.status]:false} background={highlighted?tone[row.status]:'none'} radius="sm" padding="xs" gap="none">
    <Row align="center" gap="xs">
      <Box width={12} shrink={false} align="center"><Text tone={row.outcome==='failed'?'danger':row.outcome==='aborted'?'warning':row.lead&&row.group&&row.status!=='stuck'?'neutral':tone[row.status]} muted={row.status==='idle'||row.status==='waiting-coordinator'||row.status==='last-seen'||!!(row.lead&&row.group)} weight="semibold" size="sm">{row.outcome==='failed'?'×':row.outcome==='aborted'?'■':icon[row.status]}</Text></Box>
      <Box grow minWidth={0}><Row align="center" gap="none"><Button variant="ghost" size="xs" tooltip={tooltip} onPress={()=>openRow(row)}>{compactTitle(row.title)}</Button></Row></Box>
    </Row>
    <Box direction="row" gap="none">
      <Box width={24} shrink={false}/>
      <Box grow minWidth={0} gap="none">
        <Text muted size="xs">{idle?stateText(row,read(clock)):metadata(row,read(clock))}</Text>
        {hasReport?<Row align="center" gap="xs">{tokens&&<Text muted size="xs">{tokens}</Text>}<Button variant="ghost" size="xs" icon="file-text" onPress={()=>openReport(row)}>{tr('报告')}</Button></Row>:tokens&&row.status==='done'&&<Text muted size="xs">{tokens}</Text>}
        {row.status!=='done'&&row.progress?.trim()&&<Text tone={row.status==='stuck'?'danger':'neutral'} muted={row.status!=='stuck'} size="xs" truncate>↳ {generatedText(row.progress,language(env.locale)).replace(/\s+/g,' ').trim()}</Text>}
        {row.subagents?.map(s=><Text key={s.id} tone={s.outcome==='aborted'?'warning':subagentTone[s.status]} muted={s.status==='done'||s.status==='idle'||s.status==='last-seen'} size="xs" truncate>{subagentText(s,read(clock))}</Text>)}
      </Box>
    </Box>
    {read(chosen)===rowKey(row)&&read(reportDetail)&&<Box border radius="md" padding="sm" gap="xs"><Row justify="between"><Heading level={3}>{tr('报告')}</Heading><Button variant="ghost" size="xs" onPress={()=>set(chosen,null)}>{tr('关闭')}</Button></Row>{read(reportDetail)?.subject&&<Text weight="semibold">{read(reportDetail)?.subject}</Text>}{read(reportDetail)?.body&&<Text>{read(reportDetail)?.body}</Text>}{read(reportDetail)?.path&&<Text muted size="xs">{tr('报告文件：')}{read(reportDetail)?.path}</Text>}</Box>}
  </Box>
}
const amount=(key:Parameters<typeof tr>[0],n:number)=>{const text=tr(key).replace('{}',String(n));return n===1?text.replace(/s$/,''):text}
export function warSummary(group:WarGroup){
  const members=group.rows.filter(r=>!r.lead),{working,stuck}=counts(group.rows)
  return [amount('{} 个 agent',members.length),working&&`${tr('在干')} ${working}`,stuck&&`${tr('卡住')} ${stuck}`].filter(Boolean).join(' · ')
}
// 已完成里的 war：全部 agent 列在一起（领头在前），不再出现在普通列表里。
function WarRoom({group}:{group:WarGroup}){
  return <Box border radius="md" padding="sm" gap="xs">
    <Heading level={3}>War Room · {group.war.name}</Heading>
    <Text muted size="xs">{warSummary(group)}</Text>
    <Stack gap="xs">{group.rows.map(row=><TaskRow key={rowKey(row)} row={row}/>)}</Stack>
  </Box>
}
/** 一个 War Room，或一个主会话（bot 聊天、自己开的会话）。lead：war 的领头主会话（没有领头会话行时写在框里）。 */
type SessionHeader={title:string;running:boolean;status?:MainSession['status'];asks?:boolean}
const asksYou=(s?:{status?:MainSession['status'];asks?:boolean})=>s?.status==='waiting-person'||!!s?.asks
export type Group=SessionHeader&{key:string;rows:BoardRow[];war?:War;lead?:SessionHeader}
/** 第二级：一个 bot 和它的聊天。没有 title 的一份装自己开的会话和认不出 bot 的活，排在这台机器最后；loose 是找不到主会话的派活。 */
export type Lane={main:number;key:string;title?:string;groups:Group[];loose:BoardRow[]}
/** 第一级：一台机器。title 只在全部主机时有。 */
export type Machine={key:string;title?:string;lanes:Lane[]}
// active 已按稳定顺序排好（卡住、等你回复在前，其余按开始时间），各级都按首次出现排；war 的领头排第一。
// 派 war 成员的主会话就是 war 的领头，由 War Room 框代替它的小标题；它另派的非 war 活照常在它的组里。
// showStandalone 时没派活的在跑主会话也占一组，按名字排在最后。
export function machines(active:BoardRow[],sessions:MainSession[],showStandalone:boolean,host?:HostView):Machine[]{
  const all=host?.mode==='all'&&Object.keys(host.names??{}).length>0,key=(h:string|undefined,id:string)=>`${h??''}|${id}`,live=new Map(sessions.map(s=>[key(s.host,s.id),s]))
  const header=(title:string,bot?:string,session?:MainSession)=>({title:short(session?.title??(title||tr('未命名会话')),bot),running:!!session&&mainWorking(session),...session?.status?{status:session.status}:{},...session?.asks?{asks:true}:{}})
  const list=new Map<string,Machine>(),lanes=new Map<string,Lane>(),groups=new Map<string,Group>(),leads=new Set<string>()
  const machineOf=(h?:string)=>{const k=all?h??'':'';let m=list.get(k);if(!m)list.set(k,m={key:k,title:all?(k?host?.names?.[k]??k:host?.local):undefined,lanes:[]});return m}
  const laneOf=(h?:string,bot?:string)=>{const k=`bot:${h??''}|${bot??''}`;let l=lanes.get(k);if(!l){lanes.set(k,l={main:0,key:k,title:bot,groups:[],loose:[]});machineOf(h).lanes.push(l)}return l}
  // bot 名已经写在上一级，聊天标题里不再重复。
  const short=(title:string,bot?:string)=>bot&&title.startsWith(`${bot} · `)?title.slice(bot.length+3):title
  const groupOf=(m:Lane,k:string,make:()=>Group)=>{let g=groups.get(k);if(!g){groups.set(k,g=make());m.groups.push(g)}return g}
  for(const row of active){
    const session=row.owner?live.get(key(row.host,row.owner)):undefined,bot=row.bot??session?.bot,m=laneOf(row.host,bot)
    if(row.war){
      const warKey=row.host?key(row.host,'war:'+row.war.id):'war:'+row.war.id
      const g=groupOf(m,warKey,()=>({key:warKey,title:`War Room · ${row.war!.name}`,running:false,rows:[],war:row.war}))
      if(row.lead)g.rows.unshift(row);else g.rows.push(row)
      if(row.owner&&!g.lead){leads.add(key(row.host,row.owner));g.lead=header(row.chat,bot,session)}
    }else if(row.owner){
      const k=key(row.host,row.owner)
      groupOf(m,k,()=>({key:k,...header(row.chat,bot,session),rows:[]})).rows.push(row)
    }else m.loose.push(row)
  }
  // 领头自己有一行时不重复写；它在等你时要留着，那一行不判状态。
  for(const g of groups.values())if(g.war&&g.rows[0]?.lead&&!asksYou(g.lead))delete g.lead
  for(const [k,s] of [...live].sort((a,b)=>a[1].title.localeCompare(b[1].title))){
    if(!groups.has(k)&&!leads.has(k)){
      if(!showStandalone||s.status==='idle')continue
      groupOf(laneOf(s.host,s.bot),k,()=>({key:k,...header(s.title,s.bot,s),rows:[]}))
    }
    if(mainWorking(s))laneOf(s.host,s.bot).main++
  }
  for(const m of list.values())m.lanes.sort((a,b)=>+!a.title-+!b.title)
  // 本机在前，其余机器按配对列表的顺序。
  const order=Object.keys(host?.names??{}),rank=(k:string)=>k===''?-1:order.includes(k)?order.indexOf(k):order.length
  return [...list.values()].sort((a,b)=>rank(a.key)-rank(b.key))
}
const toggleCollapsed=(key:string,open:boolean)=>{say('');set(collapsed,[...read(collapsed).filter(k=>k!==key),...open?[key]:[]].slice(-100))}
// 三级标题同一个样子：箭头在最前面。收起时标题变淡并写明里面藏了多少；没有内容可展开的不画箭头，只留位置对齐。
// 有人等你或卡住时不写藏了多少；窄到放不下时徽标换到下一行，一行还放不下就逐个再换，标题至少留 80px。
function Header({title,note,open,hidden,main=0,working,stuck,waiting}:{title:string;note?:string;open?:boolean;hidden:string;main?:number;working:number;stuck:number;waiting:boolean}){
  return <Box direction="row" wrap justify="end" gap="xs">
    <Box direction="row" grow width={80} gap="xs">
      <Box width={14} shrink={false} align="center"><Text size="md" weight="semibold">{open===undefined?'':open?'▾':'▸'}</Text></Box>
      <Box grow minWidth={0}><Text size="sm" weight="semibold" muted={open===false} truncate>{title}</Text></Box>
    </Box>
    <Box direction="row" wrap justify="end" align="center" gap="xs">
      {open===false&&!waiting&&!stuck&&<Text muted size="xs">{hidden}</Text>}
      {note&&<Text muted size="xs">{note}</Text>}
      {waiting&&<Badge tone="warning">{tr('等你回复')}</Badge>}
      {(working>0||main>0)&&<Badge tone="success">{workingTotal(main,working)} {tr('在干')}</Badge>}
      {stuck>0&&<Badge tone="danger">{stuck} {tr('卡住')}</Badge>}
    </Box>
  </Box>
}
const hiddenRows=(n:number)=>amount('{} 条',n)
const hiddenChats=(lanes:Lane[])=>{const n=lanes.reduce((n,l)=>n+l.groups.length,0);return n?amount('{} 个聊天',n):hiddenRows(lanes.flatMap(laneRows).length)}
// 和 counts 同一口径：派出去的活和子代理。离线机器上「上次看到」的不算。
const asking=(rows:BoardRow[])=>rows.flatMap(r=>[...(r.group?[]:[r]),...(r.subagents??[])]).filter(r=>r.status==='waiting-person').length
const chatAsking=(group:Group)=>asksYou(group)||asksYou(group.lead)
function GroupView({group}:{group:Group}){
  const open=!read(collapsed).includes(group.key)
  const {working,stuck}=counts(group.rows)
  const members=group.war?group.rows.filter(r=>!r.lead):[]
  const ended=members.filter(r=>!running(r)).length,total=members.length+unsettledCount(group.rows)
  const toggle=()=>toggleCollapsed(group.key,open)
  return <Box border={group.war?'accent':false} radius="md" gap="none">
    <Box background={group.war?'accent':'none'} radius="sm">
      <List><ListItem key={`group:${group.key}`} onPress={group.rows.length?toggle:undefined}>
        <Header title={group.war?'War Room':group.title} open={group.rows.length?open:undefined} hidden={hiddenRows(group.rows.length)} main={group.running&&!group.war?1:0} working={working} stuck={stuck} waiting={chatAsking(group)||!open&&asking(group.rows)>0}/>
      </ListItem></List>
    </Box>
    {group.war&&<Box padding="sm"><Text size="sm" weight="semibold">{group.war.name}</Text>
      {total>=2&&<Progress label={`${tr('已结束')} ${ended} / ${total}`} value={100*ended/total}/>}
      {open&&group.lead&&<Text muted size="xs" truncate>{`${tr('领头：')}${group.lead.title}${group.lead.running?` · ${tr('在干')}`:group.lead.status==='idle'?` · ${tr('空闲')}`:group.lead.status==='waiting-person'?` · ${tr('等你回复')}`:''}`}</Text>}</Box>}
    {open&&group.rows.length>0&&<Box direction="row" align="stretch" paddingX="sm" gap="xs" paddingY={group.war?'xs':'none'}>
      {!group.war&&<Box width={14} shrink={false} align="center"><Box width={2} grow background="neutral"/></Box>}
      <Box grow minWidth={0} gap="xs">{group.rows.map(row=><TaskRow key={rowKey(row)} row={row}/>)}</Box>
    </Box>}
  </Box>
}
const laneRows=(lane:Lane)=>[...lane.groups.flatMap(g=>g.rows),...lane.loose]
const laneWaiting=(lane:Lane)=>lane.groups.some(chatAsking)||asking(laneRows(lane))>0
function LaneView({lane}:{lane:Lane}){
  const page=read(loosePage)[lane.key]??0,open=!lane.title||!read(collapsed).includes(lane.key)
  // 收起后聊天标题看不见了，有人在等你要写在 bot 上。
  const waiting=!open&&laneWaiting(lane),{working,stuck}=counts(laneRows(lane))
  const body=open&&<>
    {lane.groups.map(g=><GroupView key={g.key} group={g}/>)}
    {lane.loose.length>0&&<PageRows rows={lane.loose} page={page} onPage={p=>set(loosePage,{...read(loosePage),[lane.key]:p})}/>}
  </>
  if(!lane.title)return <Stack gap="sm">{body}</Stack>
  return <Box border radius="md" gap="none">
    <List><ListItem key={lane.key} onPress={()=>toggleCollapsed(lane.key,open)}>
      <Header title={lane.title} open={open} hidden={hiddenChats([lane])} working={lane.main+working} stuck={stuck} waiting={waiting}/>
    </ListItem></List>
    {open&&<Box paddingX="sm" paddingY="xs" gap="xs">{body}</Box>}
  </Box>
}
function ago(b:Behind){
  if(b.at===undefined)return
  const ms=read(clock)-b.at,days=Math.floor(ms/86400000)
  return days<2?shortAge(ms):`${days}${tr('天')}`
}
const quiet=(b:Behind)=>!b.offline||longAway(b.at,read(clock))
function behindText(b:Behind){
  const age=ago(b)
  if(b.slow&&!age)return tr('{} 响应很慢，还没有完整读到过它的数据').replace('{}',b.name)
  if(!age)return tr('{} 目前连不上，还没有读到过它的数据，恢复后自动更新').replace('{}',b.name)
  return tr(b.slow?'{} 响应很慢，数据是 {}前的':b.offline?'{} 目前连不上，上次读到数据是 {}前，恢复后自动更新':'{} 正在读取，上次读到数据是 {}前').replace('{}',b.name).replace('{}',age)
}
function MachineView({machine,behind}:{machine:Machine;behind?:Behind}){
  const age=behind&&ago(behind)
  const {working,stuck}=counts(machine.lanes.flatMap(laneRows)),main=machine.lanes.reduce((n,l)=>n+l.main,0)
  const key=`machine:${machine.key}`,open=!machine.title||!read(collapsed).includes(key)
  return <Stack gap="sm">
    {machine.title&&<Box border background="muted" radius="md"><List><ListItem key={key} onPress={()=>toggleCollapsed(key,open)}>
      <Header title={machine.title} note={age&&tr('{}前的数据').replace('{}',age)} open={open} hidden={hiddenChats(machine.lanes)} working={main+working} stuck={stuck} waiting={!open&&machine.lanes.some(laneWaiting)}/>
    </ListItem></List></Box>}
    {open&&machine.lanes.map(l=><LaneView key={l.key} lane={l}/>)}
  </Stack>
}
function Pager({index,total,onPage}:{index:number;total:number;onPage:(page:number)=>void}){
  return <Row justify="between" align="center"><Button variant="ghost" size="xs" disabled={index===0} onPress={()=>onPage(index-1)}>{tr('上一页')}</Button><Text muted size="xs">{index+1} / {total}</Text><Button variant="ghost" size="xs" disabled={index===total-1} onPress={()=>onPage(index+1)}>{tr('下一页')}</Button></Row>
}
function PageRows({rows,page,onPage}:{rows:BoardRow[];page:number;onPage:(page:number)=>void}){
  const total=Math.ceil(rows.length/PAGE),index=Math.min(page,Math.max(0,total-1))
  return <Stack gap="xs">{rows.slice(index*PAGE,(index+1)*PAGE).map(row=><TaskRow key={rowKey(row)} row={row}/>)}{total>1&&<Pager index={index} total={total} onPage={onPage}/>}</Stack>
}
function Completed({rows,archive,limits}:{rows:BoardRow[];archive:BoardRow[];limits?:string[]}){
  const now=read(clock),open=read(completedOpen)
  const options:{value:string;label:string}[]=[{value:'today',label:tr('今天')},{value:'week',label:tr('本周')}]
  for(let i=1;i<7;i++){
    const day=dayStart(now,-i)
    options.push({value:String(day),label:dateLabel(day)})
  }
  const selected=options.find(o=>o.value===read(period))??options[0]
  const items=inPeriod(finishedItems(rows,archive),selected.value,now)
  const total=Math.ceil(items.length/PAGE),index=Math.min(read(completedPage),Math.max(0,total-1))
  const page=items.slice(index*PAGE,(index+1)*PAGE)
  const change=(i:number)=>{set(chosen,null);set(completedPage,i)}
  return <Collapsible key="board-completed-v1" title={`${tr('已完成')} · ${selected.label} ${items.length}`} open={open} onChange={toggleCompleted}>
    <Stack gap="xs">
      <Select label={tr('完成时间')} labelHidden value={selected.value} options={options} onChange={value=>{set(period,value);change(0)}}/>
      {!items.length&&<Text muted size="sm">{tr('这段时间没有已完成的任务。')}</Text>}
      {page.map(({row,room,at},i)=><Stack key={rowKey(row)} gap="xs">
        {selected.value==='week'&&(!i||dayStart(at)!==dayStart(page[i-1].at))&&<Text size="sm" weight="semibold">{dateLabel(at)}</Text>}
        {room?<WarRoom group={room}/>:<TaskRow row={row}/>}
      </Stack>)}
      {total>1&&<Pager index={index} total={total} onPage={change}/>}
      {!!limits?.length&&<Text muted size="xs">{limits.join(tr('；'))}</Text>}
    </Stack>
  </Collapsible>
}
export default function Panel(){
  const data=read(snapshot),archive=historyInView(read(history),data,read(clock))
  const options=[{value:'*',label:tr('全部聊天')},...Array.from(new Map([...data.rows,...archive].filter(r=>r.chatId&&r.chat).map(r=>[r.chatId,r.chat])).entries(),([value,label])=>({value,label}))]
  const filter=options.some(o=>o.value===read(chat))?read(chat):'*'
  const matches=(r:BoardRow)=>filter==='*'||r.chatId===filter
  const rows=data.rows.filter(matches)
  const wars=warGroups(rows),activeWars=new Set(wars.filter(g=>g.active).map(g=>g.war.id))
  const active=rows.filter(r=>r.war?activeWars.has(r.war.id):running(r)),list=machines(active,data.sessions??[],filter==='*',data.host)
  const waiting=asking(active)+(data.sessions??[]).filter(s=>asksYou(s)&&(filter==='*'&&s.status!=='idle'||active.some(r=>r.owner===s.id&&r.host===s.host))).length,{stuck}=counts(active)
  const blank=!list.length&&!data.rows.length
  const loading=read(slowRead),manual=read(refreshing)
  const status=manual?tr('更新中'):data.error?tr('读取失败'):data.fromCache?tr('缓存 · 更新中'):data.enriching?tr('更新中'):data.updatedAt?tr('自动刷新'):tr('读取中')
  return <Stack gap="sm">
    <Row justify="between" align="center"><Box grow minWidth={0}><Heading level={2}>{data.host?.name?`${tr('Crew')} · ${data.host.name}`:tr('Crew')}</Heading></Box>
      <Box direction="row" align="center" shrink={false} gap="xs">
        {(loading||manual)&&!blank&&<Spinner label={status} labelHidden/>}
        <Text muted size="xs">{status}</Text>
        <IconButton icon="refresh" label={tr('立即刷新')} tooltip={tr('立即重新读取全部数据')} variant="ghost" size="xs" disabled={manual} onPress={()=>void refreshNow()}/>
      </Box>
    </Row>
    <Box direction="row" wrap gap="xs">
      <Box grow minWidth={164}><Select label={tr("主机")} labelHidden value={data.host?.mode??'all'} options={[{value:'all',label:tr('全部主机')},{value:'follow',label:tr('跟随当前主机')}]} onChange={value=>void setHost(value as HostMode)}/></Box>
      <Box grow minWidth={164}><Select label={tr("来源聊天")} labelHidden value={filter} options={options} onChange={value=>{say('');set(chat,value);set(chosen,null);set(loosePage,{});set(completedPage,0)}}/></Box>
    </Box>
    {data.error&&<Callout tone="warning" icon="warning"><Text size="xs">{tr('读取失败，保留上次数据：')}{data.error}</Text></Callout>}
    {data.behind?.map(b=>quiet(b)?<Text muted size="xs" key={b.host}>{behindText(b)}</Text>:<Callout tone="warning" icon="warning" key={b.host}><Text size="xs">{behindText(b)}</Text></Callout>)}
    {data.warnings?.map(w=><Callout tone="warning" icon="warning" key={w}><Text size="xs">{w}</Text></Callout>)}
    {read(actionNote)&&<Text muted size="xs">{read(actionNote)}</Text>}
    <Stack gap="xs"><Row justify="between" wrap><Heading level={3}>{tr('进行中')}</Heading><Row gap="xs">{waiting>0&&<Badge tone="warning">{waiting} {tr('等你回复')}</Badge>}{stuck>0&&<Badge tone="danger">{stuck} {tr('卡住')}</Badge>}</Row></Row>{list.length?<Stack gap="sm">{list.map(m=><MachineView key={m.key} machine={m} behind={data.behind?.find(b=>b.host===m.key)}/>)}</Stack>:loading&&blank?<Skeleton lines={2} label={tr('正在读取任务…')}/>:<Text muted size="sm">{(data.updatedAt===null||data.enriching&&!data.rows.length)&&!data.error?tr('正在读取任务…'):tr('现在没有在跑的子代理或派活。')}</Text>}</Stack>
    <Separator/>
    <Completed rows={rows} archive={archive.filter(matches)} limits={data.limits}/>
  </Stack>
}
