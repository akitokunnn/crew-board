import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createWorker, barText } from './worker'
import { fixture } from './fixtures'
import { mergeRow, workspaceIndex, activityEvidence, resolvePluginKey, inheritedLaunch, createSource, type Detail, type Source } from './data'
import { language, setLanguage, t } from './i18n'
import type { cli } from './cli'
import type { OrcaWorkerApi } from 'orca/worker'
import { DAY, STUCK_AFTER, counts, visibleRows,type Snapshot } from './protocol'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
async function readySnapshot(get:()=>Promise<Snapshot>){
  for(let i=0;i<50;i++){const s=await get();if(s.updatedAt!==null)return s;await new Promise<void>(r=>setImmediate(r))}
  throw new Error('缓存恢复没有发布快照')
}

// 列表先返回，详情在后台补；等它补完再读一次。
async function loadFull(source:Source,orca:OrcaWorkerApi){
  await source.load(orca)
  for(let i=0;i<60;i++)await new Promise<void>(r=>setImmediate(r))
  return source.load(orca,undefined,{core:false})
}

test('按真实活动、进度和 24 小时完成时间分类，不凭空推断档位',()=>{
  const now=Date.now(), base={...fixture.rows[2],progressAt:now-STUCK_AFTER-1,activityAt:now-STUCK_AFTER-1,at:now-STUCK_AFTER-1}
  const rows=visibleRows([{...base,id:'old'},{...base,id:'unknown',activityAt:undefined},{...base,id:'moved',activityAt:now},{...base,id:'recent',status:'done',completedAt:now-DAY+1},{...base,id:'expired',status:'done',completedAt:now-DAY-1}],now)
  assert.deepEqual(rows.map(r=>r.id),['old','moved','unknown','recent'])
  assert.deepEqual(counts(rows),{working:2,stuck:1})
  const row=mergeRow({id:'b',name:'Bot'},{id:'w',dispatchId:'d',title:'Test',agent:'codex',state:'working',startedAt:now})
  assert.equal(row.model,'');assert.equal(row.effort,'');assert.equal(row.speed,'')
})
test('完成任务按结算时间而非启动时间保留，使用实际启动档位和事项报告',()=>{
  const now=Date.now()
  const report={subject:'完成验收',body:'报告正文'}
  const row=mergeRow({id:'bot',name:'Bot'}, {id:'w',dispatchId:'d',title:'验证',agent:'codex',state:'completed',startedAt:now-3*DAY}, {number:18,title:'验收事项',chat:{id:'chat',title:'聊天'},links:[]}, {kind:'dispatch',ref:'d',settledAt:now-60000,report}, undefined, {worker:{startOptions:{launch:{effective:{model:'gpt-6.2-sol',effort:'high'}}}}}, {id:'workspace',name:'worktree',branch:'feature/test'})
  assert.equal(visibleRows([row],now).length,1)
  assert.equal(row.model,'gpt-6.2-sol');assert.equal(row.effort,'high');assert.equal(row.speed,'')
  assert.equal(row.chat,'Bot · 聊天');assert.equal(row.branch,'feature/test');assert.deepEqual(row.report,report)
})
test('Orca 派活最新备注只在进行中输出，完成或无备注时不输出',()=>{
  const now=Date.now(),bot={id:'b',name:'Bot'},work={id:'w',dispatchId:'d',title:'测试',agent:'codex',state:'working',startedAt:now-1000,progressNote:' 最新进度 '}
  const row=mergeRow(bot,work)
  assert.equal(row.progress,'最新进度')
  assert.equal(mergeRow(bot,{...work,progressNote:'  '}).progress,undefined)
  assert.equal(mergeRow(bot,{...work,state:'completed'}).progress,undefined)
  const waiting=mergeRow(bot,work,undefined,undefined,undefined,undefined,undefined,{orcaSessionId:'s',state:'done'})
  assert.equal(waiting.progress,'最新进度');assert.equal(waiting.note,'')
})
test('实际 CLI worktreeId 与 host identity 不同，统一到可导航的 host ID',()=>{
  const work={id:'identity:wt2:local:uuid',name:'main',branch:'main',projectId:'repo',path:'C:/work/crew-board'}
  const find=workspaceIndex([work])
  assert.deepEqual(find('repo::c:\\work\\crew-board'),work)
  assert.deepEqual(find(work.id),work)
})
test('只计派活进行中，等协调者仍未结算，完成不计',()=>{
  const now=Date.now(),bot={id:'b',name:'Bot'},item={number:1,title:'确认需求',status:'needs_you',chat:{id:'ch',title:'Home'},links:[],question:'请确认',updatedAt:now}
  const work={id:'1',dispatchId:'d',title:'New messages',agent:'codex',state:'working',startedAt:now,source:{title:'Home'}}
  const waiting=mergeRow(bot,work,item,undefined,undefined,undefined,undefined,{orcaSessionId:'s',state:'blocked',title:'真实任务'})
  const coord=mergeRow(bot,work,item,undefined,{asking:true},undefined,undefined,{orcaSessionId:'s',state:'done'})
  const loose=mergeRow(bot,work)
  assert.equal(waiting.title,'真实任务');assert.equal(loose.chatId,waiting.chatId)
  assert.equal(coord.status,'waiting-coordinator');assert.deepEqual(counts([waiting,coord,{...waiting,status:'done'}]),{working:0,stuck:0});assert.deepEqual(counts([loose,waiting]),{working:1,stuck:0})
})
test('追加 dispatch 追溯同一会话首发 effective，不继承其他会话',async()=>{
  const original:Detail={terminalResource:{endpointIncarnation:'structured:s'},worker:{startOptions:{launch:{effective:{model:'gpt-6.2-sol',effort:'high',speed:'fast'}}}}}
  const current:Detail={dispatch:{followUpOf:'first'},terminalResource:{endpointIncarnation:'structured:s'},worker:{startOptions:{launch:{effective:{model:null,effort:null}}}}}
  assert.deepEqual(await inheritedLaunch(current,async()=>original),{model:'gpt-6.2-sol',effort:'high',speed:'fast'})
  assert.equal((await inheritedLaunch({...current,terminalResource:{endpointIncarnation:'structured:other'}},async()=>original))?.effort,null)
})
test('会话陈旧时，真实工具执行中和活动未知均不判卡；结束工具且无进度才判红',()=>{
  const now=Date.now(),old=now-STUCK_AFTER-1,agent={orcaSessionId:'s',state:'working',updatedAt:old}
  const base={...fixture.rows[2],progressAt:old,at:old}
  const settled={state:'working',entries:[{kind:'tool',state:'completed'}]}
  const running={state:'working',entries:[{kind:'tool',state:'running'}]}
  assert.equal(visibleRows([{...base,activityAt:activityEvidence(agent,old,now,settled)}],now)[0].status,'stuck')
  assert.equal(visibleRows([{...base,activityAt:activityEvidence(agent,old,now,running)}],now)[0].status,'working')
  assert.equal(activityEvidence(agent,old,now),undefined)
  assert.equal(activityEvidence({...agent,updatedAt:undefined},old,now,settled),undefined)
  assert.equal(activityEvidence(agent,now,now),old)
})
test('正式安装的 publisher key 自动识别，不写死 local',()=>{
  assert.equal(resolvePluginKey([{pluginKey:'publisher.crew-board',status:'running',panels:[{id:'crew-board'}]}]),'publisher.crew-board')
})
test('稳定轮询每个 bot 两次 CLI 加 agent 和 worktree ps 各一次，失败只影响对应 bot，结束状态补读详情',async()=>{
  let now=Date.now(),state='working',failed=false,botCount=1
  const calls:string[][]=[]
  const read=(async(...args:string[])=>{
    calls.push(args)
    if(args.join(' ')==='bot list')return {bots:Array.from({length:botCount},(_,i)=>({id:`b${i}`,name:`Bot${i}`})),unreachable:[]}
    if(args.join(' ')==='agent list')return {agents:[{orcaSessionId:'s',kind:'chat',state:'working',updatedAt:now,worktreeId:'repo::C:/test',title:'实际标题'}],truncated:false}
    if(args[0]==='bot'&&args[1]==='work'){if(args.includes('b1')&&failed)throw new Error('offline');return {items:[{id:'d',dispatchId:`d-${args[4]}`,title:'New messages',agent:'codex',state,startedAt:now-1000,source:{title:'Home'}}]}}
    if(args[0]==='bot'&&args[1]==='item')return {items:[{number:1,title:'验收',status:'needs_you',chat:{id:'c',title:'Home'},links:[],question:'是否验收？'}]}
    if(args[0]==='orchestration')return {dispatch:{completedAt:state==='failed'?new Date(now).toISOString():null},projection:{workspace:{id:'repo::C:/test'},provider:{model:'gpt'}},terminalResource:{endpointIncarnation:'structured:s'}}
    throw new Error(args.join(' '))
  }) as typeof cli
  const values=new Map<string,any>();const orca={storage:{get:async(k:string)=>values.get(k)??null,set:async(k:string,v:any)=>{values.set(k,v)}},host:{call:async()=>({workspaces:[{id:'identity:wt2:local:x',name:'main',branch:'main',projectId:'repo',path:'C:/test'}]})}} as unknown as OrcaWorkerApi
  const source=createSource(read,()=>now,{load:async(_now,_workspaces,rows)=>rows??[]})
  const first=await loadFull(source,orca);assert.equal(first.rows.length,1);assert.equal(first.rows.find(r=>r.status==='working')?.title,'实际标题')
  calls.length=0;const reopened=createSource(read,()=>now,{load:async(_now,_workspaces,rows)=>rows??[]});let coreBefore=false
  await reopened.load(orca,async data=>{coreBefore=true;assert.equal(data.rows.length,1);assert.equal(calls.filter(a=>a.includes('worker-show')).length,0)})
  assert.equal(coreBefore,true);assert.equal(calls.length,4)
  calls.length=0;now+=30000;await source.load(orca);assert.equal(calls.length,4);assert.equal(calls.filter(a=>a.includes('worker-show')).length,0)
  calls.length=0;state='failed';now+=30000;const completed=await loadFull(source,orca);assert.equal(calls.filter(a=>a.includes('worker-show')).length,1);assert.equal(completed.rows.find(r=>r.status==='done')?.completedAt,now)
  botCount=2;failed=true;now+=11*60000;const partial=await source.load(orca);assert.equal(partial.rows.length,1);assert.ok(partial.warnings.some(w=>w.includes('Bot1')))
})
test('配对主机上的 bot 不读 work / item，也不产生警告',async()=>{
  const now=Date.now(),calls:string[][]=[]
  const read=(async(...args:string[])=>{
    calls.push(args)
    if(args.join(' ')==='bot list')return {bots:[{id:'b',name:'Bot'},{id:'r',name:'Remote',server:{name:'Host',on:'Host'}}],unreachable:[]}
    if(args.join(' ')==='agent list')return {agents:[],truncated:false}
    if(args[0]==='bot'&&args.includes('r'))throw new Error('No bot named r')
    if(args[0]==='bot'&&args[1]==='work')return {items:[{id:'d',dispatchId:'d1',title:'任务',agent:'codex',state:'working',startedAt:now-1000}]}
    if(args[0]==='bot'&&args[1]==='item')return {items:[]}
    if(args[0]==='orchestration')return {}
    throw new Error(args.join(' '))
  }) as typeof cli
  const values=new Map<string,any>(),orca={storage:{get:async(k:string)=>values.get(k)??null,set:async(k:string,v:any)=>{values.set(k,v)}},host:{call:async()=>({workspaces:[]})}} as unknown as OrcaWorkerApi
  const result=await createSource(read,()=>now,{load:async(_now,_workspaces,rows)=>rows??[]}).load(orca)
  assert.equal(result.rows.length,1);assert.deepEqual(result.warnings,[])
  assert.equal(calls.some(a=>a[0]==='bot'&&a.includes('r')),false)
})
test('事件即时变黄并更新状态栏，跳转不发送消息',async()=>{
  const rows=[{...fixture.rows[2],terminalId:'t1',sessionId:'s1',report:undefined}]
  let opened='',release:()=>void=()=>{};const blocked=new Promise<void>(r=>{release=r})
  const main=createWorker({load:async()=>{await blocked;return {rows,warnings:[],observedAt:Date.now()}},open:async(_orca,row)=>{opened=row.id;return 'terminal'},openPanel:async()=>{opened='panel'}},{burstMs:0})
  const host=mockHost({results:{'statusBar.update':{ok:true}},storage:{'board.snapshot.v1':JSON.parse(JSON.stringify({rows,updatedAt:Date.now()}))}})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  const initial=await readySnapshot(()=>worker.request('board.get'))
  assert.equal(initial.rows[0].status,'working')
  assert.equal('report' in initial.rows[0],false)
  await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane',terminalId:'t1',state:'waiting',receivedAt:Date.now()})
  assert.equal((await worker.request('board.get')).rows[0].status,'waiting-person')
  assert.ok(host.callsOf('statusBar.update').some(c=>JSON.stringify(c).includes('"text":"1 在干"')&&JSON.stringify(c).includes('accent')))
  assert.ok(host.callsOf('statusBar.update').every(c=>JSON.stringify(c).includes('accent')))
  await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane',terminalId:'t1',state:'done',receivedAt:Date.now()})
  const idle=(await worker.request('board.get')).rows[0];assert.equal(idle.status,'idle');assert.equal(counts([idle]).working,0)
  await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane',terminalId:'t1',state:'working',receivedAt:Date.now()-STUCK_AFTER-1})
  const active=(await worker.request('board.get')).rows[0];assert.equal(active.status,'working');assert.equal(active.activityAt,undefined)
  await worker.request('board.open',{id:'work'});assert.equal(opened,'work')
  await worker.command('board.open');assert.equal(opened,'panel')
  assert.deepEqual(worker.refusals,[]);assert.equal(host.callsOf('notifications.show').length,0)
  release();await worker.deactivate()
})
test('打开面板不等待后台慢刷新，缓存立即可读',async()=>{
  let release:()=>void=()=>{};const blocked=new Promise<void>(r=>{release=r})
  const source={load:async()=>{await blocked;return {rows:[fixture.rows[2]],warnings:[],observedAt:Date.now()}},open:async()=> 'terminal' as const,openPanel:async()=>{}}
  const main=createWorker(source),host=mockHost({results:{'statusBar.update':{ok:true}},storage:{'board.snapshot.v1':JSON.parse(JSON.stringify({rows:[fixture.rows[2]],updatedAt:Date.now()}))}})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  try{
    const request=worker.request('board.get');const returned=await Promise.race([request.then(()=>true),new Promise<boolean>(r=>setTimeout(()=>r(false),80))]);assert.equal(returned,true,'board.get 不应等待完整数据刷新')
    await request;const result=await readySnapshot(()=>worker.request('board.get'));assert.equal(result.rows[0].id,'work');assert.equal(result.fromCache,true)
    release()
  }finally{release();await worker.deactivate()}
})
test('首轮无缓存也先推 Orca 核心数据，不等本机补充',async()=>{
  let release:()=>void=()=>{},coreReady:()=>void=()=>{}
  const blocked=new Promise<void>(r=>{release=r}),coreDone=new Promise<void>(r=>{coreReady=r})
  const source={load:async(_orca:OrcaWorkerApi,onCore?: (data:any)=>Promise<void>)=>{await onCore?.({rows:[fixture.rows[2]],warnings:[],observedAt:Date.now()});coreReady();await blocked;return {rows:fixture.rows,warnings:[],observedAt:Date.now()}},open:async()=> 'terminal' as const,openPanel:async()=>{}}
  const main=createWorker(source),host=mockHost({results:{'statusBar.update':{ok:true}}}),worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  try{await worker.request('board.get');await coreDone;const partial=await worker.request('board.get');assert.equal(partial.rows.length,1);assert.equal(partial.enriching,true)}finally{release();await worker.deactivate()}
})
test('快照读取不等待尚未结束的 storage 恢复，也不触发 CLI 刷新',async()=>{
  let unlock:(value:unknown)=>void=()=>{},loads=0;const storagePending=new Promise<unknown>(r=>{unlock=r})
  const handlers=new Map<string,()=>unknown>(),source={load:async()=>{loads++;return {rows:[],warnings:[],observedAt:Date.now()}},open:async()=> 'terminal' as const,openPanel:async()=>{}}
  const fake={storage:{get:()=>storagePending,set:async()=>{}},panels:{handle:(name:string,fn:()=>unknown)=>handlers.set(name,fn),post:()=>{}},host:{call:async()=>({ok:true})},commands:{register:()=>{}},events:{on:()=>{}}} as unknown as OrcaWorkerApi
  const main=createWorker(source);main.activate(fake)
  try{const result=handlers.get('board.get')!();assert.equal(typeof (result as {then?:unknown}).then,'undefined');assert.equal((result as {updatedAt:null}).updatedAt,null);assert.equal(loads,0)}finally{main.deactivate();unlock(null)}
})
test('正常已有快照时，后台核心阶段不替换面板，完整刷新完成才更新',async()=>{
  let release:()=>void=()=>{},coreReady:()=>void=()=>{};const blocked=new Promise<void>(r=>{release=r}),coreDone=new Promise<void>(r=>{coreReady=r})
  const old={...fixture.rows[2],title:'上一次快照'},next={...old,title:'完整新快照'}
  const source={load:async(_orca:OrcaWorkerApi,onCore?: (data:any)=>Promise<void>)=>{await onCore?.({rows:[{...next,title:'中间数据'}],warnings:[],observedAt:Date.now()});coreReady();await blocked;return {rows:[next],warnings:[],observedAt:Date.now()}},open:async()=> 'terminal' as const,openPanel:async()=>{}}
  const main=createWorker(source),host=mockHost({results:{'statusBar.update':{ok:true}},storage:{'board.snapshot.v1':JSON.parse(JSON.stringify({rows:[old],updatedAt:Date.now()}))}}),worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  try{await readySnapshot(()=>worker.request('board.get'));await coreDone;assert.equal((await worker.request('board.get')).rows[0].title,'上一次快照');release();for(let i=0;i<50;i++){const s=await worker.request('board.get');if(s.rows[0]?.title==='完整新快照')return;await new Promise<void>(r=>setImmediate(r))}assert.fail('完整刷新未推送')}finally{release();await worker.deactivate()}
})

