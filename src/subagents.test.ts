import { test, assert } from 'orca/testing'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDispatchReader } from './dispatch'
import { counts, visibleRows, type BoardRow } from './protocol'
import { fixture } from './fixtures'

const now=Date.now(),MIN=60000
const line=(sessionId:string,type:string,at:number,message:object)=>JSON.stringify({type,sessionId,cwd:'C:/work',timestamp:new Date(at).toISOString(),message})
const reply=(session:string,at:number,id:string,context:number,content:object[]=[])=>line(session,'assistant',at,{id,content,usage:{input_tokens:1,output_tokens:context-1}})
const toolResult=(session:string,at:number,id:string)=>line(session,'user',at,{content:[{type:'tool_result',tool_use_id:id,content:'ok'}]})
async function subagent(dir:string,name:string,lines:string[],meta:object){
  await writeFile(join(dir,`${name}.jsonl`),lines.join('\n')+'\n');await writeFile(join(dir,`${name}.meta.json`),JSON.stringify(meta))
}
async function fixtureHome(){
  const home=await mkdtemp(join(process.cwd(),'.orca','subagents-fixture-')),project=join(home,'.claude','projects','work')
  const worker=join(project,'worker','subagents'),chat=join(project,'chat','subagents');await mkdir(worker,{recursive:true});await mkdir(chat,{recursive:true})
  const marker='You are working inside Orca. Your task ID is: task_1 Your Orca session ID is: orca_session_id:orca-1 --dispatch-id ctx_sub'
  await writeFile(join(project,'worker.jsonl'),line('worker','user',now-40*MIN,{content:[{type:'text',text:marker}]})+'\n')
  await writeFile(join(project,'chat.jsonl'),[JSON.stringify({type:'custom-title',customTitle:'宣传视频',sessionId:'chat'}),line('chat','user',now-30*MIN,{content:'剪视频'})].join('\n')+'\n')
  await subagent(worker,'agent-done',[reply('worker',now-30*MIN,'m1',50000),reply('worker',now-28*MIN,'m2',95497)],{description:'Timeline sheets 1-8',agentType:'general-purpose',pickedEffortModel:'claude-opus-5-5',spawnDepth:1,finished:true})
  await subagent(worker,'agent-tool',[reply('worker',now-25*MIN,'m3',61200,[{type:'tool_use',id:'t1',name:'Bash',input:{}}])],{description:'导出成片',agentType:'general-purpose',spawnDepth:1})
  await subagent(worker,'agent-idle',[reply('worker',now-24*MIN,'m4',3000,[{type:'tool_use',id:'t2',name:'Read',input:{}}]),toolResult('worker',now-20*MIN,'t2')],{description:'没有动静',agentType:'Explore',spawnDepth:2})
  await subagent(chat,'agent-live',[reply('chat',now-2*MIN,'m5',12000)],{description:'剪辑宣传视频',agentType:'general-purpose',spawnDepth:1})
  return home
}
const dispatchRow:BoardRow={...fixture.rows[2],id:'ctx_sub',sessionId:'orca-1',startedAt:now-40*MIN,at:now-40*MIN,progressAt:now-40*MIN,tokens:undefined}

test('派活 worker 的子代理挂在该任务下：名字、状态、用时、最新上下文 tokens',async()=>{
  const home=await fixtureHome()
  try{
    const rows=await createDispatchReader(home).load(now,[],[dispatchRow])
    const task=rows.find(r=>r.id==='ctx_sub')!,subagents=task.subagents!
    assert.deepEqual(subagents.map(s=>s.title),['Timeline sheets 1-8','导出成片','没有动静'])
    const [done,tool,idle]=subagents
    assert.equal(done.status,'done');assert.equal(done.tokens,95497);assert.equal(done.startedAt,now-30*MIN);assert.equal(done.completedAt,now-28*MIN);assert.equal(done.model,'claude-opus-5-5')
    assert.equal(tool.status,'working');assert.equal(tool.activityAt,undefined,'工具还在执行，没有可判卡的活动信息')
    assert.equal(idle.activityAt,now-20*MIN);assert.equal(idle.depth,2)
    const shown=visibleRows(rows,now),board=shown.find(r=>r.id==='ctx_sub')!
    assert.deepEqual(board.subagents!.map(s=>s.status),['done','working','stuck'])
  }finally{await rm(home,{recursive:true,force:true})}
})
test('不是派活的聊天会话：子代理单独成会话行，状态随子代理，行本身不计数',async()=>{
  const home=await fixtureHome()
  try{
    const rows=await createDispatchReader(home).load(now,[{id:'ws',path:'C:/work',name:'work'}],[dispatchRow])
    const session=rows.find(r=>r.id==='session:chat')!
    assert.equal(session.title,'宣传视频');assert.equal(session.group,true);assert.equal(session.status,'working');assert.equal(session.workspaceId,'ws')
    assert.deepEqual(session.subagents!.map(s=>[s.title,s.status,s.tokens]),[['剪辑宣传视频','working',12000]])
    // 派活行 1 + 在干子代理 2（导出成片、剪辑宣传视频），会话行不算；没动静的子代理判卡。
    assert.deepEqual(counts(visibleRows(rows,now)),{working:3,stuck:1})
  }finally{await rm(home,{recursive:true,force:true})}
})
test('会话行的子代理都结束后进入已完成，完成时间取最后一个',()=>{
  const base:BoardRow={...fixture.rows[0],id:'session:x',group:true,status:'working',subagents:[]}
  const sub={id:'a',title:'a',type:'',model:'',status:'done' as const,startedAt:now-10*MIN,completedAt:now-5*MIN,depth:1}
  const [row]=visibleRows([{...base,completedAt:now-5*MIN,subagents:[sub]}],now)
  assert.equal(row.status,'done');assert.deepEqual(counts([row]),{working:0,stuck:0})
})
