import { test,assert } from 'orca/testing'
import { mock } from 'node:test'
import { randomBytes } from 'node:crypto'
import { cacheGet,cacheSet,packedGet,packedSet,protectView } from './cache'
import { createWorker } from './worker'
import { createHistory } from './history-store'
import { HISTORY_KEY } from './history'
import { fixture } from './fixtures'
// 与 Orca 相同的限制：单键 256 KiB，带缩进的整个文件 5 MiB。
function orcaStore(limit=5*1024*1024){
  const values=new Map<string,unknown>(),writes:string[]=[]
  return {values,writes,
    get:async(key:string)=>(values.get(key)??null) as any,keys:async()=>[...values.keys()],delete:async(key:string)=>{values.delete(key)},
    set:async(key:string,value:unknown)=>{
      writes.push(key)
      if(Buffer.byteLength(JSON.stringify(value))>256*1024)throw new Error('value exceeds 262144 bytes')
      if(Buffer.byteLength(JSON.stringify({...Object.fromEntries(values),[key]:value},null,2))>limit)throw new Error('storage exceeds '+limit+' bytes')
      values.set(key,value)
    }}
}
const MiB=1024*1024,size=(store:{values:Map<string,unknown>},match=/^board\.(local|core)\./)=>Buffer.byteLength(JSON.stringify(Object.fromEntries([...store.values].filter(([k])=>match.test(k))),null,2))
const settle=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r))}
// 随机字节压缩后再转 base64，存下来约 bytes 大。
const noise=(bytes:number)=>JSON.stringify(randomBytes(Math.floor(bytes*3/4)).toString('base64'))
test('可重建的缓存合计按预算控制，超出时留着上次存的，快照照样存得进去',async()=>{
  const store=orcaStore()
  let saved=0;for(let i=0;i<20;i++)if(await packedSet(store,'board.local.v8.'+i,noise(200*1024)))saved++
  assert.ok(saved>5&&saved<20);assert.ok(size(store)<=3*MiB)
  await packedSet(store,'board.local.logs.v2',noise(50*1024))
  const before=store.values.get('board.local.v8.0');assert.equal(await packedSet(store,'board.local.v8.0',noise(250*1024)),false);assert.equal(store.values.get('board.local.v8.0'),before)
  // 变小的随时能存。
  assert.equal(await packedSet(store,'board.local.v8.0','"small"'),true);assert.equal((await packedGet(store,'board.local.v8.0'))?.value,'small')
  for(let i=0;i<4;i++)assert.equal(await cacheSet(store,'board.snapshot.v1:'+i,'x'.repeat(250*1024)),true)
})
test('预算算上没读过的旧键，同时写两个也不会一起越过',async()=>{
  const store=orcaStore()
  for(let i=0;i<11;i++)store.values.set('board.core.v1:old'+i,'gz:'+'x'.repeat(250*1024))
  const results=await Promise.all(['a','b','c','d','e'].map(host=>packedSet(store,'board.core.v1:'+host,noise(120*1024))))
  assert.equal(results.filter(Boolean).length,2);assert.ok(size(store)<=3*MiB)
  // 没写成的要把占的余量退回来。
  const failing=orcaStore(),set=failing.set;failing.set=async()=>{throw new Error('unavailable')}
  for(let i=0;i<11;i++)failing.values.set('board.core.v1:old'+i,'gz:'+'x'.repeat(250*1024))
  mock.timers.enable({apis:['setTimeout']})
  try{
    for(const host of ['a','b'])assert.equal(await packedSet(failing,'board.core.v1:'+host,noise(120*1024)),false)
    failing.set=set;assert.equal(await packedSet(failing,'board.core.v1:c',noise(120*1024)),true)
  }finally{mock.timers.reset()}
})
test('写满时快照和历史挤掉会话游标，再挤 Orca 详情；腾出的地方不再占回来，别的键不动',async()=>{
  const store=orcaStore(MiB);store.values.set('board.local.other','x')
  await packedSet(store,'board.core.v1',noise(100*1024));for(let i=0;i<4;i++)await packedSet(store,'board.local.v8.'+i,noise(200*1024))
  assert.equal(await cacheSet(store,'board.snapshot.v1',['x'.repeat(200*1024)]),true)
  assert.deepEqual([...store.values.keys()].sort(),['board.core.v1','board.local.other','board.local.v8.1','board.local.v8.2','board.local.v8.3','board.snapshot.v1'])
  assert.equal(await packedSet(store,'board.local.v8.0',noise(100*1024)),false)
  const done={...fixture.rows[0],id:'done',status:'done' as const,completedAt:Date.now()},history=createHistory(store,()=>assert.fail('历史没存进去'))
  await cacheSet(store,'board.snapshot.v1:all',['x'.repeat(200*1024)]);await history.remember([done])
  assert.ok(store.values.has('board.core.v1'));assert.ok(store.values.has('board.local.other'));assert.equal((store.values.get(HISTORY_KEY) as unknown[]).length,1)
})
test('可重建的都删完还写不进，才删没在看的配对主机的快照',async()=>{
  const store=orcaStore(MiB),shot=['x'.repeat(200*1024)]
  for(const key of ['board.snapshot.v1','board.snapshot.v1:all','board.snapshot.v1:old1','board.snapshot.v1:old2','board.snapshot.v1:viewing'])store.values.set(key,shot)
  await packedSet(store,'board.local.v8.0','"cursor"')
  // 读别的快照不会换掉正在看的那份。
  protectView(store,'board.snapshot.v1:viewing');await cacheGet(store,'board.snapshot.v1:old1')
  assert.equal(await cacheSet(store,HISTORY_KEY,['x'.repeat(150*1024)]),true)
  assert.deepEqual([...store.values.keys()].sort(),[HISTORY_KEY,'board.snapshot.v1','board.snapshot.v1:all','board.snapshot.v1:old2','board.snapshot.v1:viewing'])
})
test('写失败后隔 10 秒起、逐次加倍地重试，到点写最新值；单个键太大不去清别的缓存',async()=>{
  mock.timers.enable({apis:['setTimeout']})
  try{
    const store=orcaStore(),key='board.snapshot.v1';await packedSet(store,'board.local.v8.0','"kept"');store.writes.length=0
    for(let i=0;i<5;i++)assert.equal(await cacheSet(store,key,'x'.repeat(300*1024)),false)
    assert.equal(store.writes.length,1);assert.ok(store.values.has('board.local.v8.0'))
    const waits:number[]=[]
    for(let n=0;n<7;n++){let waited=0;const count:number=store.writes.length;while(store.writes.length===count){mock.timers.tick(10000);waited+=10;await settle()}waits.push(waited)}
    assert.deepEqual(waits,[10,20,40,80,160,300,300])
    assert.equal(await cacheSet(store,key,'small'),false);assert.equal(await cacheSet(store,key,'latest'),false)
    mock.timers.tick(300000);await settle();assert.equal(store.values.get(key),'latest')
    // 恢复后从头计时，也不再多写。
    const count=store.writes.length;mock.timers.tick(600000);await settle();assert.equal(store.writes.length,count);assert.equal(await cacheSet(store,key,'next'),true)
  }finally{mock.timers.reset()}
})
function mountWorker(store:object,rows:()=>object[],sessions?:()=>object[]){
  const handlers=new Map<string,()=>any>(),worker=createWorker({viewKey:()=>'all',load:async()=>({rows:rows(),sessions:sessions?.(),warnings:[],observedAt:Date.now()})} as any,{files:[]})
  worker.activate({storage:store,log:()=>{},host:{call:async()=>({})},panels:{handle:(name:string,fn:()=>any)=>handlers.set(name,fn),post:()=>{}},events:{on:()=>{}},commands:{register:()=>{}}} as any)
  return {worker,call:(name:string)=>handlers.get(name)!()}
}
test('快照和历史各失败一次，恢复后又有新完成的，重启首屏和历史都不缺',async()=>{
  const store=orcaStore(),set=store.set,now=Date.now(),key='board.snapshot.v1:all'
  const working={...fixture.rows[0],id:'a',host:undefined,status:'working' as const,completedAt:undefined},done=(id:string)=>({...working,id,status:'done' as const,completedAt:now})
  store.values.set(key,JSON.parse(JSON.stringify({updatedAt:now,rows:[working],warnings:[]})))
  let rows=[done('a')]
  const mount=()=>mountWorker(store,()=>rows)
  mock.timers.enable({apis:['setTimeout']})
  try{
    store.set=async()=>{throw new Error('busy')}
    const first=mount();await first.call('board.refresh');await settle()
    store.set=set;rows=[...rows,done('b')];await first.call('board.refresh');await settle()
    first.worker.deactivate();mock.timers.tick(10000);await settle()
    const second=mount();await settle()
    assert.deepEqual(second.call('board.get').rows.map((r:{id:string;status:string})=>[r.id,r.status]).sort(),[['a','done'],['b','done']]);second.worker.deactivate()
    assert.deepEqual((store.values.get(HISTORY_KEY) as {id:string}[]).map(r=>r.id).sort(),['a','b'])
  }finally{mock.timers.reset()}
})
test('快照没存进去、又变回上次存过的样子时，补写的是现在的',async()=>{
  const store=orcaStore(),set=store.set,key='board.snapshot.v1:all',row={...fixture.rows[0],id:'a',host:undefined,status:'working' as const,completedAt:undefined}
  let rows:object[]=[row]
  mock.timers.enable({apis:['setTimeout']})
  try{
    const {worker,call}=mountWorker(store,()=>rows);await call('board.refresh');await settle()
    store.set=async()=>{throw new Error('busy')};rows=[row,{...row,id:'b'}];await call('board.refresh');await settle()
    rows=[row];await call('board.refresh');await settle()
    store.set=set;mock.timers.tick(10000);await settle();worker.deactivate()
    assert.deepEqual((store.values.get(key) as {rows:{id:string}[]}).rows.map(r=>r.id),['a'])
  }finally{mock.timers.reset()}
})

