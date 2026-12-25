import { assert, mockHost, mount, test } from 'orca/testing'
import {generatedText} from './i18n'
import * as panel from './panel'
import { fixture } from './fixtures'
import { dayStart, dateLabel, HISTORY_KEY } from './history'
import { visibleRows } from './protocol'
type View=Awaited<ReturnType<typeof mount>>
const groupBox=(view:View,title:string,...badges:string[])=>view.findAll({type:'ListItem'}).find(e=>
  e.text.includes(title)&&badges.every(label=>e.text.includes(label)))??null
test('英文复合进度完整翻译',()=>{assert.equal(generatedText('可能已中断 · 执行命令','en'),'Possibly interrupted · Running command')})
test('不显示 unknown 档位',()=>{assert.ok(!panel.metadata({...fixture.rows[2],model:'unknown',effort:'unknown'}).includes('unknown'))})
test('刚开始的派活不用等分钟时钟就显示用时',async()=>{
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>fixture}}),locale:'zh-CN'})
  const row={...fixture.rows[2],agent:'codex',model:'',effort:'',startedAt:Date.now()+1000}
  await view.post('board.changed',{updatedAt:row.startedAt+3000,rows:[row]})
  assert.ok(view.find({text:'在干 · 3秒 · Codex'}));await view.unmount()
})
test('筛选聊天、点击任务、打开报告与实时更新',async()=>{
  let opened=''
  const host=mockHost({requests:{'board.get':()=>fixture,'board.open':({id})=>{opened=id;return {ok:true}},'board.report':({id})=>({subject:'报告',body:fixture.rows.find(r=>r.id===id)?.report?.body})}})
  const view=await mount(panel,{host,locale:"zh-CN"})
  assert.ok(view.find({text:'Refactor parser'}))
  assert.ok(view.find({text:'进行中'}));assert.ok(view.find({type:'Collapsible'}));assert.equal(view.find({text:'Parser 设计稿'}),null)
  await view.select({label:'来源聊天'},'parser')
  assert.ok(view.find({text:'Refactor parser'}))
  assert.equal(view.find({text:'独立 review'}),null)
  await view.press({text:'Refactor parser'})
  assert.equal(opened,'stuck')
  await view.select({label:'来源聊天'},'*')
  await view.toggle({type:'Collapsible'})
  assert.ok(view.find({text:'Parser 设计稿'}))
  await view.press({text:'报告'})
  assert.ok(view.find({text:'这里是测试报告正文。'}))
  await view.post('board.changed',{updatedAt:Date.now(),rows:[]})
  assert.ok(view.find({text:'现在没有在跑的子代理或派活。'}))
  assert.deepEqual(view.errors,[]);assert.deepEqual(view.refusals,[])
  await view.unmount()
})
test('时长从开始到结束；缺失项和 standard 省略，fast 和 tokens 明确才显示',()=>{
  const row={...fixture.rows[4],startedAt:1000,completedAt:181000,model:'',effort:'',speed:'standard',tokens:270900}
  assert.equal(panel.metadata(row,999999),'Claude · 3分')
  assert.equal(panel.metadata({...row,durationKnown:false},999999),'Claude')
  assert.equal(panel.metadata({...row,speed:'fast',effort:'high',model:'opus'},999999),'Claude · 3分 · opus · high · fast')
  assert.equal(panel.metadata({...row,status:'working',startedAt:1000,tokens:undefined},61000),'在干 · 1分 · Claude','读不到模型名时留着 Claude')
  assert.equal(panel.metadata({...row,status:'working',startedAt:1000,model:'claude-opus-5-6',effort:'medium'},61000),'在干 · 1分 · opus-5-6 · medium')
  assert.equal(panel.formatTokens(999),'999 tokens');assert.equal(panel.formatTokens(270900),'270.9k tokens');assert.equal(panel.formatTokens(1430000),'1.43m tokens');assert.equal(panel.formatTokens(undefined),'')
  assert.equal(panel.formatTokens(999949),'999.9k tokens');assert.equal(panel.formatTokens(999950),'1.00m tokens');assert.equal(panel.formatTokens(999999),'1.00m tokens')
})
test('dispatch 与 Orca 派活共享进行中，显示独立 tokens 和可能中断进度',async()=>{
  const {tokens:_,...base}=fixture.rows[0]
  const host=mockHost({requests:{'board.get':()=>({updatedAt:Date.now(),rows:[{...base,id:'d',agent:'dispatch·codex',title:'外派任务',progress:'可能已中断',tokens:1430000},fixture.rows[2]]})}})
  const view=await mount(panel,{host,locale:"zh-CN"})
  assert.ok(view.find({text:'外派任务'}));assert.ok(view.find({text:'Integration check'}));assert.equal(view.find({text:'1.43m tokens'}),null,'没结束的行 tokens 在悬停里');assert.ok(panel.rowTooltip({...base,tokens:1430000}).includes('1.43m tokens'));assert.ok(view.find({text:'↳ 可能已中断'}))
  assert.ok(view.find({text:'↳ 全量构建中，无冲突'}))
  assert.deepEqual(view.errors,[]);await view.unmount()
})
test('只有进行中且有进度才绘制进度行，时钟悬停区分等待对象',async()=>{
  const active=fixture.rows[2],done={...fixture.rows[4],progress:'完成任务不应显示这一行'},waiting=fixture.rows[6]
  const host=mockHost({requests:{'board.get':()=>({updatedAt:Date.now(),rows:[active,done,waiting,{...fixture.rows[3],progress:''}]})}})
  const view=await mount(panel,{host,locale:"zh-CN"})
  assert.ok(view.find({text:'↳ 全量构建中，无冲突'}));assert.ok(view.find({text:'↳ 等待协调者确认报告'}))
  await view.toggle({type:'Collapsible'})
  assert.equal(view.find({text:'↳ 完成任务不应显示这一行'}),null)
  assert.ok(panel.rowTooltip(waiting).startsWith('● 等待协调 AI 回复'))
  assert.ok(panel.rowTooltip({...waiting,status:'waiting-person'}).startsWith('● 等你回复'))
  assert.ok(panel.metadata(waiting).includes('等派活的 AI'));assert.ok(panel.metadata({...waiting,status:'waiting-person'}).includes('等你回复'))
  assert.deepEqual(view.errors,[]);await view.unmount()
})
test('大量完成行分页而非全树渲染，刷新不会把已展开折叠项盖回去',async()=>{
  const done=Array.from({length:95},(_,i)=>({...fixture.rows[4],id:`item-${i}`,title:`完成任务 ${i}`}))
  const data={updatedAt:Date.now(),rows:done}
  const host=mockHost({requests:{'board.get':()=>data}}),view=await mount(panel,{host,locale:"zh-CN"})
  assert.equal(view.find({text:'完成任务 0'}),null)
  await view.toggle({type:'Collapsible'});assert.ok(view.find({text:'完成任务 0'}));assert.equal(view.find({text:'完成任务 30'}),null)
  await view.post('board.changed',{...data,updatedAt:Date.now()+1});assert.ok(view.find({text:'完成任务 0'}))
  await view.press({text:'下一页'});assert.equal(view.find({text:'完成任务 0'}),null);assert.ok(view.find({text:'完成任务 30'}));assert.equal(view.find({text:'完成任务 60'}),null)
  assert.deepEqual(view.errors,[]);await view.unmount()
})
test('长完成标题独占标题行，报告移到 tokens 行并保留独立点击',async()=>{
  const title='Windows 多模态：第一波独立评审（C1/N1/R0）',row={...fixture.rows[4],title}
  const host=mockHost({requests:{'board.get':()=>({updatedAt:Date.now(),rows:[row]}),'board.report':()=>({subject:row.report?.subject,body:row.report?.body})}}),view=await mount(panel,{host,locale:"zh-CN"})
  await view.toggle({type:'Collapsible'})
  assert.ok(view.find({text:'Windows 多模态：第一波独立…'}));assert.ok(view.find({type:'Button',text:'报告'}));assert.ok(panel.rowTooltip(row).includes(title))
  await view.press({type:'Button',text:'报告'});assert.ok(view.find({text:'这里是测试报告正文。'}))
  const {tokens:_,...withoutTokens}=row;await view.post('board.changed',{updatedAt:Date.now()+1,rows:[withoutTokens]});assert.ok(view.find({type:'Button',text:'报告'}));assert.equal(view.find({text:'123.5k tokens'}),null)
  assert.deepEqual(view.errors,[]);await view.unmount()
})