test('多久没动：在干取进度与活动较晚者，等待取进入等待的时刻',()=>{
  const now=Date.now(),bot={id:'b',name:'Bot'},work={id:'w',dispatchId:'d',title:'测试',agent:'codex',state:'working',startedAt:now-3600000,progressUpdatedAt:now-1200000}
  assert.equal(mergeRow(bot,work,undefined,undefined,undefined,undefined,undefined,{orcaSessionId:'s',state:'working',updatedAt:now-600000}).since,now-600000)
  assert.equal(mergeRow(bot,work,undefined,undefined,undefined,undefined,undefined,{orcaSessionId:'s',state:'done',updatedAt:now-7200000}).since,now-7200000)
  assert.equal(mergeRow(bot,{...work,state:'completed'}).since,undefined)
})
function readerOf(state:{now:number;works:any[];inbox?:any;detail?:any;calls:string[][]}){
  return (async(...args:string[])=>{
    state.calls.push(args)
    if(args.join(' ')==='bot list')return {bots:[{id:'b',name:'Bot'}],unreachable:[]}
    if(args.join(' ')==='agent list')return {agents:[],truncated:false}
    if(args[1]==='work')return {items:state.works}
    if(args[1]==='item')return {items:[]}
    if(args[1]==='inbox')return state.inbox??{messages:[]}
    if(args[1]==='worker-show')return state.detail??{dispatch:{completedAt:new Date(state.now-120000).toISOString()}}
    throw new Error(args.join(' '))
  }) as typeof cli
}
const fakeOrca=()=>{const values=new Map<string,any>();return {storage:{get:async(k:string)=>values.get(k)??null,set:async(k:string,v:any)=>{values.set(k,v)}},host:{call:async()=>({workspaces:[]})}} as unknown as OrcaWorkerApi}
// 实机：配对期间 bot list 报过主机不可达，列表缓存 10 分钟还会持久化，主机恢复后警告一直不消；手动刷新也不重读。
test('bot 列表：有主机不可达时给出主机名并每轮重读，恢复后下一轮消失；已知掉线的主机不为它重读；手动刷新不用缓存',async()=>{
  const now=Date.now(),state={now,calls:[] as string[][],works:[]},read=readerOf(state)
  let unreachable:{name:string}[]=[{name:'test-node'}]
  const reader=(async(...args:string[])=>args.join(' ')==='bot list'?(state.calls.push(args),{bots:[{id:'b',name:'Bot'}],unreachable}):read(...args)) as typeof cli
  const source=createSource(reader,()=>now,{load:async(_n,_w,rows)=>rows}),orca=fakeOrca(),bots=()=>state.calls.filter(a=>a.join(' ')==='bot list').length
  assert.deepEqual((await source.load(orca)).unreachable,['test-node'])
  await source.load(orca,undefined,{core:false,covered:['test-node']})
  assert.equal(bots(),1,'已单独提示连不上的主机，不为它每轮完整重读')
  unreachable=[]
  assert.deepEqual((await source.load(orca,undefined,{core:false})).unreachable,[],'只补本机会话的一轮也要重读')
  assert.equal(bots(),2)
  await source.load(orca);await source.load(orca,undefined,{core:false})
  assert.equal(bots(),2,'都可达时照旧用缓存')
  await source.load(orca,undefined,{fresh:true})
  assert.equal(bots(),3)
})
test('已结算 dispatch 只读一次收件箱取 worker_done 的 reportPath，文件存在才给，之后不再查',async()=>{
  const now=Date.now(),report=join(process.cwd(),'README.md')
  const state={now,calls:[] as string[][],works:[{id:'w',dispatchId:'ctx_a',title:'评审',agent:'claude',state:'completed',startedAt:now-600000},{id:'w2',dispatchId:'ctx_b',title:'旧',agent:'codex',state:'completed',startedAt:now-600000}],
    inbox:{messages:[{type:'worker_done',payload:JSON.stringify({dispatchId:'ctx_a',reportPath:report})},{type:'worker_done',payload:JSON.stringify({dispatchId:'ctx_b',reportPath:'C:/不存在/report.md'})},{type:'status',payload:'{}'}]}}
  const source=createSource(readerOf(state),()=>now,{load:async(_n,_w,rows)=>rows})
  const rows=(await loadFull(source,fakeOrca())).rows
  assert.equal(rows.find(r=>r.id==='ctx_a')?.reportPath,report);assert.equal(rows.find(r=>r.id==='ctx_b')?.reportPath,undefined)
  state.calls.length=0;await loadFull(source,fakeOrca());assert.equal(state.calls.filter(a=>a[1]==='inbox').length,0)
})
test('Orca 重启时短暂报结束、随后又在干的 dispatch 回到进行中，不留在已完成',async()=>{
  let now=Date.now()
  const state={now,calls:[] as string[][],detail:{dispatch:{completedAt:null}},works:[{id:'w',dispatchId:'ctx_a',title:'线 A',agent:'codex',state:'working',startedAt:now-600000}]}
  const source=createSource(readerOf(state),()=>now,{load:async(_n,_w,rows)=>rows}),orca=fakeOrca()
  await source.load(orca)
  state.works[0].state='stopped';now+=1000;assert.equal((await source.load(orca)).rows[0].status,'done')
  state.works[0].state='working';now+=1000
  const row=(await source.load(orca)).rows[0]
  assert.equal(row.status,'working');assert.equal(row.completedAt,undefined)
})
test('完成超过 100 条但都在 24 小时外时不提示截断',async()=>{
  const now=Date.now(),old=Array.from({length:130},(_,i)=>({id:`w${i}`,dispatchId:`ctx_${i}`,title:'旧',agent:'codex',state:'completed',startedAt:now-3*DAY-i}))
  const state={now:now-2*DAY,calls:[] as string[][],works:old}
  const result=await createSource(readerOf(state),()=>now,{load:async(_n,_w,rows)=>rows}).load(fakeOrca())
  assert.deepEqual(result.limits,[])
  const recent=Array.from({length:130},(_,i)=>({id:`w${i}`,dispatchId:`ctx_${i}`,title:'新',agent:'codex',state:'completed',startedAt:now-60000-i}))
  const warned=await createSource(readerOf({now,calls:[],works:recent}),()=>now,{load:async(_n,_w,rows)=>rows}).load(fakeOrca())
  assert.ok(warned.limits?.some(w=>w.includes('一天内完成超过')));assert.deepEqual(warned.warnings,[])
})
test('数量上限分开放：完成任务和报告关联的只影响已完成，Agent 列表受限影响进行中判断，仍是警告',async()=>{
  const now=Date.now(),read=readerOf({now,calls:[],works:[]})
  const reader=(async(...args:string[])=>args[1]==='item'?{items:[{number:1,title:'事项',links:[],updatedAt:now}],nextCursor:'x'}:args.join(' ')==='agent list'?{agents:[],truncated:true}:read(...args)) as typeof cli
  const result=await createSource(reader,()=>now,{load:async(_n,_w,rows)=>rows}).load(fakeOrca())
  assert.deepEqual(result.limits,['Bot 较早完成的任务可能没有报告'])
  assert.deepEqual(result.warnings,['agent 太多，可能漏掉在等你或卡住的'])
})
test('只有已完成的数量上限时，状态栏不带 *',async()=>{
  const main=createWorker({load:async()=>({rows:[fixture.rows[2]],warnings:[],limits:['Bot 一天内完成超过 100 条，更早的可能没列全'],observedAt:Date.now()}),open:async()=>'terminal',openPanel:async()=>{}},{files:[]})
  const host=mockHost({results:{'statusBar.update':{ok:true}}}),worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  try{
    for(let i=0;i<100&&(await worker.request('board.get')).updatedAt===null;i++)await new Promise(r=>setTimeout(r,10))
    assert.equal((host.callsOf('statusBar.update').at(-1) as {text:string}).text,'1 在干')
    assert.deepEqual((await worker.request('board.get')).limits,['Bot 一天内完成超过 100 条，更早的可能没列全'])
  }finally{await worker.deactivate()}})
