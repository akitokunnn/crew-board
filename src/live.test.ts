import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { cli } from './cli'
import { createSource, type LoadOptions, type Source } from './data'
import { fixture } from './fixtures'
import { lastSeenSession, visibleRows } from './protocol'
import { createWorker } from './worker'

const T0=1_800_000_000_000
const orca=()=>{const values=new Map<string,any>();return {storage:{get:async(k:string)=>values.get(k)??null,set:async(k:string,v:any)=>{values.set(k,v)}},host:{call:async(m:string)=>m==='agents.list'?{agents:[]}:{workspaces:[{id:'ws',name:'main',branch:'main',path:'C:/test'}]}}} as unknown as OrcaWorkerApi}
const tick=async(n=60)=>{for(let i=0;i<n;i++)await new Promise<void>(r=>setImmediate(r))}
const chat=(id:string,state='working',more={})=>({orcaSessionId:id,paneKey:`p-${id}`,kind:'chat',state,updatedAt:T0,title:id,...more})
const work=(id:string,more={})=>({id,dispatchId:id,title:`活 ${id}`,agent:'claude',state:'working',startedAt:T0-1000,...more})
const active=(id:string,session:string,more={})=>({dispatchId:id,resource:{endpointIncarnation:`structured:${session}`,worktreeId:'ws'},projection:{provider:{id:'claude',model:'claude-opus'},stage:{activity:'working'}},...more})

/** 一台假的 Orca：works、items、agents、workers 可随时改；show、brief、fail 控制单条命令的回应。 */
function fake(now=()=>T0){
  const o={bots:['b'],works:{b:[]} as Record<string,any[]>,items:{b:[]} as Record<string,any[]>,agents:[] as any[],workers:[] as any[],calls:[] as string[][],
    show:async(_id:string):Promise<any>=>({}),brief:async(_id:string):Promise<any>=>({}),inbox:[] as any[],fail:(_args:string[])=>false}
  const read=(async(...args:string[])=>{
    o.calls.push(args)
    if(o.fail(args))throw new Error('timeout')
    const flag=(name:string)=>args[args.indexOf(name)+1]
    if(args[0]==='agent'&&args[1]==='list')return {agents:o.agents}
    if(args[0]==='bot'&&args[1]==='list')return {bots:o.bots.map(id=>({id,name:`Bot ${id}`}))}
    if(args[1]==='work')return {items:o.works[flag('--bot')]??[]}
    if(args[1]==='item'){
      const all=o.items[flag('--bot')]??[],asked=all.filter(x=>x.status==='needs_you')
      return args.includes('--status')?{items:asked}:{items:all.slice(0,100),counts:{needs_you:asked.length}}
    }
    if(args[1]==='chats')return {chats:[]}
    if(args[1]==='worker-list'){
      const from=args.includes('--cursor')?Number(flag('--cursor')):0,more=from+100<o.workers.length
      return {workers:o.workers.slice(from,from+100),page:{hasMore:more,nextCursor:more?String(from+100):null}}
    }
    if(args[1]==='worker-show')return o.show(flag('--dispatch'))
    if(args[1]==='brief')return o.brief(flag('--dispatch'))
    if(args[1]==='inbox')return {messages:o.inbox}
    throw new Error(args.join(' '))
  }) as typeof cli
  const api=orca(),source=createSource(read,now,{load:async(_n,_w,rows)=>rows})
  return {...o,o,source,load:(options?:LoadOptions)=>source.load(api,undefined,options),count:(name:string)=>o.calls.filter(a=>a[1]===name).length}
}