test('进行中状态词后带时长：在干安静 5 分钟以上写没动，等待写等了多久',()=>{
  const base={...fixture.rows[4],status:'working' as const,startedAt:0,model:'',effort:'',speed:''},now=20*3600000
  assert.equal(panel.stateText({...base,since:now-4*60000},now),'在干')
  assert.equal(panel.stateText({...base,since:now-12*60000},now),'在干 12分没动')
  assert.equal(panel.stateText({...base,status:'waiting-coordinator',since:now-18*3600000-5*60000},now),'等派活的 AI 18小时')
  assert.equal(panel.stateText({...base,status:'waiting-person',since:now-30000},now),'等你回复 1分')
  assert.equal(panel.stateText({...base,status:'stuck',since:now-3600000},now),'卡住')
})

test('English panel locale renders English chrome and report',async()=>{
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>fixture}}),locale:'en-US'})
  assert.ok(view.find({text:'Crew'}));assert.ok(view.find({text:'In progress'}));assert.ok(view.find({label:'Source chat'}))
  await view.toggle({type:'Collapsible'});assert.ok(view.find({type:'Button',text:'Report'}));assert.ok(panel.metadata(fixture.rows[4]).includes('10m'));assert.ok(view.find({text:'123.5k tokens'}))
  await view.unmount()
})