test('core=false 只重读本机会话，不跑 Orca CLI',async()=>{
  const now=Date.now(),state={now,calls:[] as string[][],works:[{id:'w',dispatchId:'ctx_a',title:'在干',agent:'codex',state:'working',startedAt:now-1000}]}
  let localLoads=0;const source=createSource(readerOf(state),()=>now,{load:async(_n,_w,rows)=>{localLoads++;return rows.map(r=>({...r,tokens:localLoads}))}})
  const orca=fakeOrca();await source.load(orca);state.calls.length=0
  const local=await source.load(orca,undefined,{core:false})
  assert.equal(state.calls.length,0);assert.equal(local.rows[0].tokens,2);assert.equal(local.rows[0].id,'ctx_a')
})
test('数据文件变了约一秒内跑 Orca 读取；没变化只读本机；内容不变不推送不写缓存；报告正文按需取',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'board-wal-')),file=join(dir,'orchestration.db-wal');await writeFile(file,'a')
  const loads:boolean[]=[];let title='第一版'
  const source={load:async(_o:OrcaWorkerApi,_c:unknown,opt?:{core?:boolean})=>{loads.push(opt?.core!==false);return {rows:[{...fixture.rows[4],title,report:{subject:'交付',body:'很长的正文'}}],warnings:[],observedAt:Date.now()}},open:async()=> 'terminal' as const,openPanel:async()=>{}}
  const main=createWorker(source,{files:[file],watchMs:20,debounceMs:30,recheckMs:0,localMs:150,fallbackMs:60000,saveMs:0}),host=mockHost({results:{'statusBar.update':{ok:true}}})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  const wait=async(ok:()=>boolean|Promise<boolean>,ms=2000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await ok())return;await new Promise(r=>setTimeout(r,10))}assert.fail('超时')}
  try{
    await wait(async()=>(await worker.request('board.get')).updatedAt!==null)
    const snap=await worker.request('board.get');assert.equal(snap.rows[0].report?.body,undefined);assert.equal(snap.rows[0].report?.subject,'交付')
    assert.deepEqual(await worker.request('board.report',{id:snap.rows[0].id}),{subject:'交付',body:'很长的正文'})
    await wait(()=>loads.length>=3,3000);assert.deepEqual(loads.slice(0,3),[true,false,false])
    // 内容没变的两轮本机刷新：不再推送面板。
    assert.equal(worker.posts.filter(p=>p.event==='board.changed').length,1)
    loads.length=0;const at=Date.now();await writeFile(file,'ab');await wait(()=>loads.includes(true),1000);assert.ok(Date.now()-at<1000)
    title='第二版';await writeFile(file,'abc');await wait(async()=>(await worker.request('board.get')).rows[0].title==='第二版',1000)
    assert.equal(worker.posts.filter(p=>p.event==='board.changed').length,2)
  }finally{await worker.deactivate();await rm(dir,{recursive:true,force:true})}
})