test('详情一直读不回来，新派的活也马上列出，标题、状态、模型和工作区都在',async()=>{
  const {o,load}=fake()
  o.works.b=[work('d1'),work('d2')];o.agents=[chat('s1'),chat('s2','done')];o.workers=[active('d1','s1'),active('d2','s2')]
  o.show=()=>new Promise(()=>{});o.brief=()=>new Promise(()=>{})
  const {rows,sessions}=await load()
  assert.deepEqual(rows.map(r=>[r.id,r.title,r.status,r.model,r.workspace,r.sessionId]),[['d1','活 d1','working','claude-opus','main','s1'],['d2','活 d2','idle','claude-opus','main','s2']])
  assert.deepEqual(sessions,[],'worker 的会话不算主会话')
})
test('补详情的途中，结束的活马上移走，别的活状态照常更新，同一条不读两次',async()=>{
  const {o,load,count}=fake()
  o.works.b=[work('d1'),work('d2')];o.agents=[chat('s1'),chat('s2')];o.workers=[active('d1','s1'),active('d2','s2')]
  const release:(()=>void)[]=[];o.show=()=>new Promise(r=>release.push(()=>r({worker:{startOptions:{launch:{effective:{effort:'high'}}}}})))
  await load();await tick();assert.equal(count('worker-show'),1)
  o.works.b=[work('d1',{state:'completed'}),work('d2')];o.agents=[chat('s2','done')];o.workers=[active('d2','s2')]
  const {rows}=await load()
  assert.deepEqual(rows.map(r=>[r.id,r.status]),[['d2','idle'],['d1','done']])
  assert.equal(count('worker-show'),1,'上一轮那条还在读，不重复')
  while(release.length){release.splice(0).forEach(f=>f());await tick()}
  const shown=o.calls.filter(a=>a[1]==='worker-show').map(a=>a[3])
  assert.equal(shown.filter(id=>id==='d2').length,1)
})
test('详情补完通知一次，不重跑列表就能拿到思考档和 War Room；读不到详情时不反复通知',async()=>{
  const {o,load}=fake();let filled=0
  o.works.b=[work('d1')];o.agents=[chat('s1')];o.workers=[active('d1','s1')]
  o.show=async()=>({worker:{startOptions:{launch:{effective:{model:'claude-opus',effort:'high'}}}}})
  o.brief=async()=>({preamble:'=== TASK ===\nWar: 20260101-0900-demo 演示'})
  const first=await load({filled:()=>{filled++}});assert.equal(first.rows[0].effort,'')
  await tick();assert.equal(filled,1)
  o.calls.length=0
  const next=await load({core:false})
  assert.deepEqual([next.rows[0].effort,next.rows[0].war?.name],['high','演示']);assert.equal(o.calls.length,0)
  o.works.b=[work('d1'),work('d3')];o.workers.push(active('d3','s3'));o.fail=args=>args[1]==='worker-show'||args[1]==='brief'
  await load({filled:()=>{filled++}});await tick();assert.equal(filled,1)
})
test('终端里的 worker 还没读到详情时，不把它的会话当成新的主会话',async()=>{
  const {o,load}=fake()
  o.works.b=[];o.agents=[chat('mine')];await load();await tick()
  o.works.b=[work('d1')];o.agents=[chat('mine'),chat('tui')];o.workers=[active('d1','',{resource:{endpointIncarnation:'pty:1'}})]
  o.show=async()=>({dispatch:{assigneePaneKey:'p-tui'}})
  assert.deepEqual((await load()).sessions?.map(s=>s.id),['mine'])
  await tick()
  const {rows,sessions}=await load({core:false})
  assert.deepEqual([rows[0].sessionId,sessions?.map(s=>s.id)],['tui',['mine']])
})
test('详情补到后面板自动更新，不再跑一轮列表',async()=>{
  const loads:boolean[]=[];let effort='',fill:()=>void=()=>{}
  const main=createWorker({load:async(_o,_c,opt)=>{loads.push(!!opt?.core);if(opt?.core)fill=()=>opt.filled!();return {rows:[{...fixture.rows[2],effort}],warnings:[],observedAt:Date.now()}},open:async()=>'terminal',openPanel:async()=>{}},{files:[],localMs:60000})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  const until=async(ok:()=>Promise<boolean>)=>{for(let i=0;i<200;i++){if(await ok())return;await new Promise(r=>setTimeout(r,10))}assert.fail('超时')}
  try{
    await until(async()=>(await w.request('board.get')).updatedAt!==null)
    effort='xhigh';fill()
    await until(async()=>(await w.request('board.get')).rows[0].effort==='xhigh')
    assert.deepEqual(loads,[true,false])
  }finally{await w.deactivate()}
})
test('只重读本机会话时，不拿旧的活动时间判卡住；已判卡住的保持',async()=>{
  if(process.platform!=='win32'&&process.platform!=='darwin')return
  const {mkdir,mkdtemp,rm,writeFile}=await import('node:fs/promises'),{join}=await import('node:path'),{tmpdir}=await import('node:os')
  const home=await mkdtemp(join(tmpdir(),'crew-stale-')),dir=join(home,'.codex','sessions');await mkdir(dir,{recursive:true})
  // 读 Orca 时刚安静了 14 分钟，两分钟后才来子代理事件。
  const now=Date.now(),row={...fixture.rows[2],report:undefined,progressAt:now-16*60000,activityAt:now-16*60000,at:now-16*60000}
  const main=createWorker({load:async()=>({rows:[{...row,id:'busy'},{...row,id:'quiet',progressAt:now-40*60000,activityAt:now-40*60000}],warnings:[],observedAt:now-2*60000}),open:async()=>'terminal',openPanel:async()=>{},
    localRows:async(_o,rows)=>[...rows,{...fixture.rows[2],id:'new'}]},{home,files:[],localMs:60000})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  const status=async()=>Object.fromEntries((await w.request('board.get')).rows.map(r=>[r.id,r.status]))
  try{
    for(let i=0;i<100&&!(await status()).busy;i++)await new Promise(r=>setTimeout(r,10))
    assert.deepEqual(await status(),{busy:'working',quiet:'stuck'})
    await writeFile(join(dir,'rollout-example.jsonl'),'{}\n')
    for(let i=0;i<100&&!(await status()).new;i++)await new Promise(r=>setTimeout(r,20))
    assert.deepEqual(await status(),{busy:'working',quiet:'stuck',new:'working'})
  }finally{await w.deactivate();await rm(home,{recursive:true,force:true})}
})
test('读列表的途中会话停下或开始干，读完后按最新的算；没显示的空闲主会话开始干马上列出',async()=>{
  const now=Date.now(),event=(id:string,state:'working'|'done',at:number)=>({workspaceId:null,paneKey:`p-${id}`,state,receivedAt:at})
  const row=(id:string,status:'working'|'idle'|'waiting-coordinator')=>({...fixture.rows[2],report:undefined,id,sessionId:id,paneKey:`p-${id}`,status,startedAt:now-60000,progressAt:now-60000,activityAt:undefined})
  const session=(id:string,status?:'idle')=>({id,title:id,paneKey:`p-${id}`,...status&&{status}})
  let release:()=>void=()=>{},gate:Promise<void>=Promise.resolve(),rows=[row('old','working')],sessions=[session('main'),session('quiet','idle')],loads=0
  const main=createWorker({load:async()=>{loads++;const observedAt=Date.now(),result={rows,sessions};await gate;return {...result,warnings:[],observedAt}},open:async()=>'terminal',openPanel:async()=>{}},{files:[],localMs:60000,recheckMs:60000})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  const board=async()=>{const s=await w.request('board.get');return {rows:Object.fromEntries(s.rows.map(r=>[r.id,r.status])),sessions:s.sessions?.map(s=>[s.id,s.status??'working'])}}
  try{
    for(let i=0;i<100&&!(await board()).rows.old;i++)await new Promise(r=>setTimeout(r,10))
    assert.deepEqual((await board()).sessions,[['main','working']])
    const before=loads;await w.emit('agent.status.changed',event('quiet','working',Date.now()))
    assert.deepEqual((await board()).sessions,[['main','working'],['quiet','working']]);assert.equal(loads,before,'不用重读')
    // 下一轮读列表时三条新派活和 late 会话都在干，读完前它们都停了。
    gate=new Promise(r=>{release=r});rows=[row('old','working'),row('new','working'),row('asking','waiting-coordinator')];sessions=[session('main'),session('quiet','idle'),session('late')]
    const refreshed=w.request('board.refresh');await new Promise(r=>setTimeout(r,20))
    for(const id of ['new','asking','late'])await w.emit('agent.status.changed',event(id,'done',Date.now()+5))
    release();await refreshed
    assert.deepEqual(await board(),{rows:{old:'working',new:'idle',asking:'waiting-coordinator'},sessions:[['main','working']]})
  }finally{release();await w.deactivate()}
})
test('在用的 worker 超过一页时接着翻，最早派的也认得出在等协调 AI；第一帧只读一页',async()=>{
  const {o,source,count}=fake(),ids=Array.from({length:120},(_,i)=>`d${i}`)
  o.works.b=ids.map((id,i)=>work(id,{idle:i===119}));o.agents=ids.map((_,i)=>chat(`s${i}`,i===119?'done':'working'))
  o.workers=ids.map((id,i)=>active(id,`s${i}`,i===119?{projection:{attention:{categories:['input']}}}:{}))
  o.show=()=>new Promise(()=>{});let pages=0
  const {rows,sessions}=await source.load(orca(),async()=>{pages=count('worker-list')})
  assert.deepEqual([pages,count('worker-list')],[1,2])
  assert.equal(rows.find(r=>r.id==='d119')?.status,'waiting-coordinator');assert.deepEqual(sessions,[])
})
const link=(ref:string,more={})=>({kind:'dispatch',ref,latest:null,title:`事项里的 ${ref}`,agent:'claude',host:null,state:'working',startedAt:T0-2000,settledAt:null,...more})
test('bot 列表漏掉、事项里有的派活也列出来；已不在用的、别的机器的、状态不明的不列',async()=>{
  const {o,load}=fake()
  o.works.b=[work('d1')]
  o.items.b=[{number:1,title:'事项',status:'in_progress',chat:{id:'c',kind:'chat',title:'主题'},links:[link('d1'),link('lost'),link('gone'),link('away',{host:'other'}),link('odd',{state:'missing'}),link('first',{latest:'d1'}),
    link('ended',{state:'completed',settledAt:T0-60000,report:{subject:'交付'}}),link('old',{state:'completed',settledAt:T0-25*3600000})]}]
  o.agents=[chat('c'),chat('s1'),chat('s2')];o.workers=[active('d1','s1'),active('lost','s2')]
  const {rows,sessions}=await load()
  assert.deepEqual(rows.map(r=>[r.id,r.title,r.status,r.owner]),[['d1','活 d1','working','c'],['lost','事项里的 lost','working','c'],['ended','事项里的 ended','done','c']])
  assert.deepEqual([rows[1].sessionId,rows[2].completedAt,rows[2].report?.subject],['s2',T0-60000,'交付'])
  assert.deepEqual(sessions?.map(s=>s.id),['c'])
})
test('续派顶掉旧派活时，旧的按真实结束时间进已完成；一次没读到会再读，没结束的不算',async()=>{
  const {o,load}=fake()
  o.works.b=[work('d1'),work('x1')];o.agents=[chat('s1'),chat('s2')];o.workers=[active('d1','s1'),active('x1','s2')]
  await load();await tick()
  o.works.b=[work('d2',{startedAt:T0})];o.workers=[active('d2','s1')];o.agents=[chat('s1')]
  o.show=async id=>({dispatch:id==='d1'?{status:'failed',completedAt:'2026-01-01 00:00:00'}:{status:'dispatched',completedAt:null}})
  o.fail=args=>args.includes('d1')
  const ids=async()=>(await load()).rows.map(r=>[r.id,r.status,r.outcome])
  assert.deepEqual(await ids(),[['d2','working',undefined]]);await tick()
  o.fail=()=>false;await ids();await tick()
  const done=new Date(T0-30000).toISOString();o.show=async id=>({dispatch:id==='x1'?{status:'dispatched',completedAt:null}:{status:'failed',completedAt:done}})
  assert.deepEqual(await ids(),[['d2','working',undefined]],'24 小时前结束的不列')
  o.works.b=[work('d3',{startedAt:T0})];await ids();await tick()
  assert.deepEqual(await ids(),[['d3','working',undefined],['d2','done','failed']])
  assert.equal((await load()).rows[1].completedAt,T0-30000)
  for(let i=0;i<6;i++){await load();await tick()}
  assert.equal(o.calls.filter(a=>a[1]==='worker-show'&&a.includes('x1')).length,6,'在跑时读过一次，不见后只问五轮')
})
test('不是 bot 派的 worker 按在跑的会话列出并计数：没有 bot 时马上列，有 bot 时下一轮列，有 bot 没读到时不列',async()=>{
  const {o,load}=fake();o.bots=[]
  o.agents=[chat('mine'),chat('s1'),chat('s2','done')];o.workers=[active('d1','s1'),active('d2','s2')]
  const working=async()=>(await load()).sessions?.filter(s=>!s.status).map(s=>s.id)
  assert.deepEqual(await working(),['mine','s1'])
  const other=fake();Object.assign(other.o,{agents:o.agents,workers:o.workers})
  const listed=async()=>(await other.load()).sessions?.filter(s=>!s.status).map(s=>s.id)
  assert.deepEqual([await listed(),await listed()],[['mine'],['mine','s1']])
  other.o.fail=args=>args[1]==='work';assert.deepEqual(await listed(),['mine'])
})
test('停着、事项已取消或已完成的派活不在进行中，再动起来自己回来',async()=>{
  const {o,load}=fake(),item=(number:number,status:string,ref:string)=>({number,title:'事项',status,chat:{id:'c',kind:'chat',title:'主题'},links:[link(ref)]})
  o.works.b=[work('cancelled',{idle:true}),work('finished',{idle:true}),work('waiting',{idle:true}),work('busy')]
  o.items.b=[item(1,'canceled','cancelled'),item(2,'done','finished'),item(3,'in_progress','waiting'),item(4,'canceled','busy')]
  const ids=async()=>(await load()).rows.map(r=>[r.id,r.status])
  assert.deepEqual(await ids(),[['waiting','idle'],['busy','working']])
  o.works.b[0]=work('cancelled')
  assert.deepEqual(await ids(),[['cancelled','working'],['waiting','idle'],['busy','working']])
})
test('本机某个 bot 的列表一次没读到，沿用上次的：派活、归属和主会话都不散；一开始就没读到过的照旧不计入',async()=>{
  const {o,load}=fake();o.bots=['b','c'];o.works.c=[work('e1')]
  o.works.b=[work('d1')];o.items.b=[{number:1,title:'事项',status:'in_progress',chat:{id:'topic',kind:'chat',title:'主题'},links:[link('d1')]}]
  o.agents=[chat('topic','done'),chat('s1')];o.workers=[active('d1','s1')]
  const view=async()=>{const r=await load();return {rows:r.rows.map(r=>[r.id,r.status,r.owner]),sessions:r.sessions?.map(s=>[s.id,s.title]),warnings:r.warnings}}
  o.fail=args=>args.includes('c')&&args[1]==='work'
  const before=await view();assert.deepEqual([before.rows,before.warnings],[[['d1','working','topic']],['Bot c 不可达，暂不计入该 bot']])
  for(const part of [['item'],['work'],['work','item']]){
    o.fail=args=>args.includes('b')&&part.includes(args[1])
    const now=await view()
    assert.deepEqual([now.rows,now.sessions,now.warnings],[[['d1','working','topic'],['e1','working',undefined]],[['topic','Bot b · 主题']],['Bot b 的列表暂不可读，沿用上次的']])
  }
})
test('事项记在别的聊天下时，派活仍归派它的聊天；来源认不出或同名不止一个时才按事项',async()=>{
  const {o,load}=fake(),item=(number:number,id:string,title:string,links:any[]=[])=>({number,title:'事项',status:'in_progress',chat:{id,kind:'chat',title},links})
  o.works.b=[work('d1',{source:{title:'主题'}}),work('d2',{source:{title:'另一个 worker'}}),work('d3',{source:{title:'同名'}}),work('d4',{source:{title:'同名'}})]
  o.items.b=[item(1,'home','Home',[link('d1'),link('d2'),link('d3')]),item(2,'topic','主题'),item(3,'x','同名'),item(4,'y','同名')]
  assert.deepEqual((await load()).rows.map(r=>[r.id,r.owner,r.chat]),[['d1','topic','Bot b · 主题'],['d2','home','Bot b · Home'],['d3','home','Bot b · Home'],['d4',undefined,'Bot b · 同名']])
})
test('三个 bot 一起读，worker-list 不等它们；有一个读不到时，其余的行和警告顺序不变',async()=>{
  const {o}=fake();o.bots=['b','c','d','e']
  for(const id of o.bots){o.works[id]=[work(`${id}1`)];o.items[id]=[]}
  o.agents=[chat('mine'),chat('s1')];o.workers=[active('b1','s1')]
  const waiting=new Map<string,()=>void>(),started:string[]=[];let hold=true
  const source=createSource((async(...args:string[])=>{
    if(args[1]==='work'&&hold){started.push(args[4]);await new Promise<void>(r=>waiting.set(args[4],r))}
    if(args[1]==='worker-list')started.push('worker-list')
    if(args[1]==='work'&&args[4]==='c'||args[1]==='item'&&args[4]==='d')throw new Error('timeout')
    if(args[1]==='work')return {items:o.works[args[4]]}
    if(args[1]==='item')return {items:[]}
    if(args[1]==='worker-list')return {workers:o.workers}
    if(args.join(' ')==='agent list')return {agents:o.agents}
    if(args.join(' ')==='bot list')return {bots:o.bots.map(id=>({id,name:`Bot ${id}`}))}
    throw new Error(args.join(' '))
  }) as typeof cli,()=>T0,{load:async(_n,_w,rows)=>rows})
  const run=source.load(orca());await tick()
  assert.deepEqual(started.slice().sort(),['b','c','d','worker-list'])
  // 最后一个先读完，结果仍按 bot 顺序。
  for(const id of ['d','c','b']){waiting.get(id)!();await tick(5)}
  await tick();assert.equal(started.at(-1),'e');waiting.get('e')!()
  const {rows,warnings}=await run
  assert.deepEqual(rows.map(r=>r.id),['b1','d1','e1']);assert.deepEqual(warnings,['Bot c 不可达，暂不计入该 bot','Bot d 报告关联暂不可读'])
})
test('补详情后只重拼已读到的：有 bot 主机不可达、标题又没问到时，点一次刷新只读一轮，没问到的下一轮再问',async()=>{
  const {o}=fake();let lists=0,chats=0,busy=true
  o.bots=['a','b'];o.works={a:[],b:[]};o.agents=[chat('unknown')]
  const read=(async(...args:string[])=>{
    if(args.join(' ')==='bot list'){lists++;return {bots:o.bots.map(id=>({id,name:`Bot ${id}`})),unreachable:[{name:'other'}]}}
    if(args[1]==='chats'){chats++;if(args[3]==='b'&&busy)throw Object.assign(new Error('busy'),{code:'runtime_timeout'});return {chats:args[3]==='b'?[{id:'unknown',title:'主题'}]:[]}}
    if(args[0]==='agent')return {agents:o.agents}
    if(args[1]==='worker-list')return {workers:[]}
    return {items:[],worktrees:[]}
  }) as typeof cli
  const main=createWorker({...createSource(read,Date.now,{load:async(_n,_w,rows)=>rows}),localRows:undefined},{files:[],localMs:3600000,recheckMs:60000})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true},'workspace.list':{workspaces:[]}} as never})})
  try{
    await w.request('board.refresh');await tick();lists=chats=0
    await w.request('board.refresh');await tick();assert.deepEqual([lists,chats],[1,2])
    busy=false;await w.request('board.refresh');await tick()
    assert.deepEqual([lists,chats],[2,4]);assert.equal((await w.request('board.get')).sessions?.[0].title,'Bot b · 主题')
  }finally{await w.deactivate()}
})
test('同一条派活在一个 bot 的列表、又在另一个 bot 的事项里，只算一条，以派它的 bot 为准',async()=>{
  const {o,load}=fake();o.bots=['c','b']
  o.works={b:[work('d')],c:[]};o.items={b:[],c:[{number:1,title:'事项',status:'in_progress',chat:{id:'x',kind:'chat',title:'主题'},links:[link('d')]}]}
  o.agents=[chat('s')];o.workers=[active('d','s')]
  const {rows,sessions}=await load()
  assert.deepEqual([rows.map(r=>[r.id,r.bot,r.title]),sessions],[[['d','Bot b','活 d']],[]])
})
test('派活列表没读到、沿用上次的时，已被续派的旧派活不和续派一起算在干，补到结束时间后进已完成',async()=>{
  const {o,load}=fake(),item=(more={})=>[{number:1,title:'事项',status:'in_progress',chat:{id:'x',kind:'chat',title:'主题'},links:[link('d1',more)]}]
  o.works.b=[work('d1')];o.items.b=item();o.agents=[chat('s')];o.workers=[active('d1','s')]
  await load();await tick()
  o.items.b=item({latest:'d2'});o.workers=[active('d2','s')];o.fail=args=>args[1]==='work'
  o.show=async id=>({dispatch:id==='d1'?{status:'completed',completedAt:new Date(T0-5000).toISOString()}:{}})
  assert.deepEqual((await load()).rows.map(r=>[r.id,r.status]),[['d2','working']])
  await tick()
  for(const options of [{core:false},{}])assert.deepEqual((await load(options)).rows.map(r=>[r.id,r.status,r.completedAt]),[['d2','working',undefined],['d1','done',T0-5000]])
})
const pty=(id:string,worktreeId='ws')=>active(id,'',{resource:{endpointIncarnation:'pty:1',worktreeId}})
test('事项里早已失效的派活不影响别的会话：在干的、等你回复的主会话和自己派的 worker 都照常列出',async()=>{
  const {o,load}=fake()
  o.items.b=[{number:1,title:'事项',status:'in_progress',chat:{id:'x',kind:'chat',title:'主题'},links:[link('gone')]}]
  o.agents=[chat('mine'),chat('ask','waiting'),chat('own')];o.workers=[active('other','own')]
  const view=async()=>{const r=await load();return [r.rows.length,r.sessions?.map(s=>[s.id,s.status??'working'])]}
  assert.deepEqual(await view(),[0,[['mine','working'],['ask','waiting-person']]])
  assert.deepEqual(await view(),[0,[['mine','working'],['ask','waiting-person'],['own','working']]])
})
test('终端里的 worker 认不出会话时只数一遍，读详情失败也一样；以前就在的、别的工作区的、等你回复的会话照常列出',async()=>{
  let now=T0-600000;const {o,load}=fake(()=>now)
  o.agents=[chat('mine')];await load();await tick()
  now=T0;o.works.b=[work('d')];o.workers=[pty('d')];o.fail=args=>args[1]==='worker-show'
  o.agents=[chat('mine'),chat('tui'),chat('far','working',{worktreeId:'else'}),chat('ask','waiting')]
  const view=async(options?:LoadOptions)=>{const r=await load(options);return [r.rows.map(r=>[r.id,r.status]),r.sessions?.map(s=>s.id)]}
  assert.deepEqual(await view(),[[['d','working']],['mine','far','ask']])
  await tick();for(const options of [{core:false},{fresh:true}])assert.deepEqual(await view(options),[[['d','working']],['mine','far','ask']])
  // 十分钟后读到详情：原来是 ask 在等。
  now+=11*60000;o.fail=()=>false;o.show=async()=>({dispatch:{assigneePaneKey:'p-ask'}});await load();await tick()
  assert.deepEqual(await view({core:false}),[[['d','waiting-person']],['mine','tui','far']])
})
test('事项已关、又被标成空闲的派活，只要在等你或等协调 AI 就照常列出；真停着的不列，它的会话也不冒出来',async()=>{
  const {o,load}=fake(),item=(number:number,ref:string)=>({number,title:'事项',status:'done',chat:{id:'x',kind:'chat',title:'主题'},links:[link(ref)]})
  o.works.b=['you','coordinator','stopped'].map(id=>work(id,{idle:true}));o.items.b=['you','coordinator','stopped'].map((id,i)=>item(i,id))
  o.agents=[chat('s1','waiting'),chat('s2','done'),chat('s3','done')]
  o.workers=[active('you','s1'),active('coordinator','s2',{projection:{attention:{categories:['input']}}}),active('stopped','s3')]
  for(const options of [{},{core:false}]){
    const {rows,sessions}=await load(options);await tick()
    assert.deepEqual([rows.map(r=>[r.id,r.status]),sessions],[[['you','waiting-person'],['coordinator','waiting-coordinator']],[]])
  }
})
test('读列表的途中，旧派活的会话来了等待事件，读完换成同一会话的续派后仍在等；已结算的不受影响',async()=>{
  const now=Date.now(),row=(id:string,more={})=>({...fixture.rows[2],report:undefined,id,sessionId:'s',paneKey:'p-s',startedAt:now-60000,progressAt:now-60000,activityAt:undefined,...more})
  let rows=[row('d1')],release:()=>void=()=>{},gate:Promise<void>=Promise.resolve()
  const main=createWorker({load:async()=>{const observedAt=Date.now(),read=rows;await gate;return {rows:read,sessions:[],warnings:[],observedAt}},open:async()=>'terminal',openPanel:async()=>{}},{files:[],localMs:60000,recheckMs:60000})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  const board=async()=>(await w.request('board.get')).rows.map(r=>[r.id,r.status])
  try{
    await w.request('board.refresh');assert.deepEqual(await board(),[['d1','working']])
    gate=new Promise(r=>{release=r});rows=[row('d2'),row('d1',{status:'done',completedAt:now})]
    const refreshed=w.request('board.refresh');await new Promise(r=>setTimeout(r,20))
    await w.emit('agent.status.changed',{workspaceId:null,paneKey:'p-s',sessionId:'s',state:'waiting',receivedAt:Date.now()+5})
    assert.deepEqual(await board(),[['d1','waiting-person']])
    release();await refreshed;assert.deepEqual(await board(),[['d2','waiting-person'],['d1','done']])
  }finally{release();await w.deactivate()}
})
test('会话列表里没有这个 worker 时，按 worker-list 写的本轮状态算，已停的不算在干',async()=>{
  const {o,load}=fake();o.works.b=['done','working','waiting'].map(id=>work(id))
  o.workers=['done','working','waiting'].map(id=>active(id,`s-${id}`,{projection:{stage:{activity:id}}}))
  assert.deepEqual((await load()).rows.map(r=>[r.id,r.status]),[['done','idle'],['working','working'],['waiting','waiting-person']])
})
/** 挂上真的 worker；stored 是存盘，关掉时写回，再挂一次就是重启。 */
async function mountStored(s:Source,stored:Record<string,unknown>){
  const main=createWorker({...s,localRows:undefined},{files:[],localMs:3600000,recheckMs:60000}),host=mockHost({results:{'statusBar.update':{ok:true},'workspace.list':{workspaces:[]}} as never,storage:{...stored} as never})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host}),history=()=>((host.data().storage['board.history.v1']??[]) as {id:string}[]).map(r=>r.id)
  return {refresh:async()=>{await w.request('board.refresh');for(let i=0;i<4;i++){await tick();await new Promise(r=>setTimeout(r,5))}},history,close:async()=>{Object.assign(stored,host.data().storage);await w.deactivate()}}
}
test('续派顶掉的旧派活补到结束时间就当场进历史；还没补到就重启，重启后接着补',async()=>{
  const t=Date.now(),{o,source}=fake(()=>t),stored:Record<string,unknown>={}
  const ended=(id:string)=>({dispatch:{status:'completed',completedAt:new Date(id==='d2'?t-1000:t-2000).toISOString()}})
  o.works.b=[work('d1',{startedAt:t-9000})];o.agents=[chat('s')];o.workers=[active('d1','s')]
  const a=await mountStored(source,stored);await a.refresh()
  o.works.b=[work('d2',{startedAt:t-1500})];o.workers=[active('d2','s')];o.show=async id=>id==='d1'?ended(id):{}
  await a.refresh();assert.deepEqual(a.history(),['d1'],'不用再读一轮')
  o.works.b=[work('d3',{startedAt:t-500})];o.workers=[active('d3','s')];o.fail=args=>args.includes('d2')
  await a.refresh();assert.deepEqual(a.history(),['d1']);await a.close()
  const next=fake(()=>t);Object.assign(next.o,{works:o.works,agents:o.agents,workers:o.workers,show:async(id:string)=>id==='d2'?ended(id):{}})
  const b=await mountStored(next.source,stored);await b.refresh();assert.deepEqual(b.history(),['d2','d1']);await b.close()
})
test('旧派活的详情还没读回来就被续派：旧结果先到、后到，它的完成历史都补得上，重启后也在',async()=>{
  for(const late of [false,true]){
    let t=Date.now(),answer=()=>{},asked=0;const {o,source}=fake(()=>t),stored:Record<string,unknown>={},running={dispatch:{status:'dispatched'},terminalResource:{endpointIncarnation:'structured:s'}}
    o.works.b=[work('d1',{startedAt:t-15000})];o.agents=[chat('s')];o.workers=[active('d1','s')]
    o.show=async id=>id==='d2'?{dispatch:{followUpOf:'d1'}}:++asked===1?new Promise(r=>{answer=()=>r(running)}):{dispatch:{status:'completed',completedAt:new Date(t-3000).toISOString()}}
    const a=await mountStored(source,stored);await a.refresh();assert.equal(asked,1)
    if(!late){answer();await tick()}
    t+=10000;o.works.b=[work('d2',{startedAt:t-1000})];o.workers=[active('d2','s')];await a.refresh()
    if(late){answer();await tick()}
    t+=10000;await a.refresh();assert.deepEqual(a.history(),['d1'],late?'旧结果后到':'旧结果先到');await a.close()
    const next=fake(()=>t);Object.assign(next.o,{works:o.works,agents:o.agents,workers:o.workers,show:o.show})
    const b=await mountStored(next.source,stored);await b.refresh();assert.deepEqual(b.history(),['d1']);await b.close()
  }
})
const inTeam={preamble:'=== TASK ===\nWar: 20260101-0900-demo 演示'}
test('续派的详情没读到时先不断定归属，读到后沿续派链认出 War Room；任务书不重读',async()=>{
  let now=T0;const {o,load}=fake(()=>now)
  o.works.b=[work('d')];o.agents=[chat('s')];o.workers=[active('d','s')]
  o.show=async id=>({dispatch:{followUpOf:id==='d'?'first':null}});o.brief=async id=>id==='first'?inTeam:{};o.fail=args=>args[1]==='worker-show'
  await load();await tick();o.fail=()=>false;await load();await tick();assert.equal((await load({core:false})).rows[0].war,undefined)
  now+=11*60000;await load();await tick()
  assert.equal((await load({core:false})).rows[0].war?.name,'演示')
  assert.deepEqual(o.calls.filter(a=>a[1]==='brief').map(a=>a[3]),['d','first'])
})
test('War Room 成员在读详情的途中就结束，补读一次任务书仍归组；一直读不到的只问五轮',async()=>{
  const {o,load}=fake();let release:()=>void=()=>{}
  o.works.b=[work('a'),work('b'),work('c')];o.workers=['a','b','c'].map(id=>active(id,`s${id}`))
  o.show=id=>id==='a'?new Promise(r=>{release=()=>r({})}):Promise.resolve({dispatch:{status:'completed',completedAt:new Date(T0).toISOString()}});o.brief=async()=>inTeam;o.fail=args=>args[1]==='brief'&&args[3]==='c'
  await load();await tick()
  o.works.b=[work('a'),work('b',{state:'completed'}),work('c',{state:'completed'})];o.workers=[active('a','sa')]
  await load();release();await tick()
  for(let i=0;i<8;i++){await load();await tick()}
  assert.deepEqual((await load({core:false})).rows.map(r=>[r.id,r.status,r.war?.name]),[['a','working','演示'],['b','done','演示'],['c','done',undefined]])
  assert.equal(o.calls.filter(a=>a[1]==='brief'&&a[3]==='c').length,5)
})
test('停用或切走后不再发补读命令，读到一半切走也不开始补；切回来重新补',async()=>{
  const {o,load,count}=fake(),release:(()=>void)[]=[];let here=true
  const wanted=()=>here
  o.works.b=['a','b','c'].map(id=>work(id));o.workers=['a','b','c'].map(id=>active(id,`s${id}`))
  o.show=id=>id==='a'?new Promise(r=>release.push(()=>r({dispatch:{followUpOf:'first'}}))):Promise.resolve({})
  await load({wanted});await tick();here=false;release.forEach(f=>f());await tick()
  assert.deepEqual([count('worker-show'),count('brief')],[1,1],'连续派链也不往前追')
  await load({wanted});await tick();assert.equal(count('worker-show'),1)
  here=true;await load({wanted});await tick()
  assert.deepEqual(o.calls.filter(a=>a[1]==='worker-show').map(a=>a[3]),['a','first','b','c'])
})
test('本机同时跑的命令不超过 6 条，补详情让着列表；点击跳转不排队',async()=>{
  let running=0,peak=0,hold=true;const calls:string[]=[],release:(()=>void)[]=[],ids=['a','b','c']
  const read=(async(...args:string[])=>{
    const key=args.slice(0,2).join(' ');calls.push(key);peak=Math.max(peak,++running)
    try{
      if(hold)await new Promise<void>(r=>release.push(r))
      if(key==='bot list')return {bots:ids.map(id=>({id,name:id}))}
      if(key==='agent list')return {agents:[chat('s')]}
      if(key==='bot work')return {items:ids.map(id=>work(`${args[4]}-${id}`))}
      if(key==='orchestration worker-list')return {workers:[]}
      return {items:[],worktrees:[]}
    }finally{running--}
  }) as typeof cli
  const source=createSource(read,()=>T0,{load:async(_n,_w,rows)=>rows}),api=orca(),step=async()=>{release.splice(0).forEach(f=>f());await tick(5)}
  const first=source.load(api);await tick(5)
  while(!calls.some(c=>c==='orchestration worker-show'))await step()
  await first;peak=0;calls.length=0
  const second=source.load(api);await tick(5)
  assert.deepEqual([running,calls.length],[6,4],'补详情的两条还在跑，新列表先发四条')
  const jump=source.open(api,{...fixture.rows[2],terminalHandle:'t',terminalId:undefined});await tick(5)
  assert.equal(calls.at(-1),'terminal switch');assert.equal(running,7)
  hold=false;await step();assert.equal(await jump,'worker');await second
  assert.equal(calls.indexOf('orchestration worker-show')>calls.lastIndexOf('bot item'),true)
})
test('安静太久的会话每轮最多查三个，没查过的先查，第四个下一轮就能判出卡住',async()=>{
  let now=T0;const ids=['a','b','c','d'],checked:string[]=[]
  const {o}=fake(()=>now)
  o.works.b=ids.map((id,i)=>work(id,{startedAt:T0-40*60000-i}));o.workers=ids.map(id=>active(id,id));o.agents=ids.map(id=>chat(id,'working',{updatedAt:T0-20*60000}))
  const read=(async(...args:string[])=>{
    if(args[1]==='read'){checked.push(args[2].split(':')[1]);return {state:'working',entries:[{kind:'tool',state:'completed'}]}}
    if(args[0]==='agent')return {agents:o.agents}
    if(args.join(' ')==='bot list')return {bots:[{id:'b',name:'Bot'}]}
    if(args[1]==='work')return {items:o.works.b}
    if(args[1]==='worker-list')return {workers:o.workers}
    return {items:[]}
  }) as typeof cli
  const source=createSource(read,()=>now,{load:async(_n,_w,rows)=>rows}),api=orca()
  for(let i=0;i<3;i++){await source.load(api);await tick();now+=185000}
  assert.deepEqual([checked.slice(0,3),checked.slice(3,6),checked.length],[['a','b','c'],['d','a','b'],9])
  assert.deepEqual(visibleRows((await source.load(api,undefined,{core:false})).rows,now).map(r=>r.status),ids.map(()=>'stuck'))
})
test('派活已结束、它的会话却在等你回复时，按会话列出来；只是还在收尾的不列',async()=>{
  const {o,load}=fake()
  o.works.b=[work('d1',{state:'completed'}),work('d2',{state:'completed'})]
  o.show=async id=>({dispatch:{status:'completed',completedAt:new Date(T0-1000).toISOString()},terminalResource:{endpointIncarnation:`structured:s-${id}`}})
  o.agents=[chat('s-d1','waiting'),chat('s-d2')];await load();await tick()
  assert.deepEqual((await load()).sessions?.map(s=>[s.id,s.status]),[['s-d1','waiting-person']])
})
test('认不出会话的终端 worker 已停、没列出来或在等你时，不藏同一工作区里别的在干的会话；它在干时仍只数一遍',async()=>{
  const seen=async(activity:string,idle:boolean,status:string)=>{
    const {o,load}=fake()
    o.works.b=[work('d',{idle})];o.items.b=[{number:1,title:'事项',status,chat:{id:'home',kind:'chat',title:'主题'},links:[{kind:'dispatch',ref:'d',latest:null}]}]
    o.agents=[chat('mine','working',{worktreeId:'ws'})];o.workers=[active('d','',{resource:{endpointIncarnation:'pty:1',worktreeId:'ws'},projection:{stage:{activity}}})]
    o.fail=args=>args[1]==='worker-show'
    await load({fresh:true});await tick();const {rows,sessions}=await load({fresh:true})
    return [rows.map(r=>r.status),sessions?.map(s=>s.id)]
  }
  assert.deepEqual(await seen('done',true,'done'),[[],['mine']])
  assert.deepEqual(await seen('done',true,'in_progress'),[['idle'],['mine']])
  assert.deepEqual(await seen('waiting',false,'in_progress'),[['waiting-person'],['mine']])
  assert.deepEqual(await seen('working',false,'in_progress'),[['working'],[]])
})
test('事项停在等你定、问题没答：它的聊天带上记号，答了或关了就没有；不多发命令，离线后不留',async()=>{
  const {o,load}=fake(),item=(number:number,id:string,more={})=>({number,title:`事 ${number}`,status:'needs_you',question:{text:'选哪个？'},chat:{id,title:id,kind:'chat'},links:[],updatedAt:T0,...more})
  o.agents=[chat('忙'),chat('闲','done'),chat('没问','done')];o.works.b=[work('d1',{source:{title:'关了'}})]
  o.items.b=[item(1,'忙'),item(2,'闲'),item(3,'没问',{question:null}),item(4,'关了')]
  const asks=async()=>{const {sessions}=await load();return sessions!.map(s=>[s.id,s.status,!!s.asks])}
  assert.deepEqual(await asks(),[['忙',undefined,true],['闲','idle',true],['没问','idle',false],['关了','idle',true]])
  assert.equal(o.calls.filter(a=>a[1]==='item').length,1)
  assert.ok((await load()).sessions!.map(lastSeenSession).every(s=>!s.asks))
  o.items.b=[item(1,'忙',{status:'in_progress',question:null}),item(2,'闲',{status:'done',question:null}),item(4,'关了',{status:'canceled',question:null})]
  assert.deepEqual(await asks(),[['忙',undefined,false],['闲','idle',false],['没问','idle',false]])
})
test('待答事项被挤到 100 条以外：总数对不上才多查一次待答的，聊天照样带记号；这次没读到就沿用上次的',async()=>{
  const {o,load,count}=fake(),chatOf=(id:string)=>({id,title:id,kind:'chat'}),done=(number:number)=>({number,title:`事 ${number}`,status:'done',question:null,chat:chatOf('别处'),links:[],updatedAt:T0})
  const ask={number:1,title:'选一个',status:'needs_you',question:{text:'选哪个？'},chat:chatOf('忙'),links:[],updatedAt:T0-9}
  const asks=async()=>(await load()).sessions!.map(s=>[s.id,s.title,!!s.asks])
  o.agents=[chat('忙')];o.items.b=[...Array.from({length:99},(_,i)=>done(i+2)),ask]
  assert.deepEqual(await asks(),[['忙','Bot b · 忙',true]]);assert.equal(count('item'),1,'这一页就有，不多查')
  o.items.b.unshift(done(101));o.calls.length=0
  assert.deepEqual(await asks(),[['忙','Bot b · 忙',true]]);assert.deepEqual(o.calls.filter(a=>a[1]==='item').map(a=>a.includes('--status')),[false,true])
  o.fail=args=>args.includes('--status')
  assert.deepEqual(await asks(),[['忙','Bot b · 忙',true]]);o.fail=()=>false
  o.items.b=[...o.items.b.slice(0,-1),{...ask,status:'in_progress',question:null}];o.calls.length=0
  assert.deepEqual(await asks(),[['忙','Bot b · 忙',false]]);assert.equal(count('item'),1)
})
test('待答事项以最新读到的为准：答完的不因补查失败又冒出来，补查读到空的也算数',async()=>{
  const {o,load}=fake(),chatOf=(id:string)=>({id,title:id,kind:'chat'}),done=(number:number)=>({number,title:`事 ${number}`,status:'done',question:null,chat:chatOf('别处'),links:[],updatedAt:T0})
  const ask=(number:number,id:string)=>({number,title:`问 ${number}`,status:'needs_you',question:{text:'选哪个？'},chat:chatOf(id),links:[],updatedAt:T0-9}),page=Array.from({length:100},(_,i)=>done(i+10))
  const asks=async()=>(await load()).sessions!.filter(s=>s.asks).map(s=>s.id)
  o.agents=[chat('甲'),chat('乙')];o.items.b=[...page,ask(1,'甲')]
  assert.deepEqual(await asks(),['甲'])
  o.items.b=page;assert.deepEqual(await asks(),[])
  o.items.b=[...page,ask(2,'乙')];o.fail=args=>args.includes('--status')
  assert.deepEqual(await asks(),[]);assert.ok((await load()).warnings.some(w=>w.includes('暂时看不全')))
  o.fail=()=>false;assert.deepEqual(await asks(),['乙'])
  // 首页有一条、后面有一条，都答完后普通列表一直读不到，补查读到空的。
  o.items.b=[ask(3,'甲'),...page,ask(2,'乙')];assert.deepEqual(await asks(),['甲','乙'])
  o.items.b=page;o.fail=args=>args[1]==='item'&&!args.includes('--status')
  assert.deepEqual(await asks(),[])
})
test('派活列表第一次就没读到：已读到的事项和聊天归属留着，聊天照样带记号',async()=>{
  const {o,load}=fake()
  o.agents=[chat('忙')];o.works.b=[work('d1',{source:{title:'忙'}})]
  o.items.b=[{number:1,title:'选一个',status:'needs_you',question:{text:'选哪个？'},chat:{id:'忙',title:'忙',kind:'chat'},links:[],updatedAt:T0}]
  o.fail=args=>args[1]==='work'
  const first=await load()
  assert.deepEqual(first.sessions,[{id:'忙',title:'Bot b · 忙',paneKey:'p-忙',bot:'Bot b',asks:true}]);assert.deepEqual(first.rows,[])
  assert.deepEqual(first.warnings,['Bot b 不可达，暂不计入该 bot'])
  o.fail=()=>false
  const next=await load();assert.deepEqual([next.rows.map(r=>r.id),next.sessions!.map(s=>s.asks),next.warnings],[['d1'],[true],[]])
})