test('报告打不开时面板显示原因和文件位置，不静默',async()=>{
  const {report:_,...done}=fixture.rows[4],row={...done,reportPath:'C:/外面/report.md'}
  const host=mockHost({requests:{'board.get':()=>({updatedAt:Date.now(),rows:[row]}),'board.report':()=>({path:row.reportPath,error:'打开报告失败：报告不在任何 Orca 工作区内，无法打开'})}}),view=await mount(panel,{host,locale:'zh-CN'})
  // 「已完成」展开状态是带 key 的 atom，会沿用前面测试的结果。
  if(!view.find({type:'Button',text:'报告'}))await view.toggle({type:'Collapsible'})
  await view.press({type:'Button',text:'报告'})
  assert.ok(view.find({text:'打开报告失败：报告不在任何 Orca 工作区内，无法打开'}))
  assert.ok(view.find({type:'Text',text:/报告文件：\s*C:\/外面\/report\.md/}))
  await view.press({type:'Button',text:'关闭'})
  assert.deepEqual(view.errors,[]);await view.unmount()
})
test('已中止归入已完成，显示中止与接手者',()=>{
  const row={...fixture.rows[4],agent:'dispatch·codex',outcome:'aborted' as const,takenOverBy:'x_finish',model:'',effort:'',speed:''}
  assert.ok(panel.metadata(row).endsWith('已中止 · 已由 x_finish 接手'))
  assert.ok(panel.rowTooltip(row).startsWith('■ 已中止'))
})
test('子代理显示在所属任务下：在干/卡住/完成、用时与 tokens',async()=>{
  const now=Date.now(),sub={type:'general-purpose',model:'claude-opus-5-5',depth:1}
  const row={...fixture.rows[2],subagents:[{...sub,id:'a',title:'Timeline sheets 1-8',status:'done' as const,startedAt:now-300000,completedAt:now-180000,tokens:95497},{...sub,id:'b',title:'导出成片',status:'working' as const,startedAt:now-120000,tokens:61200},{...sub,id:'c',title:'没有动静',status:'stuck' as const,startedAt:now-1800000,depth:2}]}
  assert.equal(panel.subagentText(row.subagents[0],now),'✓ Timeline sheets 1-8 · 2分 · 95.5k tokens')
  assert.equal(panel.subagentText(row.subagents[1],now),'● 导出成片 · 在干 · 2分 · 61.2k tokens')
  assert.equal(panel.subagentText(row.subagents[2],now),'└ ● 没有动静 · 卡住 · 30分')
  assert.equal(panel.subagentText({...sub,id:'d',title:'Set up VNC',status:'done',outcome:'aborted',startedAt:now-300000,completedAt:now-240000},now),'■ Set up VNC · 已停止 · 1分')
  const host=mockHost({requests:{'board.get':()=>({updatedAt:now,rows:[row]})}}),view=await mount(panel,{host,locale:"zh-CN"})
  assert.ok(view.find({text:'Integration check'}));assert.ok(view.find({text:'✓ Timeline sheets 1-8 · 2分 · 95.5k tokens'}))
  assert.deepEqual(view.errors,[]);await view.unmount()
})
test('War Room：每个进行中的 war 一个分组，领头在前，成员不在普通列表重复；成员都完成后分组进已完成',async()=>{
  const now=Date.now(),war={id:'20261207-1133-greet',name:'问候函数'}
  const lead={...fixture.rows[2],id:'session:lead',title:'开 war 的聊天',agent:'claude',group:true,lead:true,war,subagents:[]}
  const leader={...fixture.rows[2],id:'leader',title:'后端块',war},tester={...fixture.rows[4],id:'tester',title:'测试线',war}
  const group={war,rows:[lead,leader,tester],active:true}
  const host=mockHost({requests:{'board.get':()=>({updatedAt:now,rows:[lead,leader,{...tester,status:'working'},fixture.rows[3]]})}}),view=await mount(panel,{host,locale:"zh-CN"})
  try{
  assert.equal(view.find({type:'Progress'})?.props.value,0)
  await view.post('board.changed',{updatedAt:now,rows:[lead,leader,tester,fixture.rows[3]]})
  assert.equal(view.find({type:'Progress'})?.props.value,50)
  assert.equal(panel.warSummary(group),'2 个 agent · 在干 1')
  assert.ok(panel.metadata(lead,now).startsWith('Claude · 领头'));assert.ok(!panel.metadata(lead,now).includes('在干'))
  assert.ok(groupBox(view,'War Room','1 在干'));assert.ok(view.find({text:'后端块'}));assert.ok(view.find({text:'测试线'}))
  assert.equal(view.findAll({text:'后端块'}).length,1);assert.ok(view.find({text:'独立 review'}))
  await view.post('board.changed',{updatedAt:now+1,rows:[lead,{...leader,status:'done',completedAt:now},tester]})
  assert.equal(view.find({type:'Progress'}),null)
  assert.equal(groupBox(view,'War Room'),null,'成员都完成后不再占进行中')
  await view.toggle({type:'Collapsible'});assert.ok(view.find({text:'War Room · 问候函数'}))
  assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})
test('标题显示当前主机名，切换「全部主机」发给 worker',async()=>{
  let mode=''
  const host=mockHost({requests:{'board.get':()=>({...fixture,host:{mode:'follow',name:'Studio'}}),'board.host':(input)=>{mode=input.mode;return {ok:true}}}})
  const view=await mount(panel,{host,locale:"en-US"})
  assert.ok(view.find({text:'Crew · Studio'}))
  await view.select({label:'Host'},'all')
  assert.equal(mode,'all')
  await view.post('board.changed',{updatedAt:Date.now(),rows:[],host:{mode:'all'}})
  assert.ok(view.find({text:'Crew'}));assert.equal(view.find({text:'Crew · Studio'}),null)
  assert.deepEqual(view.errors,[]);await view.unmount()
})
test('进行中按主会话分组：在跑的带 ● 和计数，停了的保留标题不带 ●，没主会话的派活照常列',async()=>{
  const now=Date.now(),{progress:_p,...base}=fixture.rows[2]
  const a={...base,id:'a',title:'迁移源码版',owner:'topic',chat:'Pico · 迁移'},b={...base,id:'b',title:'清理缓存',owner:'topic',chat:'Pico · 迁移'}
  const c={...base,id:'c',title:'复核后收尾',owner:'gone',chat:'Atlas · 测试代码隔离'},d={...base,id:'d',title:'外派任务',agent:'dispatch·codex'}
  const sessions=[{id:'topic',title:'Pico · 迁移'},{id:'home',title:'Pico · Home'}]
  const [{title,lanes:[m]}]=panel.machines([a,c,b,d],sessions,true)
  assert.equal(title,undefined,'跟随当前主机时不写机器一级')
  assert.deepEqual(m.groups.map(g=>[g.title,g.running,g.rows.map(r=>r.id)]),[['Pico · 迁移',true,['a','b']],['Atlas · 测试代码隔离',false,['c']],['Pico · Home',true,[]]])
  assert.deepEqual(m.loose.map(r=>r.id),['d'])
  // 筛了聊天时，没派活的主会话不占组。
  assert.equal(panel.machines([a],sessions,false)[0].lanes[0].groups.length,1)
  const host=mockHost({requests:{'board.get':()=>({updatedAt:now,rows:[a,b,c,d],sessions})}}),view=await mount(panel,{host,locale:'zh-CN'})
  try{
    assert.ok(groupBox(view,'Pico · 迁移','2 在干'));assert.ok(groupBox(view,'Pico · Home','在干'));assert.ok(groupBox(view,'Atlas · 测试代码隔离','1 在干'))
    assert.ok(view.find({text:'迁移源码版'}));assert.ok(view.find({text:'外派任务'}));assert.equal(view.find({text:'现在没有在跑的子代理或派活。'}),null)
    // 组能收起，收起后只剩标题行；刷新后仍是收起的。
    await view.press(groupBox(view,'Pico · 迁移','2 在干')!)
    assert.equal(view.find({text:'迁移源码版'}),null);assert.ok(groupBox(view,'Pico · 迁移','2 在干'))
    await view.post('board.changed',{updatedAt:now+1,rows:[a,b,c,d],sessions})
    assert.equal(view.find({text:'迁移源码版'}),null);assert.ok(view.find({text:'复核后收尾'}))
    await view.press(groupBox(view,'Pico · 迁移','2 在干')!);assert.ok(view.find({text:'迁移源码版'}))
    // 只有在跑的主会话、没有派活时也不显示「没有在跑」。
    await view.post('board.changed',{updatedAt:now+2,rows:[],sessions:[sessions[1]]})
    assert.ok(groupBox(view,'Pico · Home','在干'));assert.equal(view.find({text:'现在没有在跑的子代理或派活。'}),null)
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})
test('全部主机：每台机器一个一级标题，本机在前写机器名，组和派活挂在各自机器下',async()=>{
  const now=Date.now(),{progress:_p,...base}=fixture.rows[2],view_={mode:'all' as const,names:{env:'Studio'},local:'Laptop'}
  const remote={...base,id:'r',title:'远程的活',host:'env',owner:'lead',chat:'Bot · 主轴',startedAt:now-9000},local={...base,id:'l',title:'本机的活',owner:'home',chat:'Pico · Home',startedAt:now-1000}
  const loose={...base,id:'x',title:'远程没归属',host:'env',startedAt:now-5000}
  const ms=panel.machines(visibleRows([remote,local,loose],now,false),[{id:'home',title:'Pico · Home'}],true,view_)
  assert.deepEqual(ms.map(({title,lanes:[l]})=>[title,l.groups.map(g=>g.title),l.loose.map(r=>r.id)]),[['Laptop',['Pico · Home'],[]],['Studio',['Bot · 主轴'],['x']]])
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:now,rows:[remote,local,loose],sessions:[{id:'home',title:'Pico · Home'}],host:view_})}}),locale:'zh-CN'})
  try{assert.ok(view.find({text:'Laptop'}));assert.ok(view.find({text:'Studio'}));assert.ok(groupBox(view,'Bot · 主轴','1 在干'));assert.ok(view.find({text:'远程没归属'}));assert.deepEqual(view.errors,[])}finally{await view.unmount()}
})
test('机器 → bot → 聊天三级：同一个 bot 的聊天收在一起，不和别的 bot 穿插，标题不重复 bot 名',async()=>{
  const now=Date.now(),{progress:_p,...base}=fixture.rows[2],view_={mode:'all' as const,names:{env:'Studio'},local:'Laptop'}
  const work=(id:string,bot:string|undefined,chat:string,startedAt:number,extra:object={})=>({...base,id,title:`活 ${id}`,host:'env',...bot?{bot}:{},...chat?{owner:`${bot}-${chat}`}:{},chat:bot?`${bot} · ${chat}`:chat,startedAt,...extra})
  const war={id:'w1',name:'第一批'}
  // 开始时间故意让两个 bot 交错；e 没有认出聊天，但知道是 Pico 派的；mine 是自己开的会话派的，开始得最早。
  const rows=[work('mine',undefined,'自己开的会话',now-9500),work('a','Pico','迁移',now-9000),work('b','Atlas','主轴',now-8000),work('c','Pico','Home',now-7000),work('d','Atlas','主轴',now-6000,{war}),work('e','Pico','',now-5000)]
  const sessions=[{id:'Atlas-Home',title:'Atlas · Home',host:'env',bot:'Atlas'},{id:'Pico-Home',title:'Pico · Home',host:'env',bot:'Pico',status:'waiting-person' as const},{id:'local',title:'Pico · Home',bot:'Pico'}]
  const ms=panel.machines(visibleRows(rows,now,false),sessions,true,view_)
  assert.deepEqual(ms.map(m=>[m.title,m.lanes.map(l=>[l.title,l.groups.map(g=>[g.title,g.rows.map(r=>r.id)]),l.loose.map(r=>r.id),l.main])]),[
    ['Laptop',[['Pico',[['Home',[]]],[],1]]],
    ['Studio',[['Pico',[['迁移',['a']],['Home',['c']]],['e'],0],['Atlas',[['主轴',['b']],['War Room · 第一批',['d']],['Home',[]]],[],1],[undefined,[['自己开的会话',['mine']]],[],0]]]])
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:now,rows,sessions,host:view_})}}),locale:'zh-CN'})
  try{
    const pico=()=>groupBox(view,'Pico','3 在干')
    assert.ok(groupBox(view,'Studio','7 在干'));assert.ok(pico());assert.ok(groupBox(view,'Atlas','3 在干'))
    assert.ok(!pico()!.text.includes('等你回复'),'展开时由聊天自己写')
    assert.ok(pico()!.text.includes('▾')&&!pico()!.text.includes('个聊天'))
    await view.press(pico()!)
    assert.ok(pico()!.text.includes('▸')&&!pico()!.text.includes('个聊天'),'有人在等你就不写藏了几个聊天')
    const home=view.findAll({type:'ListItem'}).filter(e=>e.text.includes('Home')).at(-1)!
    assert.ok(!/[▾▸]/.test(home.text),'没有内容可展开的聊天不画箭头')
    for(const text of ['活 a','活 c','活 e','迁移'])assert.equal(view.find({text}),null,text)
    assert.ok(view.find({text:'活 b'}),'别的 bot 不受影响')
    assert.ok(pico()!.text.includes('等你回复'),'收起后仍看得到有聊天在等你')
    assert.deepEqual(view.persisted.plugin['board.collapsed'],['bot:env|Pico'])
    await view.press(groupBox(view,'Atlas')!);assert.ok(groupBox(view,'Atlas','▸','3 个聊天'),'收起的标题写明里面有几个聊天')
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})
test('有人等你、有人卡住写在「进行中」右边；聊天和 War Room 收起后也看得到，离线机器上次看到的不算',async()=>{
  const now=Date.now(),{progress:_p,...base}=fixture.rows[2],work=(id:string,owner:string,extra:object={})=>({...base,id,title:`活 ${id}`,bot:'Pico',owner,chat:`Pico · ${owner}`,...extra})
  const sub={id:'s',title:'核对',model:'',type:'',startedAt:now-60000,depth:1,status:'waiting-person' as const},war={id:'w',name:'第一批'}
  const lead={...base,id:'lead',title:'领头会话',bot:'Pico',chat:'Pico · 主轴',war,lead:true,group:true},gone={status:'last-seen' as const,seen:'waiting-person' as const,host:'env'}
  const rows=[work('a','迁移',{status:'waiting-person'}),work('b','清理',{subagents:[sub]}),work('c','检查',{status:'stuck'}),lead,work('d','主轴',{war}),work('e','远程',gone)]
  const sessions=[{id:'主轴',title:'Pico · 主轴',bot:'Pico',status:'waiting-person' as const},{id:'远程',title:'Pico · 远程',bot:'Pico',host:'env',status:'last-seen' as const}]
  const data={updatedAt:now,rows,sessions,host:{mode:'all' as const,names:{env:'Studio'},local:'Laptop'}}
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>data}}),locale:'zh-CN'})
  const badge=(text:string)=>view.findAll({type:'Badge'}).some(b=>b.text===text)
  try{
    assert.ok(badge('3 等你回复'));assert.ok(badge('1 卡住'))
    assert.ok(groupBox(view,'War Room','等你回复'));assert.ok(view.find({text:'领头：主轴 · 等你回复'}))
    for(const [title,label] of [['迁移','等你回复'],['清理','等你回复'],['检查','卡住']]){
      if(label==='等你回复')assert.ok(!groupBox(view,title)!.text.includes(label),'展开时由任务自己写')
      await view.press(groupBox(view,title)!)
      assert.ok(groupBox(view,title,'▸',label),title);assert.ok(!groupBox(view,title)!.text.includes('1 条'),'有要紧的就不写藏了几条')
    }
    await view.press(groupBox(view,'Studio')!);assert.ok(!groupBox(view,'Studio')!.text.includes('等你回复'))
    await view.post('board.changed',{...data,updatedAt:now+1,rows:[work('f','迁移')],sessions:[]})
    assert.ok(!view.findAll({type:'Badge'}).some(b=>/等你回复|卡住/.test(b.text)),'没有就什么都不写')
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})
test('聊天有事项等你定：在干照算，旁边另标等你回复；没派活的空闲聊天不为它列出来',async()=>{
  const now=Date.now(),{progress:_p,...base}=fixture.rows[2],row=(id:string,owner:string,extra:object={})=>({...base,id,title:`活 ${id}`,bot:'Pico',owner,chat:`Pico · ${owner}`,...extra})
  const session=(id:string,extra:object={})=>({id,title:`Pico · ${id}`,bot:'Pico',asks:true,...extra}),war={id:'w',name:'第一批'}
  const data={updatedAt:now,rows:[row('a','迁移'),row('b','清理'),row('c','主轴',{war})],sessions:[session('迁移'),session('清理',{status:'idle' as const}),session('主轴'),session('闲着',{status:'idle' as const})]}
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>data}}),locale:'zh-CN'})
  const top=()=>view.findAll({type:'Badge'}).find(b=>/^\d+ 等你回复$/.test(b.text))?.text
  try{
    assert.equal(top(),'3 等你回复')
    assert.ok(groupBox(view,'迁移','等你回复','1 + 1 在干'));assert.ok(groupBox(view,'清理','等你回复','1 在干'));assert.ok(groupBox(view,'War Room','等你回复'))
    assert.equal(groupBox(view,'闲着'),null)
    await view.press(groupBox(view,'Pico')!);assert.ok(groupBox(view,'Pico','▸','等你回复'))
    await view.post('board.changed',{...data,updatedAt:now+1,sessions:data.sessions.map(({asks:_,...s})=>s)})
    assert.equal(top(),undefined);assert.ok(!groupBox(view,'Pico')!.text.includes('等你回复'))
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})
test('英文只有一个时用单数',async()=>{
  const now=Date.now(),row={...fixture.rows[2],owner:'topic',bot:'Pico',chat:'Pico · Topic'}
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:now,rows:[row],sessions:[]})}}),locale:'en-US'})
  try{
    await view.press(groupBox(view,'Topic')!);assert.ok(groupBox(view,'Topic','1 task')&&!groupBox(view,'Topic','1 tasks'))
    await view.press(groupBox(view,'Pico')!);assert.ok(groupBox(view,'Pico','1 chat')&&!groupBox(view,'Pico','1 chats'))
  }finally{await view.unmount()}
})
test('空闲的行只写空闲多久、进度和子代理，其余在悬停里',async()=>{
  const now=Date.now(),sub={id:'s',title:'核对',model:'',type:'',startedAt:now-60000,depth:1,status:'working' as const}
  const row={...fixture.rows[2],status:'idle' as const,since:now-4*60000,progress:'在等图标',subagents:[sub]}
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:now,rows:[row]})}}),locale:'zh-CN'})
  try{
    assert.ok(view.find({text:'空闲 4分'}));assert.ok(view.find({text:'↳ 在等图标'}));assert.ok(view.find({text:'● 核对 · 在干 · 1分'}))
    assert.equal(view.find({text:'123.5k tokens'}),null)
    assert.ok(panel.rowTooltip(row).includes('gpt-6.2-sol · high · 123.5k tokens'))
  }finally{await view.unmount()}
})
test('English lane headings',async()=>{
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:Date.now(),rows:[],sessions:[{id:'home',title:'Pico · Home'}]})}}),locale:'en-US'})
  try{assert.ok(groupBox(view,'Pico · Home','Working'))}finally{await view.unmount()}
})
test('点开打不开的行：轻提示，不带 Error 前缀、不是红色，下次操作或几秒后消失',async()=>{
  const row=fixture.rows[2]
  const host=mockHost({requests:{'board.get':()=>({updatedAt:Date.now(),rows:[row,fixture.rows[3]]}),'board.open':()=>({ok:false,error:'该工作区已不可用，来源聊天见悬停提示'})}})
  const view=await mount(panel,{host,locale:'zh-CN'})
  try{
    assert.equal(view.find({text:'该工作区已不可用，来源聊天见悬停提示'}),null,'没点不出现')
    await view.press({text:'Integration check'})
    assert.ok(view.find({text:'该工作区已不可用，来源聊天见悬停提示'}))
    assert.ok(!view.summary().some(line=>line.includes('该工作区已不可用')),'不按危险或警告文字显示')
    await view.select({label:'来源聊天'},'*')
    assert.equal(view.find({text:'该工作区已不可用，来源聊天见悬停提示'}),null,'下次操作就消失')
    panel.notice.ms=30
    await view.press({text:'Integration check'});assert.ok(view.find({text:'该工作区已不可用，来源聊天见悬停提示'}))
    await new Promise(r=>setTimeout(r,80));await view.settled()
    assert.equal(view.find({text:'该工作区已不可用，来源聊天见悬停提示'}),null,'几秒后自己消失')
    assert.deepEqual(view.errors,[])
  }finally{panel.notice.ms=5000;await view.unmount()}
})
test('War Room 照旧单独一个框：全部成员在框里，派它们的主会话就是领头，不再单列小标题',async()=>{
  const now=Date.now(),war={id:'20261212-1728-demo-b1',name:'演示第一批'},{progress:_p,...base}=fixture.rows[2]
  const member=(id:string,title:string,startedAt:number)=>({...base,id,title,startedAt,host:'env',owner:'lead',chat:'Bot · 主轴',war})
  const rows=[member('a','A 审查',now-5000),member('t','T 测试线',now-9000),member('d','D 复审',now-1000)]
  const sessions=[{id:'lead',title:'Bot · 主轴',host:'env'}],host={mode:'all' as const,names:{env:'Studio'},local:'Laptop'}
  const [{lanes:[m]}]=panel.machines(visibleRows(rows,now,false),sessions,true,host)
  assert.deepEqual(m.groups.map(g=>[g.title,g.rows.map(r=>r.id),g.lead]),[['War Room · 演示第一批',['t','a','d'],{title:'Bot · 主轴',running:true}]],'领头主会话不再单列一组')
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:now,rows,sessions,host})}}),locale:'zh-CN'})
  try{
    assert.ok(groupBox(view,'War Room','3 在干'))
    for(const t of ['A 审查','T 测试线','D 复审'])assert.equal(view.findAll({text:t}).length,1)
    assert.ok(view.find({text:'领头：Bot · 主轴 · 在干'}))
    await view.press(groupBox(view,'War Room','3 在干')!);assert.equal(view.find({text:'A 审查'}),null,'收起后隐藏成员')
    assert.equal(view.findAll({text:war.name}).length,1,'收起后房间名仍在')
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})
test('长房间名独立换行，不挤占英文计数，收起和重新展开时只显示一次',async()=>{
  const war={id:'long',name:'Final chapter · Animation, compositing and sound design review'}
  const rows=[{...fixture.rows[2],war},{...fixture.rows[0],war}]
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:Date.now(),rows})}}),locale:'en-US'})
  try{
    for(const visible of [true,false,true]){
      const header=groupBox(view,'War Room','1 Working','1 Stuck')
      assert.ok(header)
      assert.equal(view.findAll({text:war.name}).length,1)
      assert.equal(!!view.find({text:rows[0].title}),visible)
      await view.press(header!)
    }
  }finally{await view.unmount()}
})
test('进行中顺序稳定：组和组内按开始时间，刷新、tokens、进度、等协调、主会话在干与否都不改顺序；卡住和等你回复置顶',()=>{
  const now=Date.now(),{progress:_p,...base}=fixture.rows[2]
  const row=(id:string,owner:string|undefined,startedAt:number,extra:object={})=>({...base,id,title:id,owner,chat:owner??'',startedAt,at:startedAt,progressAt:startedAt,...extra})
  const first=[row('x1','x',now-50000),row('y1','y',now-40000),row('x2','x',now-30000),row('loose1',undefined,now-20000),row('y2','y',now-10000)]
  const order=(rows:typeof first,sessions:{id:string;title:string}[])=>{const [{lanes:[m]}]=panel.machines(visibleRows(rows,now,false),sessions,true);return [...m.groups.filter(g=>g.rows.length).map(g=>`${g.key}:${g.rows.map(r=>r.id).join(',')}`),m.loose.map(r=>r.id).join(',')]}
  const before=order(first,[{id:'x',title:'X'}])
  assert.deepEqual(before,['|x:x1,x2','|y:y1,y2','loose1'])
  // y2 刚有进度和 tokens、x1 本轮结束在等协调、主会话 x 停了 y 在干：顺序不变。
  const later=first.map(r=>r.id==='y2'?{...r,at:now,progressAt:now,tokens:999999,progress:'新进度'}:r.id==='x1'?{...r,status:'waiting-coordinator' as const,at:now}:r)
  assert.deepEqual(order(later,[{id:'y',title:'Y'}]),before)
  // 卡住和等你回复照旧置顶，组也跟着上来。
  const urgent=first.map(r=>r.id==='y2'?{...r,status:'stuck' as const}:r)
  assert.deepEqual(order(urgent,[]),['|y:y2,y1','|x:x1,x2','loose1'])
})
test('全部主机：点机器标题收起这台机器下的全部组和派活，标题仍显示在干数，收起状态记住',async()=>{
  const now=Date.now(),{progress:_p,...base}=fixture.rows[2],view_={mode:'all' as const,names:{env:'Build-02'},local:'Studio-01'}
  const war={id:'w1',name:'第一批'}
  const rows=[{...base,id:'r1',title:'远程的活',host:'env',owner:'lead',chat:'Bot · 主轴',startedAt:now-9000},{...base,id:'r2',title:'远程战役',host:'env',owner:'lead',chat:'Bot · 主轴',war,startedAt:now-8000},
    {...base,id:'r3',title:'远程没归属',host:'env',startedAt:now-5000},{...base,id:'l',title:'本机的活',owner:'home',chat:'Pico · Home',startedAt:now-1000}]
  const host=mockHost({requests:{'board.get':()=>({updatedAt:now,rows,sessions:[{id:'home',title:'Pico · Home'},{id:'remote-home',title:'Luna · Home',host:'env'}],host:view_})}})
  const view=await mount(panel,{host,locale:'zh-CN'})
  try{
    const machine=()=>groupBox(view,'Build-02')
    assert.ok(machine()?.text.includes('4 在干'))
    await view.press(machine()!)
    for(const text of ['远程的活','远程战役','远程没归属','Luna · Home'])assert.equal(view.find({text}),null,text)
    assert.ok(machine()?.text.includes('4 在干'),'收起后仍显示在干数')
    assert.ok(view.find({text:'本机的活'}),'别的机器不受影响')
    assert.deepEqual(view.persisted.plugin['board.collapsed'],['machine:env'],'收起状态存进 board.collapsed')
    await view.press(machine()!)
    for(const text of ['远程的活','远程没归属','Luna · Home'])assert.ok(view.find({text}),text)
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})

test('慢读才显示占位，有缓存改为单个转圈，出错即停',async()=>{
  const host=mockHost({requests:{'board.get':()=>({rows:[],updatedAt:null})}})
  const view=await mount(panel,{host,locale:'zh-CN'})
  try{
    assert.equal(view.find({type:'Skeleton'}),null)
    await new Promise(resolve=>setTimeout(resolve,410));await view.settled()
    assert.equal(view.find({type:'Skeleton'})?.props.lines,2)
    assert.equal(view.find({type:'Spinner'}),null)
    await view.post('board.changed',{...fixture,fromCache:true,enriching:true})
    assert.equal(view.find({type:'Skeleton'}),null)
    assert.equal(view.findAll({type:'Spinner'}).length,1)
    assert.ok(view.find({text:'Refactor parser'}))
    await view.post('board.changed',{...fixture,fromCache:true,error:'offline'})
    assert.equal(view.find({type:'Spinner'}),null)
    assert.ok(view.find({text:'读取失败'}))
    await view.post('board.changed',fixture)
    assert.ok(view.find({text:'自动刷新'}))
  }finally{await view.unmount()}
})
test('右上角刷新按钮：点一下请 worker 完整重读，读时禁用并显示更新中，连点只发一次，失败后点即重试',async()=>{
  let calls=0,finish:()=>void=()=>{}
  const host=mockHost({requests:{'board.get':()=>({...fixture,error:'offline'}),'board.refresh':()=>{calls++;return new Promise<{ok:boolean}>(r=>{finish=()=>r({ok:true})})}}})
  const view=await mount(panel,{host,locale:'zh-CN'})
  try{
    const button=()=>view.find({type:'IconButton'})
    assert.equal(button()?.props.icon,'refresh');assert.equal(button()?.props.label,'立即刷新');assert.equal(button()?.props.tooltip,'立即重新读取全部数据')
    assert.ok(view.find({text:'读取失败'}))
    // press 会等面板的请求结束，读取中的状态要在它返回前看。
    const pressed=view.press(button()!)
    await new Promise(r=>setTimeout(r,30))
    assert.equal(calls,1);assert.equal(button()?.props.disabled,true);assert.ok(view.find({text:'更新中'}))
    assert.equal(view.findAll({type:'Spinner'}).length,1)
    const again=Promise.race([view.press(button()!).catch(()=>{}),new Promise(r=>setTimeout(r,30))])
    await again;assert.equal(calls,1)
    finish();await pressed;await view.settled()
    assert.equal(button()?.props.disabled,false)
    await view.post('board.changed',{...fixture,updatedAt:Date.now()+1})
    assert.ok(view.find({text:'自动刷新'}))
    assert.deepEqual(view.errors,[])
  }finally{finish();await view.unmount()}
})
test('刷新按钮英文提示，刷新请求失败时轻提示原因',async()=>{
  const host=mockHost({requests:{'board.get':()=>fixture,'board.refresh':()=>{throw new Error('worker busy')}}})
  const view=await mount(panel,{host,locale:'en-US'})
  try{
    const button=view.find({type:'IconButton'})
    assert.equal(button?.props.label,'Refresh now');assert.equal(button?.props.tooltip,'Re-read all data now')
    await view.press(button!)
    assert.ok(view.find({text:'worker busy'}));assert.equal(view.find({type:'IconButton'})?.props.disabled,false)
  }finally{await view.unmount()}
})

test('主会话空闲不挂标签，机器和分组只计仍在跑的子代理，中英文一致',async()=>{
  const now=Date.now(),sub={id:'sub',title:'Review',model:'',type:'',startedAt:now-60000,depth:1,status:'working' as const}
  const row={...fixture.rows[2],owner:'home',host:'h',status:'idle' as const,since:now-20*3600000,subagents:[sub,{...sub,id:'other',title:'Lint',status:'idle' as const}]}
  const data={updatedAt:now,rows:[row],sessions:[{id:'home',host:'h',title:'Pico',status:'idle' as const}],host:{mode:'all' as const,names:{h:'Studio'}}}
  for(const [locale,idle,count] of [['zh-CN','空闲','1 在干'],['en-US','Idle','1 Working']]){
    const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>data}}),locale})
    try{
      assert.ok(groupBox(view,'Studio',count))
      assert.ok(groupBox(view,'Pico',count))
      assert.ok(panel.stateText(row,now).startsWith(idle+' 20'))
      assert.ok(panel.subagentText(row.subagents[1],now).includes(idle))
      assert.deepEqual(view.errors,[])
    }finally{await view.unmount()}
  }
})