test('恢复运行时废弃详情和关联中残留的结束时间',()=>{
  const row=mergeRow({id:'b',name:'b'},{id:'w',dispatchId:'d',title:'t',agent:'codex',state:'working',startedAt:1},undefined,{kind:'dispatch',ref:'d',settledAt:2},undefined,{dispatch:{completedAt:'2026-01-01'}})
  assert.equal(row.status,'working');assert.equal(row.completedAt,undefined)
})
test('已成功读过的历史详情缺结束时间也不定期重查',async()=>{
  const state={now:Date.now(),calls:[] as string[][],detail:{dispatch:{}},works:Array.from({length:20},(_,i)=>({id:String(i),dispatchId:'ctx_'+i,title:'t',agent:'codex',state:'completed',startedAt:1}))}
  const source=createSource(readerOf(state),()=>state.now,{load:async(_n,_w,r)=>r}),api=fakeOrca()
  await loadFull(source,api);state.calls=[];state.now+=660000;await loadFull(source,api)
  assert.equal(state.calls.filter(a=>a[1]==='worker-show').length,0)
})
test('24 小时前完成的派活读过一次详情后不再重读；某个 bot 暂时读不到也不丢已读的详情',async()=>{
  const state={now:Date.now(),calls:[] as string[][],detail:{dispatch:{completedAt:new Date(Date.now()-3*DAY).toISOString()}},works:Array.from({length:20},(_,i)=>({id:String(i),dispatchId:'ctx_'+i,title:'t',agent:'codex',state:'completed',startedAt:Date.now()-4*DAY}))}
  let offline=false;const read=readerOf(state)
  const source=createSource((async(...args:string[])=>{if(offline&&args[1]==='work')throw new Error('timeout');return read(...args)}) as typeof cli,()=>state.now,{load:async(_n,_w,r)=>r}),api=fakeOrca()
  const reads=async()=>{state.calls=[];state.now+=30000;await loadFull(source,api);return state.calls.filter(a=>a[1]==='worker-show').length}
  assert.equal(await reads(),20)
  assert.deepEqual([await reads(),await reads(),await reads()],[0,0,0])
  offline=true;await reads();offline=false
  assert.deepEqual([await reads(),await reads()],[0,0])
})
test('数据文件不停地变时，两次 Orca 读取至少隔 recheckMs',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'board-gap-')),file=join(dir,'orchestration.db-wal');await writeFile(file,'a')
  let loads=0
  const main=createWorker({load:async(_o,_c,opt)=>{if(opt?.core)loads++;return {rows:[],warnings:[],observedAt:Date.now()}},open:async()=>'terminal',openPanel:async()=>{}},{files:[file],watchMs:10,debounceMs:5,recheckMs:400,localMs:60000})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  try{
    const end=Date.now()+1000;for(let i=0;Date.now()<end;i++){await writeFile(file,'x'.repeat(i%50+1));await new Promise(r=>setTimeout(r,20))}
    assert.ok(loads>=2&&loads<=4,`${loads}`)
  }finally{await worker.deactivate();await rm(dir,{recursive:true,force:true})}
})
test('整轮读到一半又来变化，读完再等满 recheckMs，期间的变化只合成一轮；手动刷新不等',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'board-gap-')),file=join(dir,'orchestration.db-wal');await writeFile(file,'a')
  const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms)),starts:number[]=[],ends:number[]=[]
  const main=createWorker({load:async(_o,_c,opt)=>{if(opt?.core){starts.push(Date.now());await wait(400);ends.push(Date.now())}return {rows:[],warnings:[],observedAt:0}},open:async()=>'terminal',openPanel:async()=>{}},{files:[file],watchMs:10,debounceMs:200,recheckMs:400,localMs:60000})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  let n=0;const change=()=>writeFile(file,'x'.repeat(++n+1)),until=async(ok:()=>boolean)=>{const end=Date.now()+3000;while(!ok()){assert.ok(Date.now()<end,'超时');await wait(5)}}
  try{
    await until(()=>ends.length===1);await wait(450)
    // 变化来得早，读的时候计时就到了；来得晚，读完计时才到。
    for(const [late,more] of [[20,5],[300,0]]){
      const k=starts.length;await change();await until(()=>starts.length===k+1);await wait(late);await change()
      await until(()=>ends.length===k+1);for(let i=0;i<more;i++){await wait(40);await change()}
      await until(()=>ends.length===k+2);assert.ok(starts[k+1]-ends[k]>=390,`只隔了 ${starts[k+1]-ends[k]}ms`)
      await wait(600);assert.equal(starts.length,k+2)
    }
    await change();await until(()=>starts.length===6);await wait(20);await change();await wait(80)
    await worker.request('board.refresh');assert.equal(starts.length,7);assert.ok(starts[6]-ends[5]<200,`手动刷新等了 ${starts[6]-ends[5]}ms`)
    await wait(600);assert.equal(starts.length,7)
  }finally{await worker.deactivate();await rm(dir,{recursive:true,force:true})}
})
test('有 bot 主机不可达时，定时的本机那轮会变成整轮，也和别的整轮隔满 recheckMs',async()=>{
  const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms)),starts:number[]=[],ends:number[]=[]
  const main=createWorker({load:async(_o,_c,opt)=>{if(opt?.rebuild)return {rows:[],warnings:[],observedAt:0};const observedAt=Date.now();starts.push(observedAt);await wait(30);ends.push(Date.now());return {rows:[],warnings:[],observedAt}},open:async()=>'terminal',openPanel:async()=>{}},{files:[],recheckMs:300,localMs:50})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  try{await wait(1200);assert.ok(starts.length>=3,`${starts.length}`);for(let i=1;i<starts.length;i++)assert.ok(starts[i]-ends[i-1]>=290,`只隔了 ${starts[i]-ends[i-1]}ms`)}finally{await worker.deactivate()}
})
test('新建子代理文件唤醒本地刷新，普通追加不连续唤醒，停用释放监听',async()=>{
  if(process.platform!=='win32'&&process.platform!=='darwin')return
  const {mkdir,appendFile}=await import('node:fs/promises')
  const home=await mkdtemp(join(tmpdir(),'crew-events-')),dir=join(home,'.claude','projects','project','chat','subagents'),codex=join(home,'.codex','sessions')
  await mkdir(dir,{recursive:true});await mkdir(codex,{recursive:true})
  const calls:boolean[]=[]
  const main=createWorker({load:async(_o,_c,opt)=>{calls.push(!!opt?.core);return {rows:[],warnings:[],observedAt:Date.now()}},open:async()=>'terminal',openPanel:async()=>{}},{home})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms))
  try{
    await wait(150)
    for(const f of [join(dir,'agent-x.jsonl'),join(codex,'rollout-x.jsonl')]){
      calls.length=0;await writeFile(f,'{}\n');await wait(450)
      assert.deepEqual(calls,[false])
      for(let i=0;i<3;i++){await appendFile(f,'{}\n');await wait(200)}
      assert.equal(calls.length,1)
    }
  }finally{await w.deactivate();await rm(home,{recursive:true,force:true})}
})

