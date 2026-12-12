import type { OrcaWorkerApi } from 'orca/worker'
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