test('已完成展开默认今天，本周逐日列出，历史和当前行不重复，主机切换隐藏其他主机历史',async()=>{
  const now=Date.now(),today=dayStart(now),previous=dayStart(now,-1)
  const a={...fixture.rows[4],id:'a',title:'今天的交付',completedAt:today,at:today}
  const b={...a,id:'b',title:'昨天的交付',completedAt:previous,at:previous}
  const remote={...a,title:'远程交付',host:'studio'}
  const host=mockHost({storage:{[HISTORY_KEY]:JSON.parse(JSON.stringify([a,b,remote]))},requests:{'board.get':()=>({updatedAt:now,rows:[a]})}})
  const view=await mount(panel,{host,locale:'zh-CN'})
  try{
    assert.equal(view.find({label:'完成时间'}),null)
    await view.toggle({type:'Collapsible'})
    assert.equal(view.findAll({text:a.title}).length,1)
    assert.equal(view.find({text:b.title}),null)
    assert.equal(view.find({text:remote.title}),null)
    await view.select({label:'完成时间'},'week')
    assert.ok(view.find({text:dateLabel(today)}))
    if(new Date(now).getDay()!==1)assert.ok(view.find({text:dateLabel(previous)}))
    await view.select({label:'完成时间'},String(previous))
    assert.ok(view.find({text:b.title}))
    await view.select({label:'完成时间'},'today')
    await view.post('board.changed',{updatedAt:now+1,rows:[],scope:'studio',host:{mode:'follow',name:'Studio'}})
    assert.ok(view.find({text:remote.title}))
    assert.equal(view.find({text:a.title}),null)
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})

test('全部主机但没有配对服务器：不多出一行机器标题',async()=>{
  const now=Date.now(),row={...fixture.rows[2],owner:'home',chat:'Pico · Home'}
  for(const [names,shown] of [[{},false],[{h:'Studio'},true]] as [Record<string,string>,boolean][]){
    const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({updatedAt:now,rows:[row],host:{mode:'all' as const,local:'Laptop',names}})}})})
    try{assert.equal(JSON.stringify(view.tree()).includes('Laptop'),shown)}finally{await view.unmount()}
  }
})

