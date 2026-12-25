import { firstDay, HISTORY_KEY, HISTORY_LIMIT, rowKey } from './history'
import { running, type BoardRow } from './protocol'
import { cacheSet,type CacheStore } from './cache'

// Orca 单键上限 256 KiB。单独保存，不占 board.changed 的推送额度。
export const HISTORY_BYTES=192*1024
export function updateHistory(previous:BoardRow[],current:BoardRow[],now:number){
  const start=firstDay(now)
  const index=new Map(previous.filter(r=>r.completedAt&&r.completedAt>=start).map(r=>[rowKey(r),r]))
  for(const r of current){
    const key=rowKey(r)
    // 旧数据不是重新开工的证据，只有新读到的才能把完成记录移出去。
    if(r.status==='last-seen'||r.subagents?.some(s=>s.status==='last-seen'))continue
    if(running(r)){index.delete(key);continue}
    if(!r.completedAt||r.completedAt<start)continue
    const old=index.get(key)
    const report=r.report?{subject:r.report.subject,url:r.report.url}:old?.report
    index.set(key,{id:r.id,host:r.host,title:r.title,agent:r.agent,model:r.model,effort:r.effort,speed:r.speed,
      startedAt:r.startedAt,completedAt:r.completedAt,durationKnown:r.durationKnown,at:r.completedAt,progressAt:r.completedAt,
      status:'done' as const,outcome:r.outcome,takenOverBy:r.takenOverBy,tokens:r.tokens??old?.tokens,note:'',
      workspace:r.workspace,workspaceId:r.workspaceId,branch:r.branch,chat:r.chat,chatId:r.chatId,war:r.war,unsettled:r.unsettled,lead:r.lead,group:r.group,
      subagents:r.subagents,report,reportPath:r.host?undefined:r.reportPath??old?.reportPath})
  }
  const rows:BoardRow[]=[]
  let bytes=2
  for(const row of [...index.values()].sort((a,b)=>b.completedAt!-a.completedAt!)){
    const size=Buffer.byteLength(JSON.stringify(row))+1
    if(bytes+size>HISTORY_BYTES)continue
    rows.push(row);bytes+=size
    if(rows.length===HISTORY_LIMIT)break
  }
  return rows
}

// 各主机共用一个历史键；慢主机补推与本机刷新按到达顺序合并。
export function createHistory(store:CacheStore,log:(message:string)=>void){
  let rows:BoardRow[]|undefined,queue=Promise.resolve()
  return {
    remember(current:BoardRow[]){
      queue=queue.then(async()=>{
        rows??=(await store.get(HISTORY_KEY) as BoardRow[]|null)??[]
        const next=updateHistory(rows,current,Date.now())
        if(JSON.stringify(next)===JSON.stringify(rows))return
        // 没存进去的由 cacheSet 到点补写，内存里先用新的。
        rows=next
        if(!await cacheSet(store,HISTORY_KEY,next))throw new Error('not saved')
      }).catch(()=>log('[crew] Could not read or save completed tasks'))
      return queue
    },
    /** 读过存盘之后才有内容。 */
    finished:(r:BoardRow)=>!!rows?.some(h=>h.id===r.id&&h.host===r.host),
    async find(id:string,host?:string){
      await queue
      return rows?.find(r=>r.id===id&&r.host===host)
    }
  }
}
