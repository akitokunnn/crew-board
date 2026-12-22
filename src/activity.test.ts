import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { applyChildStates, createActivityReader, localChildStates, paneState, remoteChildren } from './activity'
import type { cli } from './cli'
import { createSource, mergeRow } from './data'
import { counts, mainWorking, visibleRows } from './protocol'

const now=Date.now(),old=now-22*3600000
const bot={id:'b',name:'Pico'}
const work={id:'w',dispatchId:'d',title:'样例',state:'working',idle:true,agent:'claude',startedAt:old}
const idle={...mergeRow(bot,work),sessionId:'worker'}
const pane={orcaSessionId:'worker',state:'working',updatedAt:old,mainAgent:{state:'done'},subagentObservation:'live'}
const agent={id:'a',kind:'agent',providerId:'thread',state:'working',membership:'live',description:'对比构建结果',firstObservedAt:old+1}
const mock={storage:{get:async()=>null,set:async()=>{}},host:{call:async()=>({workspaces:[]})}} as unknown as OrcaWorkerApi

test('空闲来自 Orca，未结算仍可见。等人、等协调和已结算各有独立信号',()=>{
  assert.equal(paneState({...pane,mainAgent:undefined,activity:{status:'idle'}}),'idle')
  assert.equal(paneState({...pane,state:'blocked'}),'waiting')
  assert.equal(idle.status,'idle')
  assert.equal(idle.since,undefined)
  assert.equal(visibleRows([{...idle,activityAt:old}],now)[0].status,'idle')
  assert.deepEqual(counts([idle]),{working:0,stuck:0})
  const status=(state:string,asking=false)=>mergeRow(bot,work,undefined,undefined,{asking},undefined,undefined,{orcaSessionId:'worker',state}).status
  assert.equal(status('working'),'idle')
  assert.equal(status('done',true),'waiting-coordinator')
  assert.equal(status('waiting',true),'waiting-person')
  assert.equal(status('blocked'),'waiting-person')
  assert.equal(mergeRow(bot,{...work,state:'completed'}).status,'done')
  assert.equal(mergeRow(bot,{...work,idle:undefined}).status,'working')
})

test('配对主机的空闲 worker 仍挂着在跑、等待和已结束的子代理，已结束的前一轮不重复计',()=>{
  const children=[agent,{...agent,id:'b',state:'idle'},{...agent,id:'c',state:'blocked',parentChildWorkId:'a'},
    {...agent,id:'d',state:'done',membership:'settled',settledAt:now-1,outcome:'cancelled'},
    {...agent,id:'e',state:'unverifiable'},{...agent,id:'f',state:'done'}]
  const previous={...idle,id:'previous',startedAt:old-100,completedAt:old-1,status:'done' as const}
  const rows=visibleRows(remoteChildren([previous,idle],[{...pane,children},pane]),now)
  assert.equal(rows.length,2)
  assert.equal(rows[0].status,'idle')
  assert.equal(rows[1].subagents,undefined)
  const subs=rows[0].subagents!
  assert.deepEqual(subs.map(s=>s.status),['working','idle','waiting-person','done','idle'])
  assert.equal(subs[2].depth,2)
  assert.equal(subs[3].outcome,'aborted')
  assert.deepEqual(counts(rows),{working:1,stuck:0})
  assert.equal(idle.subagents,undefined)
})

test('只认有启动器和任务参数的命令，预览截断、普通命令、脱离运行和失联不猜，不保留命令原文',()=>{
  const cmd=String.raw`python C:\jobs\run_codex.py --task C:\private\排版_任务书.md --model demo --effort low`
  const tool={...pane,mainAgent:{state:'working'},toolName:'Bash',toolInput:cmd}
  const command={...agent,kind:'command',description:cmd}
  const rows=remoteChildren([],[{...tool,children:[command,{...command,id:'x',description:'npm test'}]}])
  assert.deepEqual(rows.map(r=>[r.title,r.agent,r.status,r.owner,r.model]),[['排版','dispatch·codex','working','worker','demo']])
  assert.equal(JSON.stringify(rows).includes('private'),false)
  assert.equal(visibleRows(rows,now)[0].status,'working')
  assert.equal(remoteChildren([],[tool]).length,1)
  for(const toolInput of [cmd+'…','cat run_codex.py','python run_claude.py --task x --dry-run',cmd+' &','git status']){
    assert.equal(remoteChildren([],[{...tool,toolInput}]).length,0)
  }
  assert.equal(remoteChildren([],[{...tool,subagentObservation:'unverifiable',children:[agent]}]).length,0)
  assert.equal(remoteChildren([],[{...tool,mainAgent:{state:'done'}}]).length,0)
})

