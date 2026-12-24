import type { OrcaWorkerApi } from 'orca/worker'
import { gunzipSync,gzipSync } from 'node:zlib'
export {SNAPSHOT_KEY} from './cache-key'
export const CORE_KEY='board.core.v1'
export type CacheStore=Pick<OrcaWorkerApi['storage'],'get'|'set'> & Partial<Pick<OrcaWorkerApi['storage'],'keys'|'delete'>>
export const cleanJson=(value:unknown)=>JSON.parse(JSON.stringify(value))
export async function cacheGet<T>(store:CacheStore,key:string):Promise<T|undefined>{
  try{return (await store.get(key)) as T??undefined}catch{return undefined}
}
export async function cacheSet(store:CacheStore,key:string,value:unknown){
  try{await store.set(key,cleanJson(value));return true}catch{return false}
}
// Orca 把整个插件的 storage 存成一个带缩进的 JSON，总上限 5 MiB；只有 worker 读的大块缓存压缩后存，不然写满后连首屏快照都存不进去。
const PACKED='gz:'
export async function packedGet<T>(store:CacheStore,key:string):Promise<{value:T;packed:boolean}|undefined>{
  const raw=await cacheGet<unknown>(store,key);if(raw===undefined)return
  if(typeof raw!=='string'||!raw.startsWith(PACKED))return {value:raw as T,packed:false}
  try{return {value:JSON.parse(gunzipSync(Buffer.from(raw.slice(PACKED.length),'base64')).toString('utf8')) as T,packed:true}}catch{return undefined}
}
export const packedSet=(store:CacheStore,key:string,json:string)=>cacheSet(store,key,PACKED+gzipSync(json).toString('base64'))
