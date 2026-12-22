import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { fixture } from './fixtures'
import { createWorker } from './worker'
import { dayStart, finishedItems, HISTORY_KEY, HISTORY_LIMIT, historyInView, inPeriod } from './history'
import { createHistory, HISTORY_BYTES, updateHistory } from './history-store'
import { counts, type BoardRow } from './protocol'

const now=new Date(2026,11,23,9).getTime()
const done=(id:string,completedAt:number):BoardRow=>({...fixture.rows[4],id,startedAt:completedAt-60000,completedAt,at:completedAt})

test('本地日历今天、本周和上周，跨年、周一零点和电脑关机后再打开都按完成时间算',()=>{
  const monday=new Date(2027,0,4).getTime(),sun=done('sun',monday-1),mon=done('mon',monday),tue=done('tue',dayStart(monday,1))
  const list=finishedItems([sun,mon,tue],[])
  assert.deepEqual(inPeriod(list,'today',monday).map(i=>i.row.id),['mon'])
  assert.deepEqual(inPeriod(list,'week',monday).map(i=>i.row.id),['mon'])
  assert.deepEqual(inPeriod(list,'week',tue.at).map(i=>i.row.id),['tue','mon'])
  assert.deepEqual(inPeriod(list,String(dayStart(monday,-1)),tue.at).map(i=>i.row.id),['sun'])
  const fresh=done('fresh',dayStart(now,-6)),expired=done('expired',fresh.at-1)
  assert.deepEqual(updateHistory([fresh,expired],[],now).map(r=>r.id),['fresh'])
  assert.equal(updateHistory([fresh],[],dayStart(now,8)).length,0)
})
test('空闲和带活动子代理的父行不结算，失败和停止算结束，恢复工作后移出历史',()=>{
  const idle={...done('idle',now),status:'idle' as const}
  const child={id:'sub',title:'检查',model:'',type:'',status:'working' as const,startedAt:now,depth:1}
  const rows=updateHistory([],[
    idle,{...done('pending',now),subagents:[child]},
    {...done('fail',now),outcome:'failed'},{...done('stop',now-1),outcome:'aborted'}
  ],now)
  assert.deepEqual(rows.map(r=>r.outcome),['failed','aborted'])
  assert.deepEqual(counts(rows),{working:0,stuck:0})
  const again={...idle,id:'fail',status:'working' as const}
  assert.deepEqual(updateHistory(rows,[again],now).map(r=>r.id),['stop'])
  assert.deepEqual(finishedItems([again],rows).map(i=>i.row.id),['stop'])
})
test('跨主机同 ID 区分，反复切换视图与补推不会重复。保留用时、tokens 和报告链接，丢掉报告正文',()=>{
  const local={...done('same',now),reportPath:'C:/demo/report.md',report:{subject:'结果',url:'https://example.org/report',body:'私有正文'}}
  const remote={...local,host:'r'}
  const saved=updateHistory(updateHistory([],[local],now),[remote,local],now)
  assert.equal(saved.length,2)
  assert.equal(JSON.stringify(saved).includes('私有正文'),false)
  assert.equal(saved[0].report?.url,local.report.url)
  assert.equal(saved[0].tokens,local.tokens)
  assert.equal(saved[0].completedAt!-saved[0].startedAt,60000)
  assert.equal(saved[1].reportPath,undefined)
  assert.equal(finishedItems([{...local,reportPath:undefined}],saved)[0].row.reportPath,local.reportPath)
  const snapshot={rows:[],updatedAt:now}
  assert.deepEqual(historyInView(saved,snapshot,now).map(r=>r.host),[undefined])
  assert.deepEqual(historyInView(saved,{...snapshot,scope:'r'},now).map(r=>r.host),['r'])
  const all=historyInView(saved,{...snapshot,host:{mode:'all',names:{r:'Studio'}}},now)
  assert.equal(finishedItems([local],all).length,2)
})
test('历史先留最新任务，同时限制条数和 UTF-8 字节',()=>{
  const rows=Array.from({length:HISTORY_LIMIT+10},(_,i)=>done(String(i),now-i))
  const kept=updateHistory([],rows.reverse(),now)
  assert.equal(kept.length,HISTORY_LIMIT)
  assert.equal(kept[0].id,'0')
  const large=updateHistory([],rows.map(r=>({...r,title:'长标题'.repeat(200)})),now)
  assert.ok(large.length>0&&large.length<HISTORY_LIMIT)
  assert.ok(Buffer.byteLength(JSON.stringify(large))<=HISTORY_BYTES)
})
test('并发写入按顺序保存，重复观察不重写，重启恢复不影响首屏',async()=>{
  let saved:BoardRow[]|undefined,writes=0
  const store={get:async()=>saved?JSON.parse(JSON.stringify(saved)):null,set:async(_key:string,value:unknown)=>{saved=value as BoardRow[];writes++}}
  const history=createHistory(store,()=>assert.fail('存储失败')),a=done('a',Date.now()),b=done('b',Date.now())
  await Promise.all([history.remember([a]),history.remember([b]),history.remember([a,b])])
  assert.equal(writes,2)
  assert.equal(saved?.length,2)
  const restored=createHistory(store,()=>assert.fail('恢复失败'))
  await restored.remember([])
  assert.equal((await restored.find('b'))?.title,b.title)
  assert.equal(writes,2)
})
test('历史报告只能按主机和 ID 读取，文件后来被删除时不再打开编辑器',async()=>{
  const row={...done('archived',Date.now()-86400000),reportPath:'C:/missing/history-report-does-not-exist.md'}
  const remote={...row,host:'other',reportPath:undefined,report:{subject:'远程结果'}}
  const host=mockHost({storage:{[HISTORY_KEY]:JSON.parse(JSON.stringify([row,remote]))},results:{'statusBar.update':{ok:true}}})
  let opened=false
  const main=createWorker({load:async()=>({rows:[],warnings:[],observedAt:Date.now()}),open:async()=>'workspace',openPanel:async()=>{},openReport:async()=>{opened=true}},{files:[]})
  const worker=await mountWorker({default:main.activate,deactivate:main.deactivate},{host})
  try{
    assert.equal((await worker.request('board.get')).rows.length,0)
    assert.equal((await worker.request('board.report',{id:row.id})).error,'报告文件已移动或删除')
    assert.equal((await worker.request('board.report',{id:row.id,host:'other'})).subject,'远程结果')
    assert.equal(opened,false)
  }finally{await worker.deactivate()}
})
