import type { OrcaWorkerApi } from 'orca/worker'
import { gunzipSync,gzipSync } from 'node:zlib'
import { ALL_SNAPSHOT_KEY,SNAPSHOT_KEY } from './cache-key'
export {SNAPSHOT_KEY}
export const CORE_KEY='board.core.v1'
export type CacheStore=Pick<OrcaWorkerApi['storage'],'get'|'set'> & Partial<Pick<OrcaWorkerApi['storage'],'keys'|'delete'>>
export const cleanJson=(value:unknown)=>JSON.parse(JSON.stringify(value))
// Orca 把整个插件的 storage 存成一个带缩进的 JSON：单键上限 256 KiB，总上限 5 MiB，超了只是写不进去；每写一个键都重写整个文件。
// 下面几类丢了能重读，按估算合计控制在 3 MiB 左右，剩下的留给首屏快照和历史。写满时也按这个顺序删：先会话游标，后 Orca 详情。
const REBUILDABLE=['board.local.v7.','board.local.v8.','board.local.logs.v2',CORE_KEY],BUDGET=3*1024*1024
const RETRY_MIN=10000,RETRY_MAX=5*60000
const rebuildable=(key:string)=>REBUILDABLE.some(prefix=>key.startsWith(prefix))
const isFull=(e:unknown)=>/storage exceeds/i.test(String(e))
const sizeOf=(key:string,value:unknown)=>Buffer.byteLength(JSON.stringify({[key]:value},null,2))
/** 正在写或等着重试的键。data 总是最新值；replaces 是写成功后要删掉的旧键。 */
type Slot={data:any;replaces?:string;wait:number;run?:Promise<boolean>}
/** sizes 是可重建缓存各占多少（含正在写的）；view 是当前视图的快照键。 */
type Room={sizes:Map<string,number>;budget:number;slots:Map<string,Slot>;view?:string;listed?:Promise<void>}
const rooms=new WeakMap<CacheStore,Room>()
function roomOf(store:CacheStore){
  let room=rooms.get(store);if(!room)rooms.set(store,room={sizes:new Map(),budget:BUDGET,slots:new Map()})
  return room
}
const used=(room:Room)=>[...room.sizes.values()].reduce((a,b)=>a+b,0)
// 上次运行留下的、已解除配对的主机的键也占地方，第一次写之前全部登记。
const register=(store:CacheStore,room:Room)=>room.listed??=(async()=>{
  for(const key of await store.keys?.().catch(()=>[])??[])if(rebuildable(key)&&!room.sizes.has(key)){
    const raw=await cacheGet(store,key);if(raw!==undefined)room.sizes.set(key,sizeOf(key,raw))
  }
})()
export async function cacheGet<T>(store:CacheStore,key:string):Promise<T|undefined>{
  try{return (await store.get(key)) as T??undefined}catch{return undefined}
}
/** 存满时不删这份快照。只由 worker 在启动和切换视图时设，读写别的快照不影响它。 */
export const protectView=(store:CacheStore,key:string)=>{roomOf(store).view=key}
export async function cacheDelete(store:CacheStore,key:string){
  roomOf(store).sizes.delete(key);await store.delete?.(key).catch(()=>{})
}
async function attempt(store:CacheStore,room:Room,key:string,{data,replaces}:Slot):Promise<'saved'|'failed'|'over'>{
  const write=async()=>{try{await store.set(key,data)}catch(e){return e??new Error('write failed')}}
  if(rebuildable(key)){
    await register(store,room)
    const size=sizeOf(key,data),before=room.sizes.get(key)??0,replaced=replaces&&room.sizes.get(replaces)||0
    // 超出预算就留着上次存的：重启后从旧位置接着读，只是多读一点。
    if(size>before+replaced&&used(room)-before-replaced+size>room.budget)return 'over'
    // 写之前先占好余量，同时写的别的键才看得到。
    room.sizes.set(key,Math.max(size,before))
    const failed=await write()!==undefined
    if(!failed)room.sizes.set(key,size);else if(before)room.sizes.set(key,before);else room.sizes.delete(key)
    return failed?'failed':'saved'
  }
  let failed=await write()
  if(isFull(failed)&&store.keys&&store.delete){
    await register(store,room)
    const keys=await store.keys().catch(()=>[])
    // 最后才删没在看的配对主机的快照；全部主机和本机的首屏要用，不删。
    const hosts=keys.filter(k=>k.startsWith(SNAPSHOT_KEY+':')&&![ALL_SNAPSHOT_KEY,room.view,key].includes(k))
    for(const old of [...REBUILDABLE.flatMap(prefix=>keys.filter(k=>k.startsWith(prefix))),...hosts]){
      await cacheDelete(store,old)
      // 腾出的地方这次运行里不再占回来，免得两边来回挤。
      room.budget=Math.min(room.budget,used(room))
      failed=await write();if(!isFull(failed))break
    }
  }
  return failed===undefined?'saved':'failed'
}
async function flush(store:CacheStore,room:Room,key:string,slot:Slot):Promise<boolean>{
  for(;;){
    const {data}=slot,result=await attempt(store,room,key,slot)
    if(result==='failed'){
      slot.run=undefined
      setTimeout(()=>{slot.run=flush(store,room,key,slot)},slot.wait).unref?.()
      slot.wait=Math.min(slot.wait*2,RETRY_MAX);return false
    }
    if(slot.data!==data)continue
    room.slots.delete(key)
    if(result==='saved'&&slot.replaces&&room.sizes.has(slot.replaces))await cacheDelete(store,slot.replaces)
    return result==='saved'
  }
}
// 写失败后隔 10 秒重试，再失败就加倍，最长 5 分钟；其间再来的值只换成最新的，到点一起补写。返回 false 表示这次还没存进去。
export async function cacheSet(store:CacheStore,key:string,value:unknown,replaces?:string){
  const room=roomOf(store),data=cleanJson(value),waiting=room.slots.get(key)
  if(waiting){waiting.data=data;return waiting.run??false}
  const slot:Slot={data,replaces,wait:RETRY_MIN};room.slots.set(key,slot)
  return slot.run=flush(store,room,key,slot)
}
// 只有 worker 读的大块缓存压缩后存。
const PACKED='gz:'
export async function packedGet<T>(store:CacheStore,key:string):Promise<{value:T;packed:boolean}|undefined>{
  const raw=await cacheGet<unknown>(store,key);if(raw===undefined)return
  roomOf(store).sizes.set(key,sizeOf(key,raw))
  if(typeof raw!=='string'||!raw.startsWith(PACKED))return {value:raw as T,packed:false}
  try{return {value:JSON.parse(gunzipSync(Buffer.from(raw.slice(PACKED.length),'base64')).toString('utf8')) as T,packed:true}}catch{return undefined}
}
export const packedSet=(store:CacheStore,key:string,json:string,replaces?:string)=>cacheSet(store,key,PACKED+gzipSync(json).toString('base64'),replaces)
