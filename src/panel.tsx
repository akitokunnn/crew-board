import { env, atom, Box, Button, Collapsible, Heading, plugin, read, Row, Select, set, shell, Stack, storage, Text, type PanelContext } from 'orca'
import { EMPTY, counts, running, type BoardRow, type HostMode, type HostView, type MainSession, type Snapshot, type Subagent } from './protocol'
import { warGroups, type WarGroup } from './war'
import { SNAPSHOT_KEY } from './cache-key'
import { language, t, generatedText } from './i18n'
const tr=(key:Parameters<typeof t>[0])=>t(key,language(env.locale))
// 带 key 的界面状态跨数据推送与热重载保留；首次打开仍默认折叠。
const snapshot=atom<Snapshot>('board.snapshot.memory',EMPTY),chat=atom('chat','*'),completedOpen=atom('board.completed.open',false)
const activePage=atom('board.active.page',0),completedPage=atom('board.completed.page',0),PAGE=30
const chosen=atom<string|null>(null),reportDetail=atom<{subject?:string;body?:string;path?:string}|null>(null),actionError=atom('action-error','')
// worker 只在内容变化时推送；用时、多久没动靠面板每分钟重画。
const clock=atom('board.clock',Date.now())
const tone={stuck:'danger','waiting-person':'warning','waiting-coordinator':'neutral',working:'success',done:'success'} as const
const icon={stuck:'●', 'waiting-person':'●','waiting-coordinator':'●',working:'●',done:'✓'}
const stateLabel=(row:BoardRow)=>row.lead&&row.group?'':row.outcome==='aborted'?[tr('已中止'),row.takenOverBy&&tr('已由 {} 接手').replace('{}',row.takenOverBy)].filter(Boolean).join(' · '):row.status==='done'?'':row.status==='waiting-coordinator'?tr('等 AI 接手'):row.status==='waiting-person'?tr('等你回复'):row.status==='stuck'?(row.progress?.startsWith('可能已中断')?tr('可能已中断'):tr('卡住')):tr('在干')
export function setup(ctx:PanelContext){
  void plugin.request("board.locale",{locale:env.locale}).catch(()=>{})
  const timer=setInterval(()=>set(clock,Date.now()),60000)
  ctx.subscriptions.push({dispose:()=>clearInterval(timer)})
  const accept=(data:Snapshot)=>{const old=read(snapshot);if(data.updatedAt===null&&old.updatedAt!==null)return;if(data.updatedAt!==null&&(old.updatedAt??0)>data.updatedAt)return;set(clock,Math.max(Date.now(),data.updatedAt??0));set(snapshot,data)}
  ctx.subscriptions.push(plugin.on('board.changed',accept))
  // 首屏直接读已经保存的完整快照，不经 worker 的长扫描队列。
  if(read(snapshot).updatedAt===null)void storage.get(SNAPSHOT_KEY).then(value=>{if(value&&read(snapshot).updatedAt===null)accept({...value as Snapshot,fromCache:true,enriching:true})},()=>{})
  void plugin.request('board.get',undefined,{signal:ctx.signal,timeoutMs:10000}).then(accept,e=>{if(read(snapshot).updatedAt===null)set(snapshot,{...EMPTY,error:String(e)})})
}
async function openRow(row:BoardRow){
  set(actionError,'')
  try{const r=await plugin.request('board.open',{id:row.id});if(!r.ok)set(actionError,r.error||tr('跳转失败'))}catch(e){set(actionError,String(e))}
}
async function setHost(mode:HostMode){
  set(actionError,'');set(chosen,null)
  try{await plugin.request('board.host',{mode})}catch(e){set(actionError,String(e))}
}
async function openReport(row:BoardRow){
  set(actionError,'')
  try{
    if(row.report?.url&&/^https?:\/\//i.test(row.report.url)){await shell.openExternal(row.report.url);return}
    if(read(chosen)===row.id){set(chosen,null);return}
    const r=await plugin.request('board.report',{id:row.id})
    if(r.opened)return
    if(r.error)set(actionError,r.error)
    if(r.body||!r.error){set(reportDetail,{subject:r.subject??row.report?.subject,body:r.body,path:r.path});set(chosen,row.id)}
  }catch(e){set(actionError,String(e))}
}
function compactTitle(title:string) {
  // 官方 Button 没有 truncate 属性；独占标题行后仍为 300px 窄栏保留省略号宽度。
  const width=(ch:string)=>ch.codePointAt(0)!>255||/[WM@#]/.test(ch)?2:1
  if([...title].reduce((n,ch)=>n+width(ch),0)<=38)return title
  let units=0,result=''
  for(const ch of title){units+=width(ch);if(units>36)break;result+=ch}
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
  return row.status==='waiting-person'||row.status==='waiting-coordinator'?`${label} ${shortAge(quiet)}`:label
}
export function metadata(row:BoardRow,now=Date.now()){
  const type=row.agent==='codex'?'Codex':row.agent==='claude'?'Claude':row.agent
  return [type,row.lead&&tr('领头'),row.lead&&row.group?'':row.status==='done'?(row.completedAt&&row.durationKnown!==false?elapsed(row.startedAt,row.completedAt):''):elapsed(row.startedAt,now),stateText(row,now),row.model,row.effort,row.speed==='fast'?'fast':undefined].filter(v=>v&&v.toLowerCase()!=='unknown').join(' · ')
}
export function formatTokens(tokens?:number){
  if(tokens===undefined)return ''
  return `${tokens>=999_950?(tokens/1_000_000).toFixed(2)+'m':tokens>=1000?(tokens/1000).toFixed(1)+'k':tokens} ${"tokens"}`
}
export function rowTooltip(row:BoardRow){
  const meaning=row.outcome==='failed'?tr('× 已失败'):row.outcome==='aborted'?tr('■ 已中止（启动进程已结束，没有最终结果）'):{stuck:tr('● 卡住（或可能已中断）'),'waiting-person':tr('● 等你回复（等待真人处理）'),'waiting-coordinator':tr('● 本轮结束，在等协调 AI'),working:tr('● 进行中'),done:tr('✓ 已完成')}[row.status]
  return [meaning,row.chat&&`${tr('来源：')}${row.chat}`,row.workspace&&`${tr('工作区：')}${row.workspace}`,row.branch&&`${tr('分支：')}${row.branch}`,row.title,row.note&&!meaning.includes(row.note)&&generatedText(row.note,language(env.locale)),row.status!=='done'&&row.progress&&row.progress!==row.note&&`${tr('最新进度：')}${generatedText(row.progress,language(env.locale))}`].filter(Boolean).join('\n').slice(0,1000)
}
const subagentTone={working:'success',stuck:'danger',done:'neutral'} as const
export function subagentText(s:Subagent,now=Date.now()){
  const state=s.status==='working'?tr('在干'):s.status==='stuck'?tr('卡住'):''
  return [`${s.depth>1?'└ ':''}${s.status==='done'?'✓':'●'} ${s.title}`,state,elapsed(s.startedAt,s.completedAt??now),formatTokens(s.tokens)].filter(Boolean).join(' · ')
}
function TaskRow({row}:{row:BoardRow}){
  const tooltip=rowTooltip(row)
  const highlighted=row.status==='stuck'||row.status==='waiting-person'
  const hasReport=row.status==='done'&&(!!row.report||!!row.reportPath),tokens=formatTokens(row.tokens)
  return <Box border={highlighted?tone[row.status]:false} background={highlighted?tone[row.status]:'none'} radius="sm" padding="xs" gap="none">
    <Row align="center" gap="xs">
      <Text tone={row.outcome==='failed'?'danger':row.outcome==='aborted'?'warning':row.lead&&row.group&&row.status!=='stuck'?'neutral':tone[row.status]} muted={row.status==='waiting-coordinator'||!!(row.lead&&row.group)} weight="semibold" size="sm">{row.outcome==='failed'?'×':row.outcome==='aborted'?'■':icon[row.status]}</Text>
      <Box grow minWidth={0}><Row align="center" gap="none"><Button variant="ghost" size="xs" tooltip={tooltip} onPress={()=>openRow(row)}>{compactTitle(row.title)}</Button></Row></Box>
    </Row>
    <Text muted size="xs">{metadata(row,read(clock))}</Text>
    {hasReport?<Row align="center" gap="xs">{tokens&&<Text muted size="xs">{tokens}</Text>}<Button variant="ghost" size="xs" onPress={()=>openReport(row)}>{tr('报告')}</Button></Row>:tokens&&<Text muted size="xs">{tokens}</Text>}
    {row.status!=='done'&&row.progress?.trim()&&<Text tone={row.status==='stuck'?'danger':'neutral'} muted={row.status!=='stuck'} size="xs" truncate>↳ {generatedText(row.progress,language(env.locale)).replace(/\s+/g,' ').trim()}</Text>}
    {row.subagents?.map(s=><Text key={s.id} tone={subagentTone[s.status]} muted={s.status==='done'} size="xs" truncate>{subagentText(s,read(clock))}</Text>)}
    {read(chosen)===row.id&&read(reportDetail)&&<Box border radius="md" padding="sm" gap="xs"><Row justify="between"><Heading level={3}>{tr('报告')}</Heading><Button variant="ghost" size="xs" onPress={()=>set(chosen,null)}>{tr('关闭')}</Button></Row>{read(reportDetail)?.subject&&<Text weight="semibold">{read(reportDetail)?.subject}</Text>}{read(reportDetail)?.body&&<Text>{read(reportDetail)?.body}</Text>}{read(reportDetail)?.path&&<Text muted size="xs">{tr('报告文件：')}{read(reportDetail)?.path}</Text>}</Box>}
  </Box>
}
export function warSummary(group:WarGroup){
  const members=group.rows.filter(r=>!r.lead),{working,stuck}=counts(group.rows)
  return [tr('{} 个 agent').replace('{}',String(members.length)),working&&`${tr('在干')} ${working}`,stuck&&`${tr('卡住')} ${stuck}`].filter(Boolean).join(' · ')
}
// 一个 war 的全部 agent 列在一起（领头在前），不再出现在下面的普通列表里。
function WarRoom({group}:{group:WarGroup}){
  return <Box border radius="md" padding="sm" gap="xs">
    <Heading level={3}>War Room · {group.war.name}</Heading>
    <Text muted size="xs">{warSummary(group)}</Text>
    <Stack gap="xs">{group.rows.map(row=><TaskRow key={row.id} row={row}/>)}</Stack>
  </Box>
}
export type Lane={key:string;title:string;running:boolean;rows:BoardRow[]}
// 进行中按主会话分组：派活挂到派它的主会话下（主会话停了小标题也保留）；showIdle 时没派活的在跑主会话也占一行。
// 组按其中最急的派活排（行已按急缓排好），没派活的组排后面；没有主会话的派活另列。
export function lanes(active:BoardRow[],sessions:MainSession[],showIdle:boolean,host?:HostView){
  const key=(host?:string,id?:string)=>`${host??''}|${id}`,live=new Map(sessions.map(s=>[key(s.host,s.id),s]))
  const where=(h?:string)=>host?.mode==='all'&&h?` · ${host.names?.[h]??h}`:''
  const groups=new Map<string,Lane>(),loose:BoardRow[]=[]
  for(const row of active){
    if(!row.owner){loose.push(row);continue}
    const k=key(row.host,row.owner),session=live.get(k)
    let lane=groups.get(k);if(!lane)groups.set(k,lane={key:k,title:(session?.title??(row.chat||tr('未命名会话')))+where(row.host),running:!!session,rows:[]})
    lane.rows.push(row)
  }
  if(showIdle)for(const [k,s] of live)if(!groups.has(k))groups.set(k,{key:k,title:s.title+where(s.host),running:true,rows:[]})
  return {lanes:[...groups.values()],loose}
}
// 小标题只写主会话名和在不在干，不写模型和 tokens；它派的活缩进列在下面。
function LaneView({lane}:{lane:Lane}){
  return <Stack gap="xs">
    <Row align="center" gap="xs">
      {lane.running&&<Text tone="success" weight="semibold" size="xs">●</Text>}
      <Box grow minWidth={0}><Text weight="semibold" size="xs" truncate>{lane.running?`${lane.title} · ${tr('在干')}`:lane.title}</Text></Box>
    </Row>
    {lane.rows.length>0&&<Box direction="row" gap="none"><Box width={14} shrink={false}/><Box grow minWidth={0} gap="xs">{lane.rows.map(row=><TaskRow key={row.id} row={row}/>)}</Box></Box>}
  </Stack>
}
function PageRows({rows,page,onPage}:{rows:BoardRow[];page:number;onPage:(page:number)=>void}){
  const total=Math.ceil(rows.length/PAGE),index=Math.min(page,Math.max(0,total-1))
  return <Stack gap="xs">{rows.slice(index*PAGE,(index+1)*PAGE).map(row=><TaskRow key={row.id} row={row}/>)}{total>1&&<Row justify="between" align="center"><Button variant="ghost" size="xs" disabled={index===0} onPress={()=>onPage(index-1)}>{tr('上一页')}</Button><Text muted size="xs">{index+1} / {total}</Text><Button variant="ghost" size="xs" disabled={index===total-1} onPress={()=>onPage(index+1)}>{tr('下一页')}</Button></Row>}</Stack>
}
export default function Panel(){
  const data=read(snapshot),options=[{value:'*',label:tr('全部聊天')},...Array.from(new Map(data.rows.filter(r=>r.chatId&&r.chat).map(r=>[r.chatId,r.chat])).entries(),([value,label])=>({value,label}))]
  const filter=options.some(o=>o.value===read(chat))?read(chat):'*'
  const rows=data.rows.filter(r=>filter==='*'||r.chatId===filter),plain=rows.filter(r=>!r.war),active=plain.filter(running),completed=plain.filter(r=>!running(r))
  const wars=warGroups(rows),activeWars=wars.filter(g=>g.active),doneWars=wars.filter(g=>!g.active)
  const open=read(completedOpen),{lanes:groups,loose}=lanes(active,data.sessions??[],filter==='*',data.host)
  return <Stack gap="sm">
    <Row justify="between" align="center"><Heading level={2}>{data.host?.name?`${tr('Crew')} · ${data.host.name}`:tr('Crew')}</Heading><Text muted size="xs">{data.fromCache?tr('缓存 · 更新中'):data.enriching?tr('更新中'):data.updatedAt?tr('自动刷新'):tr('读取中')}</Text></Row>
    <Select label={tr("主机")} labelHidden value={data.host?.mode??'follow'} options={[{value:'follow',label:tr('跟随当前主机')},{value:'all',label:tr('全部主机')}]} onChange={value=>void setHost(value as HostMode)}/>
    <Select label={tr("来源聊天")} labelHidden value={filter} options={options} onChange={value=>{set(chat,value);set(chosen,null);set(activePage,0);set(completedPage,0)}}/>
    {data.error&&<Text tone="warning" size="xs">{tr('读取失败，保留上次数据：')}{data.error}</Text>}
    {data.warnings?.map(w=><Text tone="warning" size="xs" key={w}>{w}</Text>)}
    {read(actionError)&&<Text tone="danger" size="xs">{read(actionError)}</Text>}
    {activeWars.map(g=><WarRoom key={g.war.id} group={g}/>)}
    <Stack gap="xs"><Heading level={3}>{tr('进行中')}</Heading>{active.length||activeWars.length||groups.length?<Stack gap="sm">{groups.map(lane=><LaneView key={lane.key} lane={lane}/>)}{loose.length>0&&<PageRows rows={loose} page={read(activePage)} onPage={p=>set(activePage,p)}/>}</Stack>:<Text muted size="sm">{(data.updatedAt===null||data.enriching&&!data.rows.length)&&!data.error?tr('正在读取任务…'):tr('现在没有在跑的子代理或派活。')}</Text>}</Stack>
    <Collapsible key="board-completed-v1" title={`${tr("已完成")} · ${completed.length+doneWars.length}`} defaultOpen={open} onChange={value=>set(completedOpen,value)}>
      <Stack gap="xs">{doneWars.map(g=><WarRoom key={g.war.id} group={g}/>)}<PageRows rows={completed} page={read(completedPage)} onPage={p=>set(completedPage,p)}/></Stack>
    </Collapsible>
  </Stack>
}