test('慢速 CLI 尚未结束也能读取刚创建的本地子代理',async()=>{
  if(process.platform!=='win32'&&process.platform!=='darwin')return
  const {mkdir}=await import('node:fs/promises')
  const home=await mkdtemp(join(tmpdir(),'crew-busy-')),dir=join(home,'.codex','sessions')
  await mkdir(dir,{recursive:true})
  let release!:()=>void
  const slow=new Promise<void>(resolve=>{release=resolve})
  const source={load:async()=>{await slow;return {rows:[],warnings:[],observedAt:Date.now()}},open:async()=>'terminal' as const,openPanel:async()=>{},localRows:async()=>[fixture.rows[2]]}
  const main=createWorker(source,{home})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  try{
    await new Promise(r=>setTimeout(r,150));await writeFile(join(dir,'rollout-example.jsonl'),'{}\n')
    await new Promise(r=>setTimeout(r,450))
    assert.equal((await w.request('board.get')).rows[0]?.id,'work')
  }finally{release();await w.deactivate();await rm(home,{recursive:true,force:true})}
})

test('远程行不会被本机同名终端事件改成等待',async()=>{
  const main=createWorker({load:async()=>({rows:[],warnings:[],observedAt:1}),open:async()=>'terminal',openPanel:async()=>{}})
  const host=mockHost({results:{'statusBar.update':{ok:true}},storage:{'board.snapshot.v1':JSON.parse(JSON.stringify({rows:[{...fixture.rows[2],host:'remote',terminalId:'t1'}],updatedAt:Date.now()}))}})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  try{
    await readySnapshot(()=>w.request('board.get'))
    await w.emit('agent.status.changed',{workspaceId:null,paneKey:'pane',terminalId:'t1',state:'waiting',receivedAt:Date.now()})
    const row=(await w.request('board.get')).rows[0]
    assert.deepEqual([row.status,row.seen],['last-seen','working'])
  }finally{await w.deactivate()}
})

