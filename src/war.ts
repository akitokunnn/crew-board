import type { BoardRow, War } from './protocol'

// Crew-War 的 war 标记：war-room 开局时领头写进 war.md，并原样放在这个 war 每份任务书的第一行。
// 只认整行、固定格式的 `War: <YYYYMMDD>-<HHMM>-<slug> <名字>`，不按名字或目录猜。
// 领头在回复里说这行时可能加了 Markdown 的引用、列表、加粗或代码标记，只容许这些包在行首行尾；
// Windows 写的文件开头可能有 BOM。
const LINE=/^[\uFEFF \t>*`_-]*War: (\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*) +(.*?[^\s`*_])[\s`*_]*$/m
export function warOf(text:string):War|undefined{
  const m=text.match(LINE);if(m)return {id:m[1],name:m[2]}
}
export type WarGroup={war:War;rows:BoardRow[];active:boolean}
// 领头排第一；war 里还有没完成的成员（或只有领头、尚未派人）就算进行中。
export function warGroups(rows:BoardRow[]):WarGroup[]{
  const groups=new Map<string,WarGroup>()
  for(const row of rows)if(row.war){const g=groups.get(row.war.id)??{war:row.war,rows:[],active:false};g.rows.push(row);groups.set(row.war.id,g)}
  return [...groups.values()].map(g=>{
    const members=g.rows.filter(r=>!r.lead),rows=[...g.rows.filter(r=>r.lead),...members]
    return {...g,rows,active:!members.length||members.some(r=>r.status!=='done')}
  })
}
