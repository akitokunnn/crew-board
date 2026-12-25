import type { OrcaWorkerApi } from 'orca/worker'
import { gunzipSync,gzipSync } from 'node:zlib'
export {SNAPSHOT_KEY} from './cache-key'
export const CORE_KEY='board.core.v1'
export type CacheStore=Pick<OrcaWorkerApi['storage'],'get'|'set'> & Partial<Pick<OrcaWorkerApi['storage'],'keys'|'delete'>>
export const cleanJson=(value:unknown)=>JSON.parse(JSON.stringify(value))
export async function cacheGet<T>(store:CacheStore,key:string):Promise<T|undefined>{
  try{return (await store.get(key)) as T??undefined}catch{return undefined}
}
// Orca 把整个插件的 storage 存成一个带缩进的 JSON：单键上限 256 KiB，总上限 5 MiB，超了只是写不进去；每写一个键都重写整个文件。
// 会话游标（board.local.*）和 Orca 详情（board.core.*）丢了能重读，合计最多占 3 MiB，剩下的留给首屏快照和历史。
const REBUILDABLE_BYTES=3*1024*1024,RETRY=5*60000
const rebuildable=(key:string)=>/^board\.(local|core)\./.test(key)
const isFull=(e:unknown)=>/storage exceeds/i.test(String(e))
/** sizes 是已知的可重建缓存各占多少；retryAt 是写失败的键下次可以再试的时间。 */
type Room={sizes:Map<string,number>;budget:number;retryAt:Map<string,number>}
const rooms=new WeakMap<CacheStore,Room>()
function roomOf(store:CacheStore){
  let room=rooms.get(store);if(!room)rooms.set(store,room={sizes:new Map(),budget:REBUILDABLE_BYTES,retryAt:new Map()})
  return room
}
const used=(room:Room)=>[...room.sizes.values()].reduce((a,b)=>a+b,0)
export async function cacheSet(store:CacheStore,key:string,value:unknown){
  const room=roomOf(store);if(Date.now()<(room.retryAt.get(key)??0))return false
  const data=cleanJson(value),write=()=>store.set(key,data).then(()=>undefined,e=>e??new Error('write failed'))
  let failed=await write()
  if(isFull(failed)&&!rebuildable(key)&&store.keys&&store.delete){
    // 从能重建的里一个个腾，先会话游标后 Orca 详情；腾出的地方这次运行里不再占回来，免得两边来回挤。
    for(const old of (await store.keys().catch(()=>[])).filter(rebuildable).sort().reverse()){
      await store.delete(old).catch(()=>{});room.sizes.delete(old);room.budget=Math.min(room.budget,used(room))
      failed=await write();if(!isFull(failed))break
    }
  }
  if(failed===undefined){room.retryAt.delete(key);return true}
  room.retryAt.set(key,Date.now()+RETRY);return false
}
// 只有 worker 读的大块缓存压缩后存。
const PACKED='gz:'
export async function packedGet<T>(store:CacheStore,key:string):Promise<{value:T;packed:boolean}|undefined>{
  const raw=await cacheGet<unknown>(store,key);if(raw===undefined)return
  roomOf(store).sizes.set(key,typeof raw==='string'?raw.length:JSON.stringify(raw).length)
  if(typeof raw!=='string'||!raw.startsWith(PACKED))return {value:raw as T,packed:false}
  try{return {value:JSON.parse(gunzipSync(Buffer.from(raw.slice(PACKED.length),'base64')).toString('utf8')) as T,packed:true}}catch{return undefined}
}
export async function packedSet(store:CacheStore,key:string,json:string){
  const room=roomOf(store),packed=PACKED+gzipSync(json).toString('base64'),before=room.sizes.get(key)??0
  // 超出预算就留着上次存的：重启后从旧位置接着读，只是多读一点。
  if(packed.length>before&&used(room)-before+packed.length>room.budget)return false
  if(!await cacheSet(store,key,packed))return false
  room.sizes.set(key,packed.length);return true
}
