import { running, type BoardRow, type War } from './protocol'

// Crew-War 的 war 标记：war-room 开局时领头写进 war.md，并原样放在这个 war 每份任务书的第一行。
// 只认整行、固定格式的 `War: <YYYYMMDD>-<HHMM>-<slug> <名字>`，不按名字或目录猜。
// 领头在回复里说这行时可能加了 Markdown 的引用、列表、加粗或代码标记，只容许这些包在行首行尾；
// Windows 写的文件开头可能有 BOM。
const LINE=/^[\uFEFF \t>*`_-]*War: (\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*) +(.*?[^\s`*_])[\s`*_]*$/m
export function warOf(text:string):War|undefined{
  const m=text.match(LINE);if(m)return {id:m[1],name:m[2]}
}
// 没起名的 Codex 会话用首条输入（多是任务书）当标题：Orca 派活只看 TASK 之后，取第一个 Markdown 标题，没有就取第一行；
// 带 war 标记时前面加 war 名。和 Crew-War 的 run_codex.py 给会话起的名字一致。
export const TITLE_LIMIT=50
export function inputTitle(text:string):string|undefined{
  const body=text.split('=== TASK ===').at(-1)!,war=warOf(body),rest=war?body.replace(LINE,''):body
  const head=rest.match(/^#+\s+(.+?)\s*$/m)?.[1]??rest.split(/\r?\n/).map(l=>l.trim()).find(Boolean)
  if(!head)return
  const title=war?`${war.name} · ${head}`:head
  return title.length<=TITLE_LIMIT?title:title.slice(0,TITLE_LIMIT-1)+'…'
}
// 撤下的未结束成员里，还没见到结束的有几个。
export const unsettledCount=(rows:BoardRow[])=>{
  const ended=new Set(rows.filter(r=>!running(r)).map(r=>r.id))
  return new Set(rows.flatMap(r=>r.unsettled??[]).filter(id=>!ended.has(id))).size
}
export type WarGroup={war:War;rows:BoardRow[];active:boolean}
// 领头排第一；war 里还有没完成的成员（或只有领头、尚未派人）就算进行中。
export function warGroups(rows:BoardRow[]):WarGroup[]{
  const groups=new Map<string,WarGroup>()
  for(const row of rows)if(row.war){const g=groups.get(row.war.id)??{war:row.war,rows:[],active:false};g.rows.push(row);groups.set(row.war.id,g)}
  return [...groups.values()].map(g=>{
    const members=g.rows.filter(r=>!r.lead),rows=[...g.rows.filter(r=>r.lead),...members]
    return {...g,rows,active:!members.length||members.some(running)||unsettledCount(rows)>0}
  })
}
