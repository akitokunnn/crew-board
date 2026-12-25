import { test,assert } from 'orca/testing'
import { randomBytes } from 'node:crypto'
import { cacheSet,packedGet,packedSet } from './cache'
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
// 随机字节压缩后再转 base64，存下来约 bytes 大。
const noise=(bytes:number)=>JSON.stringify(randomBytes(Math.floor(bytes*3/4)).toString('base64'))
test('可重建的缓存合计不超过预算，超出时留着上次存的，快照照样存得进去',async()=>{
  const store=orcaStore()
  let saved=0;for(let i=0;i<20;i++)if(await packedSet(store,'board.local.v7.'+i,noise(200*1024)))saved++
  const total=()=>[...store.values.values()].reduce<number>((a,v)=>a+String(v).length,0)
  assert.ok(saved>5&&saved<20);assert.ok(total()<=3*1024*1024)
  const before=store.values.get('board.local.v7.0');assert.equal(await packedSet(store,'board.local.v7.0',noise(330*1024)),false);assert.equal(store.values.get('board.local.v7.0'),before)
  // 变小的随时能存。
  assert.equal(await packedSet(store,'board.local.v7.0','"small"'),true);assert.equal((await packedGet(store,'board.local.v7.0'))?.value,'small')
  for(let i=0;i<4;i++)assert.equal(await cacheSet(store,'board.snapshot.v1:'+i,'x'.repeat(250*1024)),true)
})
test('写满时快照和历史挤掉会话游标，再挤 Orca 详情；腾出的地方不再占回来',async()=>{
  const store=orcaStore(1024*1024)
  await packedSet(store,'board.core.v1',noise(100*1024));for(let i=0;i<4;i++)await packedSet(store,'board.local.v7.'+i,noise(200*1024))
  assert.equal(await cacheSet(store,'board.snapshot.v1',['x'.repeat(200*1024)]),true)
  assert.deepEqual([...store.values.keys()].sort(),['board.core.v1','board.local.v7.0','board.local.v7.1','board.local.v7.2','board.snapshot.v1'])
  assert.equal(await packedSet(store,'board.local.v7.3',noise(100*1024)),false)
  const done={...fixture.rows[0],id:'done',status:'done' as const,completedAt:Date.now()},history=createHistory(store,()=>assert.fail('历史没存进去'))
  await cacheSet(store,'board.snapshot.v1:all',['x'.repeat(200*1024)]);await history.remember([done])
  assert.ok(store.values.has('board.core.v1'));assert.ok(store.values.has('board.snapshot.v1:all'));assert.equal((store.values.get(HISTORY_KEY) as unknown[]).length,1)
})
test('一直写不进去时隔几分钟才再试，也不因单个键太大去清别的缓存',async()=>{
  const store=orcaStore(),big='x'.repeat(300*1024)
  await packedSet(store,'board.local.v7.0','"kept"');store.writes.length=0
  for(let i=0;i<5;i++)assert.equal(await cacheSet(store,'board.snapshot.v1',big),false)
  assert.equal(store.writes.length,1);assert.ok(store.values.has('board.local.v7.0'))
  let writes=0,logged=0;const broken={get:async()=>null as any,set:async()=>{writes++;throw new Error('unavailable')}}
  const history=createHistory(broken,()=>{logged++})
  for(const id of ['a','b','c'])await history.remember([{...fixture.rows[0],id,status:'done',completedAt:Date.now()}])
  assert.equal(writes,1);assert.equal(logged,1);assert.ok(await history.find('a'));assert.ok(await history.find('c'))
})
