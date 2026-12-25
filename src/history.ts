import { running, type BoardRow, type Snapshot } from './protocol'
import { warGroups, type WarGroup } from './war'

export const HISTORY_KEY='board.history.v1'
export const HISTORY_LIMIT=200
export const rowKey=(row:Pick<BoardRow,'id'|'host'>)=>JSON.stringify([row.host,row.id])

// 按查看者本地日历换日。夏令时切换日不一定有 24 小时。
export function dayStart(time:number,offset=0){
  const d=new Date(time)
  return new Date(d.getFullYear(),d.getMonth(),d.getDate()+offset).getTime()
}
export const firstDay=(now:number)=>dayStart(now,-6)
export function dateLabel(time:number){
  const d=new Date(time),two=(n:number)=>String(n).padStart(2,'0')
  return `${d.getFullYear()}-${two(d.getMonth()+1)}-${two(d.getDate())}`
}

export function historyInView(rows:BoardRow[],data:Snapshot,now:number){
  const start=firstDay(now)
  return rows.filter(r=>r.completedAt&&r.completedAt>=start&&(data.host?.mode==='all'
    ? !r.host||Object.hasOwn(data.host.names??{},r.host)
    : (r.host??'')===(data.scope??'')))
}

export type Finished={at:number;row:BoardRow;room?:WarGroup}
// 首屏的行优先。复活的派活、仍在进行的 War Room 不在已完成里重复出现。
export function finishedItems(rows:BoardRow[],history:BoardRow[]):Finished[]{
  const merged=new Map(history.map(r=>[rowKey(r),r]))
  for(const row of rows){
    const key=rowKey(row)
    // 只是上次看到的行，不能盖掉后来记下的完成。
    if(row.status==='last-seen'&&merged.has(key))continue
    const savedPath=!row.host&&row.status==='done'&&!row.reportPath&&merged.get(key)?.reportPath
    merged.set(key,savedPath?{...row,reportPath:savedPath}:row)
  }
  const all=[...merged.values()]
  const items:Finished[]=all.filter(r=>!r.war&&!running(r)&&r.completedAt).map(row=>({at:row.completedAt!,row}))
  for(const room of warGroups(all))if(!room.active){
    const at=Math.max(...room.rows.map(r=>r.completedAt??0))
    if(at)items.push({at,row:room.rows[0],room})
  }
  return items.sort((a,b)=>b.at-a.at).slice(0,HISTORY_LIMIT)
}
export function inPeriod(items:Finished[],period:string,now:number){
  const today=dayStart(now)
  const start=period==='week'?dayStart(now,-((new Date(now).getDay()+6)%7)):period==='today'?today:Number(period)
  const end=dayStart(period==='week'?today:start,1)
  return items.filter(x=>x.at>=start&&x.at<end)
}