test('状态栏写「主会话 + 派出去的 在干」，只有一类写总数，卡住为 0 不写',()=>{
  assert.equal(barText(4,10,0,'','zh'),'4 + 10 在干')
  assert.equal(barText(4,0,0,'','zh'),'4 在干')
  assert.equal(barText(0,10,2,'','zh'),'10 在干 · 2 卡住')
  assert.equal(barText(0,0,0,'','zh'),'0 在干')
  assert.equal(barText(1,2,1,'*','zh'),'1 + 2* 在干 · 1* 卡住')
  assert.equal(barText(4,10,2,'','en'),'4 + 10 Working · 2 Stuck')
})
test('状态没变的事件攒着一起推，状态变了立刻推',async()=>{
  const rows=[{...fixture.rows[2],sessionId:'w1',report:undefined}],sessions=[{id:'home',title:'Home',paneKey:'pane-home'}]
  const main=createWorker({load:async()=>({rows,sessions,warnings:[],observedAt:Date.now()-60000}),open:async()=>'terminal',openPanel:async()=>{}},{files:[],burstMs:300,activityMs:500})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host:mockHost({results:{'statusBar.update':{ok:true}}})})
  const posts=()=>worker.posts.filter(p=>p.event==='board.changed').length,wait=(ms:number)=>new Promise(r=>setTimeout(r,ms))
  try{
    for(let i=0;i<100&&(await worker.request('board.get')).updatedAt===null;i++)await wait(10)
    await wait(20)
    const before=posts(),at=Date.now()
    for(let i=0;i<20;i++){
      await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane',sessionId:'w1',state:'working',receivedAt:at+i})
      await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane-home',sessionId:'home',state:'working',receivedAt:at+i})
    }
    assert.equal(posts(),before);await wait(600)
    assert.equal(posts(),before+1);assert.equal((await worker.request('board.get')).rows[0].at,at+19)
    await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane',sessionId:'w1',state:'done',receivedAt:at+30})
    assert.equal(posts(),before+2)
    for(const state of ['working','done','working'] as const)await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane',sessionId:'w1',state,receivedAt:Date.now()+40})
    assert.equal(posts(),before+2,'扎堆的变化等一下一起推');await wait(400)
    assert.equal(posts(),before+3);assert.equal((await worker.request('board.get')).rows[0].status,'working')
  }finally{await worker.deactivate()}
})
test('切换主机时，攒着没推的事件不会以新主机的名义推出去',async()=>{
  let mode='';const sessions=[{id:'home',title:'Home',paneKey:'p'}]
  const main=createWorker({viewKey:()=>mode,setMode:(m:string)=>{mode=m;return true},load:async()=>mode?new Promise<never>(()=>{}):{rows:[],sessions,warnings:[],observedAt:Date.now()-60000},open:async()=>'terminal',openPanel:async()=>{}} as unknown as Parameters<typeof createWorker>[0],{files:[],burstMs:150})
  const host=mockHost({results:{'statusBar.update':{ok:true}}}),worker=await mountWorker({default:orca=>{
    const get=orca.storage.get.bind(orca.storage)
    main.activate({...orca,storage:{...orca.storage,get:async(key:string)=>{if(key.endsWith(':B'))await new Promise(r=>setTimeout(r,400));return get(key)}}} as typeof orca)
  },deactivate:main.deactivate},{host})
  const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms)),emit=(state:string)=>worker.emit('agent.status.changed',{workspaceId:null,paneKey:'p',sessionId:'home',state,receivedAt:Date.now()} as never)
  const wrong=()=>worker.posts.filter(p=>p.event==='board.changed'&&(p.payload as {scope?:string;sessions?:unknown[]}).scope==='B'&&(p.payload as {sessions?:unknown[]}).sessions?.length)
  try{
    for(let i=0;i<100&&!(await worker.request('board.get')).sessions?.length;i++)await wait(10)
    await emit('done');await emit('working')
    const moved=(worker.request as (m:string,p:unknown)=>Promise<unknown>)('board.host',{mode:'B'});await wait(300)
    assert.equal(wrong().length,0);await moved;assert.equal(wrong().length,0)
  }finally{await worker.deactivate()}
})
test('主会话计入状态栏并有悬停细分，事件报停立即减掉，新会话开始干会重读',async()=>{
  const rows=[{...fixture.rows[2],sessionId:'w1',report:undefined}],sessions=[{id:'home',title:'Bot · Home',paneKey:'pane-home'},{id:'topic',title:'Bot · 主题',paneKey:'pane-topic'}]
  let loads=0
  const main=createWorker({load:async()=>{loads++;return {rows,sessions,warnings:[],observedAt:Date.now()-60000}},open:async()=>'terminal',openPanel:async()=>{}},{files:[],recheckMs:50})
  const host=mockHost({results:{'statusBar.update':{ok:true}}}),worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  const bar=()=>host.callsOf('statusBar.update').at(-1) as {text:string;tooltip:string}|undefined
  try{
    for(let i=0;i<100&&!bar()?.text.includes('+');i++)await new Promise(r=>setTimeout(r,10))
    assert.equal(bar()?.text,'2 + 1 在干');assert.ok(bar()?.tooltip.startsWith('2 个主会话在跑，派出去 1 个；'))
    await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane-topic',state:'done',receivedAt:Date.now()})
    assert.equal(bar()?.text,'1 + 1 在干');assert.deepEqual((await worker.request('board.get')).sessions?.map(s=>s.id),['home'])
    // 读取比停下更早开始：结果里还算在干的这个会话不能回来。
    const before=loads;await worker.emit('agent.status.changed',{workspaceId:null,paneKey:'pane-new',state:'working',receivedAt:Date.now()})
    for(let i=0;i<100&&loads===before;i++)await new Promise(r=>setTimeout(r,20))
    assert.ok(loads>before);await new Promise(r=>setTimeout(r,20))
    assert.deepEqual((await worker.request('board.get')).sessions?.map(s=>s.id),['home'])
  }finally{await worker.deactivate()}
})
test('主会话：在干的 agent 去掉派活 worker 和 Orca 在跑的 worker；派活按事项聊天挂到主会话，Home 标题问 bot chats',async()=>{
  const now=Date.now(),calls:string[][]=[]
  const read=(async(...args:string[])=>{
    calls.push(args)
    const cmd=args.join(' ')
    if(cmd==='bot list')return {bots:[{id:'b',name:'Pico'}],unreachable:[]}
    if(cmd==='agent list')return {agents:[
      {orcaSessionId:'home',kind:'chat',state:'working',paneKey:'p-home',title:'Pico',workspace:'Pico'},
      {orcaSessionId:'topic',kind:'chat',state:'done',title:'Pico',workspace:'Pico'},
      {orcaSessionId:'w1',kind:'chat',state:'working',title:'Pico'},
      {orcaSessionId:'other',kind:'chat',state:'working',title:'Pico'},
      {orcaSessionId:'mine',kind:'chat',state:'working',title:'自己开的会话',workspace:'main'}],truncated:false}
    if(args[1]==='work')return {items:[
      {id:'1',dispatchId:'d1',title:'挂在主题下',agent:'codex',state:'working',startedAt:now-1000,source:{title:'派活看板'}},
      {id:'2',dispatchId:'d2',title:'按来源标题',agent:'codex',state:'working',startedAt:now-1000,source:{title:'派活看板'}},
      {id:'3',dispatchId:'d3',title:'没有主会话',agent:'codex',state:'working',startedAt:now-1000}]}
    if(args[1]==='item')return {items:[{number:1,title:'事项',chat:{id:'topic',kind:'chat',title:'派活看板'},links:[{kind:'dispatch',ref:'d1'}]}]}
    if(args[1]==='worker-show')return args[3]==='d1'?{terminalResource:{endpointIncarnation:'structured:w1'}}:{}
    if(args[1]==='worker-list')return {workers:[{resource:{endpointIncarnation:'structured:other'}}]}
    if(args[1]==='chats')return {chats:[{id:'home',title:'Home'},{id:'topic',title:'派活看板'}]}
    if(args[1]==='inbox')return {messages:[]}
    throw new Error(cmd)
  }) as typeof cli
  const source=createSource(read,()=>now,{load:async(_n,_w,rows)=>rows})
  const result=await loadFull(source,fakeOrca())
  assert.deepEqual(result.sessions,[{id:'home',title:'Pico · Home',paneKey:'p-home',bot:'Pico'},{id:'topic',title:'Pico · 派活看板',paneKey:undefined,bot:'Pico',status:'idle'},{id:'mine',title:'自己开的会话',paneKey:undefined}])
  assert.deepEqual(result.rows.map(r=>[r.id,r.owner,r.bot]),[['d1','topic','Pico'],['d2','topic','Pico'],['d3',undefined,'Pico']])
  // 标题问过一次就记住，下一轮不再问。
  calls.length=0;await loadFull(source,fakeOrca());assert.equal(calls.filter(a=>a[1]==='chats').length,0)
})
test('Home 聊天派出去的活也挂到 Home 主会话下（事项里 Home 的 kind 是 home）',async()=>{
  const now=Date.now()
  const read=(async(...args:string[])=>{
    const cmd=args.join(' ')
    if(cmd==='bot list')return {bots:[{id:'b',name:'Pico'}],unreachable:[]}
    if(cmd==='agent list')return {agents:[{orcaSessionId:'home',kind:'chat',state:'working',title:'Pico'}],truncated:false}
    if(args[1]==='work')return {items:[{id:'1',dispatchId:'d1',title:'Home 派的',agent:'codex',state:'working',startedAt:now-1000,source:{title:'Home'}}]}
    if(args[1]==='item')return {items:[{number:1,title:'事项',chat:{id:'home',kind:'home',title:'Home'},links:[{kind:'dispatch',ref:'d1'}]}]}
    if(args[1]==='worker-show'||args[1]==='worker-list')return {}
    if(args[1]==='chats')return {chats:[]}
    if(args[1]==='inbox')return {messages:[]}
    throw new Error(cmd)
  }) as typeof cli
  const result=await createSource(read,()=>now,{load:async(_n,_w,rows)=>rows}).load(fakeOrca())
  assert.deepEqual(result.rows.map(r=>[r.id,r.owner]),[['d1','home']])
  assert.deepEqual(result.sessions?.map(s=>[s.id,s.title]),[['home','Pico · Home']])
})
test('Orca 派活的 war 标记从任务书读；续派的任务书没写就沿 followUpOf 找首发那份；读过就记住',async()=>{
  const now=Date.now(),calls:string[][]=[]
  const brief=(task:string)=>({dispatchId:'x',preamble:`You are a dispatched worker.\n\n=== TASK ===\n\n${task}`})
  const briefs:Record<string,unknown>={d1:brief('War: 20261212-1728-demo-b1 演示第一批\n\n# 块：T 测试线'),d2:brief('审查结论：改两处。'),d3:brief('复审通过，顺手修一个小问题。'),p:brief('# 普通任务')}
  const follow:Record<string,string>={d3:'d2',d2:'d1'}
  const read=(async(...args:string[])=>{
    calls.push(args)
    const cmd=args.join(' ')
    if(cmd==='bot list')return {bots:[{id:'b',name:'Bot'}],unreachable:[]}
    if(cmd==='agent list')return {agents:[],truncated:false}
    if(args[1]==='work')return {items:[{id:'1',dispatchId:'d3',title:'D 复审',agent:'codex',state:'working',startedAt:now-1000},{id:'2',dispatchId:'p',title:'普通',agent:'codex',state:'working',startedAt:now-2000}]}
    if(args[1]==='item')return {items:[]}
    if(args[1]==='worker-show')return {dispatch:{followUpOf:follow[args[3]]??null}}
    if(args[1]==='brief')return briefs[args[3]]
    if(args[1]==='inbox')return {messages:[]}
    throw new Error(cmd)
  }) as typeof cli
  const orca=fakeOrca()
  const rows=(await loadFull(createSource(read,()=>now,{load:async(_n,_w,rows)=>rows}),orca)).rows
  assert.deepEqual(rows.find(r=>r.id==='d3')?.war,{id:'20261212-1728-demo-b1',name:'演示第一批'})
  assert.equal(rows.find(r=>r.id==='p')?.war,undefined)
  // 重开（缓存恢复）后不再读任务书，war 照旧。
  calls.length=0
  const again=(await loadFull(createSource(read,()=>now,{load:async(_n,_w,rows)=>rows}),orca)).rows
  assert.equal(calls.filter(a=>a[1]==='brief').length,0);assert.equal(again.find(r=>r.id==='d3')?.war?.name,'演示第一批')
})