test('本机仅以匹配的子代理 ID 补空闲状态，不覆盖文件结算。旧主机只返回 subagents 时也能显示',()=>{
  const panes=[{...pane,children:[{...agent,state:'idle'}]}]
  const row=remoteChildren([idle],panes)[0],s=row.subagents![0]
  const states=localChildStates(panes)
  const result=applyChildStates([{...row,subagents:[{...s,id:'root:agent-thread',status:'working'},{...s,id:'root:thread',status:'done'}]}],states)
  assert.deepEqual(result[0].subagents?.map(a=>a.status),['idle','done'])
  const legacy=remoteChildren([],[{...pane,subagents:[{id:'s',state:'waiting',startedAt:old}]}])
  assert.equal(legacy[0].status,'waiting-person')
})

test('配对主机会话与工作区列表合并，主会话本轮已停，子代理计一次。缺少 ps 仍能读 worker',async()=>{
  let legacy=false
  const read=(async(...args:string[])=>{
    if(args[0]==='worktree'){
      if(legacy)throw new Error('unsupported')
      return {worktrees:[{agents:[{...pane,orcaSessionId:'main',children:[agent]},{...pane,children:[]}]}]}
    }
    if(args[0]==='agent')return {agents:[{orcaSessionId:'main',state:'working',updatedAt:old},{orcaSessionId:'worker',state:'done'}]}
    if(args[0]==='bot'&&args[1]==='list')return {bots:[bot]}
    if(args[1]==='work')return {items:[work]}
    if(args[1]==='item')return {items:[]}
    if(args[1]==='worker-list')return {workers:[{dispatchId:'d',resource:{endpointIncarnation:'structured:worker'},projection:{attention:{categories:['approval']}}}]}
    return {}
  }) as typeof cli
  const source=createSource(read,()=>now,null)
  const result=await source.load(mock)
  assert.equal(result.rows[0].status,'waiting-coordinator')
  assert.deepEqual(result.sessions?.map(s=>s.status),['idle'])
  assert.equal(result.sessions?.filter(mainWorking).length,0)
  assert.equal(counts(result.rows).working,1)
  legacy=true
  const fallback=await source.load(mock)
  assert.equal(fallback.rows.length,1)
  assert.equal(fallback.rows[0].status,'waiting-coordinator')
  assert.equal(fallback.warnings.length,1)
})

test('worktree ps 晚到不拖住主列表，不重复启动，也不能覆盖已经恢复的会话',async()=>{
  const agents=new Map([['worker',old]])
  let calls=0,finish!:(r:unknown)=>void
  const reader=createActivityReader((()=>{calls++;return new Promise<unknown>(resolve=>{finish=resolve})}) as typeof cli)
  reader.start()
  const warnings:string[]=[]
  assert.equal(reader.take(warnings,true,agents).length,0)
  assert.equal(warnings.length,1)
  reader.start()
  assert.equal(calls,1)
  finish({worktrees:[{agents:[pane]}]})
  await new Promise<void>(r=>setImmediate(r))
  reader.start()
  assert.equal(reader.take([],true,agents).length,1)
  assert.equal(reader.take([],true,agents).length,0)
  finish({worktrees:[{agents:[pane]}]})
  await new Promise<void>(r=>setImmediate(r))
  agents.set('worker',now)
  assert.equal(reader.take([],true,agents).length,0)
})