test('连不上的机器：一条提示写明哪台、多久前的数据；它的行写上次看到，不算在干',async()=>{
  const now=Date.now(),names={env:'Studio'},old={...fixture.rows[2],id:'old',title:'远程任务',host:'env',status:'last-seen' as const,seen:'working' as const,subagents:[{id:'s',title:'审查',type:'',model:'',status:'last-seen' as const,startedAt:now-60000,depth:1}]}
  const data={updatedAt:now,host:{mode:'all' as const,local:'Laptop',names},rows:[old],warnings:[],behind:[{host:'env',name:'Studio',at:now-12*60000,offline:true}]}
  const view=await mount(panel,{host:mockHost({requests:{'board.get':()=>data}}),locale:'zh-CN'})
  assert.equal(view.findAll({type:'Callout'}).length,1)
  assert.ok(view.find({text:'Studio 目前连不上，上次读到数据是 12分前，恢复后自动更新'}))
  assert.ok(groupBox(view,'Studio','12分前的数据'));assert.equal(groupBox(view,'Studio','在干'),null)
  assert.ok(panel.metadata(old).startsWith('上次看到：在干 · Codex · gpt-6.2-sol · high'));assert.ok(view.find({text:'○ 审查 · 状态未知'}))
  await view.post('board.changed',{...data,updatedAt:now+1,behind:[{host:'env',name:'Studio',at:now-12*60000,offline:false}]})
  assert.equal(view.findAll({type:'Callout'}).length,0,'只是还没读完，不当警告')
  assert.ok(view.find({text:'Studio 正在读取，上次读到数据是 12分前'}))
  await view.post('board.changed',{...data,updatedAt:now+1,behind:[{host:'env',name:'Studio',at:now-12*60000,offline:false,slow:true}]})
  assert.ok(view.find({text:'Studio 响应很慢，数据是 12分前的'}));assert.equal(view.findAll({type:'Callout'}).length,0)
  await view.post('board.changed',{...data,updatedAt:now+1,behind:[{host:'env',name:'Studio',offline:false,slow:true}]})
  assert.ok(view.find({text:'Studio 响应很慢，还没有完整读到过它的数据'}))
  await view.post('board.changed',{...data,updatedAt:now+1,rows:[],behind:[{host:'env',name:'Studio',at:now-4*86400000,offline:true}]})
  assert.ok(view.find({text:'Studio 目前连不上，上次读到数据是 4天前，恢复后自动更新'}));assert.equal(view.findAll({type:'Callout'}).length,0,'离线很久只留一行灰字')
  await view.post('board.changed',{...data,updatedAt:now+2,rows:[],behind:[{host:'env',name:'Studio',offline:true}]})
  assert.ok(view.find({text:'Studio 目前连不上，还没有读到过它的数据，恢复后自动更新'}))
  assert.deepEqual(view.errors,[]);await view.unmount()
})
test('已完成的数量上限：只在展开后写一行灰字，不占顶部警告',async()=>{
  const limit='Bot 一天内完成超过 100 条，更早的可能没列全',view=await mount(panel,{host:mockHost({requests:{'board.get':()=>({...fixture,limits:[limit]})}}),locale:'zh-CN'})
  const open=()=>!!view.find({label:'完成时间'})
  if(open())await view.toggle({type:'Collapsible'})
  assert.equal(view.find({text:limit}),null);assert.equal(view.findAll({type:'Callout'}).length,0)
  await view.toggle({type:'Collapsible'});assert.ok(view.find({text:limit}))
  assert.deepEqual(view.errors,[]);await view.unmount()
})