test('worker 用内存里的数据切到某台主机后，存满时留着这台的快照',async()=>{
  const store=orcaStore(MiB),shot=['x'.repeat(200*1024)],handlers=new Map<string,(input?:unknown)=>any>();let key='all'
  const result=()=>({rows:[],warnings:[],observedAt:Date.now()})
  const worker=createWorker({viewKey:()=>key,current:result,load:async()=>result(),setMode:()=>{key='seen';return true}} as any,{files:[]})
  worker.activate({storage:store,log:()=>{},host:{call:async()=>({})},panels:{handle:(name:string,fn:()=>any)=>handlers.set(name,fn),post:()=>{}},events:{on:()=>{}},commands:{register:()=>{}}} as any)
  try{
    await handlers.get('board.refresh')!();await handlers.get('board.host')!({mode:'follow'});await settle()
    for(const id of ['a','seen','old1','old2','old3'])store.values.set('board.snapshot.v1:'+id,shot)
    await cacheGet(store,'board.snapshot.v1:a');await cacheSet(store,HISTORY_KEY,['x'.repeat(150*1024)])
    assert.ok(store.values.has('board.snapshot.v1:seen'));assert.equal(store.values.has('board.snapshot.v1:a'),false)
  }finally{worker.deactivate()}
})
test('等你定的问题答完马上存，不等五分钟；重启首屏不再写等你回复',async()=>{
  const store=orcaStore(),row={...fixture.rows[0],id:'a',owner:'chat',host:undefined,status:'working' as const,completedAt:undefined};let asks=true
  const mount=()=>mountWorker(store,()=>[row],()=>[{id:'chat',title:'Bot · 聊天',...asks&&{asks}}])
  const first=mount();await first.call('board.refresh');await settle();assert.equal(first.call('board.get').sessions[0].asks,true)
  asks=false;await first.call('board.refresh');await settle();first.worker.deactivate()
  assert.equal((store.values.get('board.snapshot.v1:all') as {sessions:{asks?:boolean}[]}).sessions[0].asks,undefined)
})