test('board.refresh：立即做一次完整读取（含 Orca CLI），等读完才返回；读取中再点会在当前这轮后补一轮完整读取',async()=>{
  const loads:boolean[]=[],fresh:boolean[]=[];let title='第一次',gate:Promise<void>=Promise.resolve()
  const source={load:async(_o:OrcaWorkerApi,_c:unknown,opt?:{core?:boolean;fresh?:boolean})=>{loads.push(opt?.core!==false);fresh.push(!!opt?.fresh);const seen=title;await gate;return {rows:[{...fixture.rows[2],title:seen}],warnings:[],observedAt:Date.now()}},open:async()=>'terminal' as const,openPanel:async()=>{}}
  const main=createWorker(source,{files:[],localMs:60000}),host=mockHost({results:{'statusBar.update':{ok:true}}})
  const w=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  try{
    for(let i=0;i<100&&(await w.request('board.get')).updatedAt===null;i++)await new Promise(r=>setTimeout(r,10))
    assert.ok(!fresh.includes(true),'自动刷新照旧用缓存')
    loads.length=0;fresh.length=0;title='手动刷新'
    assert.deepEqual(await w.request('board.refresh'),{ok:true})
    assert.deepEqual(loads,[true]);assert.deepEqual(fresh,[true],'手动刷新不用缓存');assert.equal((await w.request('board.get')).rows[0].title,'手动刷新')
    let release:()=>void=()=>{};gate=new Promise<void>(r=>{release=r})
    loads.length=0;title='旧一轮'
    const first=w.request('board.refresh')
    await new Promise(r=>setTimeout(r,10));title='点击后的一轮'
    const second=w.request('board.refresh')
    gate=Promise.resolve();release()
    await Promise.all([first,second])
    assert.deepEqual(loads,[true,true]);assert.equal((await w.request('board.get')).rows[0].title,'点击后的一轮')
  }finally{await w.deactivate()}
})

