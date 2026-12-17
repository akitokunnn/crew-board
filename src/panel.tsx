import { Progress, Skeleton, Spinner, Badge, Callout, List, ListItem, Separator, env, atom, Box, Button, IconButton, Collapsible, Heading, plugin, read, Row, Select, set, shell, Stack, storage, Text, type PanelContext } from 'orca'
import { EMPTY, counts, running, type BoardRow, type HostMode, type HostView, type MainSession, type Snapshot, type Subagent, type War } from './protocol'
import { warGroups, type WarGroup } from './war'
import { SNAPSHOT_KEY } from './cache-key'
import { language, t, generatedText } from './i18n'
const tr=(key:Parameters<typeof t>[0])=>t(key,language(env.locale))
// 带 key 的界面状态跨数据推送与热重载保留；首次打开仍默认折叠。
const snapshot=atom<Snapshot>('board.snapshot.memory',EMPTY),chat=atom('chat','*'),completedOpen=atom('board.completed.open',false)
const completedPage=atom('board.completed.page',0),PAGE=30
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
const tone={stuck:'danger','waiting-person':'warning','waiting-coordinator':'neutral',working:'success',done:'success'} as const
const icon={stuck:'●', 'waiting-person':'●','waiting-coordinator':'●',working:'●',done:'✓'}
const stateLabel=(row:BoardRow)=>row.lead&&row.group?'':row.outcome==='aborted'?[tr('已中止'),row.takenOverBy&&tr('已由 {} 接手').replace('{}',row.takenOverBy)].filter(Boolean).join(' · '):row.status==='done'?'':row.status==='waiting-coordinator'?tr('等 AI 接手'):row.status==='waiting-person'?tr('等你回复'):row.status==='stuck'?(row.progress?.startsWith('可能已中断')?tr('可能已中断'):tr('卡住')):tr('在干')
export function setup(ctx:PanelContext){
  void plugin.request("board.locale",{locale:env.locale}).catch(()=>{})
  const timer=setInterval(()=>set(clock,Date.now()),60000)
  let delay:ReturnType<typeof setTimeout>|undefined
  function trackRead(data:Snapshot){
    if(!data.error&&(data.updatedAt===null||data.enriching||data.fromCache)){
      delay??=setTimeout(()=>set(slowRead,true),350)
    }else if(delay!==undefined){
      clearTimeout(delay);delay=undefined;set(slowRead,false)
    }
  }
  trackRead(read(snapshot))
  ctx.subscriptions.push({dispose:()=>{clearInterval(timer);clearTimeout(noteTimer);clearTimeout(delay)}})
  const accept=(data:Snapshot)=>{if(ctx.signal.aborted)return;const old=read(snapshot);if(data.updatedAt===null&&old.updatedAt!==null)return;if(data.updatedAt!==null&&(old.updatedAt??0)>data.updatedAt)return;set(clock,Math.max(Date.now(),data.updatedAt??0));trackRead(data);set(snapshot,data)}
  ctx.subscriptions.push(plugin.on('board.changed',accept))
  // 首屏直接读已经保存的完整快照，不经 worker 的长扫描队列。
  if(read(snapshot).updatedAt===null)void storage.get(SNAPSHOT_KEY).then(value=>{if(value&&read(snapshot).updatedAt===null)accept({...value as Snapshot,fromCache:true,enriching:true})},()=>{})
  void plugin.request('board.get',undefined,{signal:ctx.signal,timeoutMs:10000}).then(accept,e=>{if(read(snapshot).updatedAt===null)accept({...EMPTY,error:String(e)})})
}
async function openRow(row:BoardRow){
  say('')
  try{const r=await plugin.request('board.open',{id:row.id});if(!r.ok)say(r.error||tr('跳转失败'))}catch(e){say(message(e))}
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
    if(read(chosen)===row.id){set(chosen,null);return}
    const r=await plugin.request('board.report',{id:row.id})
    if(r.opened)return
    if(r.error)say(r.error)
    if(r.body||!r.error){set(reportDetail,{subject:r.subject??row.report?.subject,body:r.body,path:r.path});set(chosen,row.id)}
  }catch(e){say(message(e))}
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
  const state=s.outcome==='aborted'?tr('已停止'):s.status==='working'?tr('在干'):s.status==='stuck'?tr('卡住'):''
  return [`${s.depth>1?'└ ':''}${s.outcome==='aborted'?'■':s.status==='done'?'✓':'●'} ${s.title}`,state,elapsed(s.startedAt,s.completedAt??now),formatTokens(s.tokens)].filter(Boolean).join(' · ')
}
function TaskRow({row}:{row:BoardRow}){
  const tooltip=rowTooltip(row)
  const highlighted=row.status==='stuck'||row.status==='waiting-person'
  const hasReport=row.status==='done'&&(!!row.report||!!row.reportPath),tokens=formatTokens(row.tokens)
  return <Box border={highlighted?tone[row.status]:false} background={highlighted?tone[row.status]:'none'} radius="sm" padding="xs" gap="none">
    <Row align="center" gap="xs">
      <Box width={12} shrink={false} align="center"><Text tone={row.outcome==='failed'?'danger':row.outcome==='aborted'?'warning':row.lead&&row.group&&row.status!=='stuck'?'neutral':tone[row.status]} muted={row.status==='waiting-coordinator'||!!(row.lead&&row.group)} weight="semibold" size="sm">{row.outcome==='failed'?'×':row.outcome==='aborted'?'■':icon[row.status]}</Text></Box>
      <Box grow minWidth={0}><Row align="center" gap="none"><Button variant="ghost" size="xs" tooltip={tooltip} onPress={()=>openRow(row)}>{compactTitle(row.title)}</Button></Row></Box>
    </Row>
    <Box direction="row" gap="none">
      <Box width={24} shrink={false}/>
      <Box grow minWidth={0} gap="none">
        <Text muted size="xs">{metadata(row,read(clock))}</Text>
        {hasReport?<Row align="center" gap="xs">{tokens&&<Text muted size="xs">{tokens}</Text>}<Button variant="ghost" size="xs" icon="file-text" onPress={()=>openReport(row)}>{tr('报告')}</Button></Row>:tokens&&<Text muted size="xs">{tokens}</Text>}
        {row.status!=='done'&&row.progress?.trim()&&<Text tone={row.status==='stuck'?'danger':'neutral'} muted={row.status!=='stuck'} size="xs" truncate>↳ {generatedText(row.progress,language(env.locale)).replace(/\s+/g,' ').trim()}</Text>}
        {row.subagents?.map(s=><Text key={s.id} tone={s.outcome==='aborted'?'warning':subagentTone[s.status]} muted={s.status==='done'} size="xs" truncate>{subagentText(s,read(clock))}</Text>)}
      </Box>
    </Box>
    {read(chosen)===row.id&&read(reportDetail)&&<Box border radius="md" padding="sm" gap="xs"><Row justify="between"><Heading level={3}>{tr('报告')}</Heading><Button variant="ghost" size="xs" onPress={()=>set(chosen,null)}>{tr('关闭')}</Button></Row>{read(reportDetail)?.subject&&<Text weight="semibold">{read(reportDetail)?.subject}</Text>}{read(reportDetail)?.body&&<Text>{read(reportDetail)?.body}</Text>}{read(reportDetail)?.path&&<Text muted size="xs">{tr('报告文件：')}{read(reportDetail)?.path}</Text>}</Box>}
  </Box>
}
export function warSummary(group:WarGroup){
  const members=group.rows.filter(r=>!r.lead),{working,stuck}=counts(group.rows)
  return [tr('{} 个 agent').replace('{}',String(members.length)),working&&`${tr('在干')} ${working}`,stuck&&`${tr('卡住')} ${stuck}`].filter(Boolean).join(' · ')
}
// 已完成里的 war：全部 agent 列在一起（领头在前），不再出现在普通列表里。
function WarRoom({group}:{group:WarGroup}){
  return <Box border radius="md" padding="sm" gap="xs">
    <Heading level={3}>War Room · {group.war.name}</Heading>
    <Text muted size="xs">{warSummary(group)}</Text>
    <Stack gap="xs">{group.rows.map(row=><TaskRow key={row.id} row={row}/>)}</Stack>
  </Box>
}
/** 进行中的第二级：一个 War Room，或一个主会话（bot 聊天、自己开的会话）。lead：war 的领头主会话（没有领头会话行时写在框里）。 */
export type Group={key:string;title:string;running:boolean;rows:BoardRow[];war?:War;lead?:{title:string;running:boolean}}
/** 第一级：一台机器。title 只在全部主机时有；loose 是找不到主会话的派活，排在这台机器最后。 */
export type Machine={key:string;title?:string;groups:Group[];loose:BoardRow[]}
// active 已按稳定顺序排好（卡住、等你回复在前，其余按开始时间），组和机器按首次出现排；war 的领头排第一。
// 派 war 成员的主会话就是 war 的领头，由 War Room 框代替它的小标题；它另派的非 war 活照常在它的组里。
// showIdle 时没派活的在跑主会话也占一组，按名字排在最后。
export function machines(active:BoardRow[],sessions:MainSession[],showIdle:boolean,host?:HostView):Machine[]{
  const all=host?.mode==='all',key=(h:string|undefined,id:string)=>`${h??''}|${id}`,live=new Map(sessions.map(s=>[key(s.host,s.id),s]))
  const list=new Map<string,Machine>(),groups=new Map<string,Group>(),leads=new Set<string>()
  const machineOf=(h?:string)=>{const k=all?h??'':'';let m=list.get(k);if(!m)list.set(k,m={key:k,title:all?(k?host?.names?.[k]??k:host?.local):undefined,groups:[],loose:[]});return m}
  const groupOf=(m:Machine,k:string,make:()=>Group)=>{let g=groups.get(k);if(!g){groups.set(k,g=make());m.groups.push(g)}return g}
  for(const row of active){
    const m=machineOf(row.host)
    if(row.war){
      const g=groupOf(m,'war:'+row.war.id,()=>({key:'war:'+row.war!.id,title:`War Room · ${row.war!.name}`,running:false,rows:[],war:row.war}))
      if(row.lead)g.rows.unshift(row);else g.rows.push(row)
      if(row.owner&&!g.lead){const k=key(row.host,row.owner),session=live.get(k);leads.add(k);g.lead={title:session?.title??(row.chat||tr('未命名会话')),running:!!session}}
    }else if(row.owner){
      const k=key(row.host,row.owner),session=live.get(k)
      groupOf(m,k,()=>({key:k,title:session?.title??(row.chat||tr('未命名会话')),running:!!session,rows:[]})).rows.push(row)
    }else m.loose.push(row)
  }
  for(const g of groups.values())if(g.war&&g.rows[0]?.lead)delete g.lead
  if(showIdle)for(const [k,s] of [...live].sort((a,b)=>a[1].title.localeCompare(b[1].title)))if(!groups.has(k)&&!leads.has(k))groupOf(machineOf(s.host),k,()=>({key:k,title:s.title,running:true,rows:[]}))
  // 本机在前，其余机器按配对列表的顺序。
  const order=Object.keys(host?.names??{}),rank=(k:string)=>k===''?-1:order.includes(k)?order.indexOf(k):order.length
  return [...list.values()].sort((a,b)=>rank(a.key)-rank(b.key))
}
const toggleCollapsed=(key:string,open:boolean)=>{say('');set(collapsed,[...read(collapsed).filter(k=>k!==key),...open?[key]:[]].slice(-100))}
function GroupView({group}:{group:Group}){
  const open=!read(collapsed).includes(group.key)
  const {working,stuck}=counts(group.rows)
  const members=group.war?group.rows.filter(r=>!r.lead):[]
  const ended=members.filter(r=>!running(r)).length
  const toggle=()=>toggleCollapsed(group.key,open)
  return <Box border={group.war?'accent':false} radius="md" gap="none">
    <Box background={group.war?'accent':'none'} radius="sm">
      <List><ListItem key={`group:${group.key}`} icon={group.war?'layers':group.running?'bot':'branch'} onPress={group.rows.length?toggle:undefined}>
        <Row align="center" gap="xs">
          <Box grow minWidth={0}><Text size="sm" weight="semibold" truncate>{group.war?'War Room':group.title}</Text></Box>
          <Box direction="row" shrink={false} align="center" gap="xs">
            {working>0?<Badge tone="success">{working} {tr('在干')}</Badge>:group.running&&!group.war&&<Badge tone="success">{tr('在干')}</Badge>}
            {stuck>0&&<Badge tone="danger">{stuck} {tr('卡住')}</Badge>}
            {group.rows.length>0&&<Text muted size="sm">{open?'▾':'▸'}</Text>}
          </Box>
        </Row>
      </ListItem></List>
    </Box>
    {group.war&&<Box padding="sm"><Text size="sm" weight="semibold">{group.war.name}</Text>
      {members.length>=2&&<Progress label={`${tr('已结束')} ${ended} / ${members.length}`} value={100*ended/members.length}/>}
      {open&&group.lead&&<Text muted size="xs" truncate>{`${tr('领头：')}${group.lead.title}${group.lead.running?` · ${tr('在干')}`:''}`}</Text>}</Box>}
    {open&&group.rows.length>0&&<Box paddingX="sm" gap="xs" paddingY={group.war?'xs':'none'}>
      {group.rows.map(row=><TaskRow key={row.id} row={row}/>)}
    </Box>}
  </Box>
}
function MachineView({machine}:{machine:Machine}){
  const page=read(loosePage)[machine.key]??0,key=`machine:${machine.key}`,open=!machine.title||!read(collapsed).includes(key)
  const {working,stuck}=counts([...machine.groups.flatMap(g=>g.rows),...machine.loose])
  return <Stack gap="sm">
    {machine.title&&<Box border background="muted" radius="md"><List><ListItem key={key} icon="terminal" onPress={()=>toggleCollapsed(key,open)}>
      <Row align="center" gap="xs">
        <Box grow minWidth={0}><Text weight="semibold" size="sm" truncate>{machine.title}</Text></Box>
        <Box direction="row" shrink={false} align="center" gap="xs">
          {working>0&&<Badge tone="success">{working} {tr('在干')}</Badge>}
          {stuck>0&&<Badge tone="danger">{stuck} {tr('卡住')}</Badge>}
          <Text muted size="sm">{open?'▾':'▸'}</Text>
        </Box>
      </Row>
    </ListItem></List></Box>}
    {open&&machine.groups.map(g=><GroupView key={g.key} group={g}/>)}
    {open&&machine.loose.length>0&&<PageRows rows={machine.loose} page={page} onPage={p=>set(loosePage,{...read(loosePage),[machine.key]:p})}/>}
  </Stack>
}
function PageRows({rows,page,onPage}:{rows:BoardRow[];page:number;onPage:(page:number)=>void}){
  const total=Math.ceil(rows.length/PAGE),index=Math.min(page,Math.max(0,total-1))
  return <Stack gap="xs">{rows.slice(index*PAGE,(index+1)*PAGE).map(row=><TaskRow key={row.id} row={row}/>)}{total>1&&<Row justify="between" align="center"><Button variant="ghost" size="xs" disabled={index===0} onPress={()=>onPage(index-1)}>{tr('上一页')}</Button><Text muted size="xs">{index+1} / {total}</Text><Button variant="ghost" size="xs" disabled={index===total-1} onPress={()=>onPage(index+1)}>{tr('下一页')}</Button></Row>}</Stack>
}
export default function Panel(){
  const data=read(snapshot),options=[{value:'*',label:tr('全部聊天')},...Array.from(new Map(data.rows.filter(r=>r.chatId&&r.chat).map(r=>[r.chatId,r.chat])).entries(),([value,label])=>({value,label}))]
  const filter=options.some(o=>o.value===read(chat))?read(chat):'*'
  const rows=data.rows.filter(r=>filter==='*'||r.chatId===filter),completed=rows.filter(r=>!r.war&&!running(r))
  const wars=warGroups(rows),activeWars=new Set(wars.filter(g=>g.active).map(g=>g.war.id)),doneWars=wars.filter(g=>!g.active)
  const open=read(completedOpen),list=machines(rows.filter(r=>r.war?activeWars.has(r.war.id):running(r)),data.sessions??[],filter==='*',data.host)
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
      <Box grow minWidth={164}><Select label={tr("主机")} labelHidden value={data.host?.mode??'follow'} options={[{value:'follow',label:tr('跟随当前主机')},{value:'all',label:tr('全部主机')}]} onChange={value=>void setHost(value as HostMode)}/></Box>
      <Box grow minWidth={164}><Select label={tr("来源聊天")} labelHidden value={filter} options={options} onChange={value=>{say('');set(chat,value);set(chosen,null);set(loosePage,{});set(completedPage,0)}}/></Box>
    </Box>
    {data.error&&<Callout tone="warning" icon="warning"><Text size="xs">{tr('读取失败，保留上次数据：')}{data.error}</Text></Callout>}
    {data.warnings?.map(w=><Callout tone="warning" icon="warning" key={w}><Text size="xs">{w}</Text></Callout>)}
    {read(actionNote)&&<Text muted size="xs">{read(actionNote)}</Text>}
    <Stack gap="xs"><Heading level={3}>{tr('进行中')}</Heading>{list.length?<Stack gap="sm">{list.map(m=><MachineView key={m.key} machine={m}/>)}</Stack>:loading&&blank?<Skeleton lines={2} label={tr('正在读取任务…')}/>:<Text muted size="sm">{(data.updatedAt===null||data.enriching&&!data.rows.length)&&!data.error?tr('正在读取任务…'):tr('现在没有在跑的子代理或派活。')}</Text>}</Stack>
    <Separator/>
    <Collapsible key="board-completed-v1" title={`${tr("已完成")} · ${completed.length+doneWars.length}`} defaultOpen={open} onChange={value=>set(completedOpen,value)}>
      <Stack gap="xs">{doneWars.map(g=><WarRoom key={g.war.id} group={g}/>)}<PageRows rows={completed} page={read(completedPage)} onPage={p=>set(completedPage,p)}/></Stack>
    </Collapsible>
  </Stack>
}