test('主会话和 worker 都停在提示符时，仍在跑的后台子代理是唯一的在干项',async()=>{
  const now=Date.now()
  const row={...fixture.rows[2],sessionId:'work',owner:'home',subagents:[{id:'child',type:'',title:'审查',model:'',depth:1,startedAt:now,status:'working' as const}]}
  const sessions=[{id:'home',title:'Home',paneKey:'p'}]
  const main=createWorker({load:async()=>({rows:[row],sessions,observedAt:now,warnings:[]}),open:async()=>'terminal',openPanel:async()=>{}},{files:[],burstMs:0})
  const host=mockHost({results:{'statusBar.update':{ok:true}}}),worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  const bar=()=>host.callsOf('statusBar.update').at(-1) as {text:string}|undefined
  try{
    for(let i=0;i<100&&!bar();i++)await new Promise(r=>setTimeout(r,10))
    assert.equal(bar()?.text,'1 + 2 在干')
    const event={workspaceId:null,paneKey:'p',state:'working' as const,mainAgent:{state:'done' as const,stateStartedAt:now},receivedAt:now+1}
    await worker.emit('agent.status.changed',event)
    await worker.emit('agent.status.changed',{...event,paneKey:'w',sessionId:'work'})
    assert.equal(bar()?.text,'1 在干')
    const data=await worker.request('board.get')
    assert.equal(data.sessions?.[0].status,'idle')
    assert.equal(data.rows[0].status,'idle')
    await worker.emit('agent.status.changed',{...event,paneKey:'w',sessionId:'work',mainAgent:{state:'working',stateStartedAt:now+2},receivedAt:now+2})
    assert.equal(bar()?.text,'2 在干')
  }finally{await worker.deactivate()}
})
test('面板换了语言就重读并记住，下次启动先用它',async()=>{
  const other=language()==='zh'?'en-US':'zh-CN',word=other==='zh-CN'?'在干':'Working',loads:string[]=[]
  const source={load:async()=>{loads.push(t('在干'));return {rows:[],warnings:[],observedAt:Date.now()}},open:async()=>'terminal' as const,openPanel:async()=>{}}
  const start=async(storage:Record<string,any>)=>{const main=createWorker(source,{files:[]}),host=mockHost({results:{'statusBar.update':{ok:true}},storage});return {host,worker:await mountWorker({default:main.activate,deactivate:main.deactivate},{host})}}
  const until=async(ok:()=>boolean)=>{for(let i=0;i<200&&!ok();i++)await new Promise(r=>setTimeout(r,10));assert.ok(ok())}
  const system=language()
  try{
    const first=await start({})
    await until(()=>loads.length>0)
    await first.worker.request('board.locale',{locale:other} as never)
    await until(()=>loads.at(-1)===word)
    const count=loads.length;await first.worker.request('board.locale',{locale:other} as never)
    await new Promise(r=>setTimeout(r,60));assert.equal(loads.length,count);assert.equal(first.host.data().storage['board.locale'],other);await first.worker.deactivate()
    setLanguage(system);loads.length=0
    const second=await start({'board.locale':other})
    await until(()=>loads.length>0);assert.equal(loads[0],word)
    assert.ok(second.host.callsOf('statusBar.update').every(c=>JSON.stringify(c).includes(word)));await second.worker.deactivate()
  }finally{setLanguage(system)}
})
