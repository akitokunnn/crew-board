import { test, assert } from 'orca/testing'
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createDispatchReader } from './dispatch'
import { counts, running, visibleRows, type BoardRow } from './protocol'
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

test('Claude 工具没有返回：会话消失后满 15 分钟判卡，活进程和恢复写入的会话不误判',async()=>{
  const home=await fixtureHome(),registry=join(home,'.claude','sessions'),chat=join(home,'.claude','projects','work','chat','subagents')
  try{
    await subagent(chat,'agent-live',[reply('chat',now-15*MIN,'m5',12000,[{type:'tool_use',id:'bash',name:'Bash',input:{timeout:600000}}])],{description:'长任务'})
    const reader=createDispatchReader(home)
    const status=async(at:number)=>{
      const row=visibleRows(await reader.load(at,[],[dispatchRow]),at).find(r=>r.id==='session:chat')!
      return [row.status,row.subagents![0].status,counts([row])]
    }
    const live=['working','working',{working:1,stuck:0}],stale=['stuck','stuck',{working:0,stuck:1}]
    assert.deepEqual(await status(now),live,'没有会话登记表时不推断进程已退出')
    await mkdir(registry)
    assert.deepEqual(await status(now-1),live)
    assert.deepEqual(await status(now),stale)
    const file=join(registry,`${process.pid}.json`)
    await writeFile(file,JSON.stringify({sessionId:'chat',pid:process.pid}))
    assert.deepEqual(await status(now+2*60*MIN),live)
    await writeFile(file,JSON.stringify({sessionId:'other',pid:process.pid}))
    assert.deepEqual(await status(now+2*60*MIN),stale)
    const exited=spawnSync(process.execPath,['-e',''],{windowsHide:true})
    assert.equal(exited.status,0)
    await writeFile(join(registry,`${exited.pid}.json`),JSON.stringify({sessionId:'chat',pid:exited.pid}))
    assert.deepEqual(await status(now+2*60*MIN),stale)
    await appendFile(join(chat,'agent-live.jsonl'),toolResult('chat',now+2*60*MIN,'bash')+'\n')
    assert.deepEqual(await status(now+2*60*MIN),live)
  }finally{await rm(home,{recursive:true,force:true})}
})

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
// 实机复现：聊天里新开的子代理文件要等 2 分钟一次的补扫才被发现，几十秒的子代理在跑时一直不出现。
test('聊天里新开的子代理下一轮就出现在进行中，不等补扫',async()=>{
  const home=await fixtureHome()
  try{
    const reader=createDispatchReader(home),chat=join(home,'.claude','projects','work','chat','subagents')
    await reader.load(now,[],[])
    await subagent(chat,'agent-new',[reply('chat',now+10000,'m6',2000)],{description:'Read docs pages',agentType:'web-fetch',spawnDepth:1})
    const session=(await reader.load(now+30000,[],[])).find(r=>r.id==='session:chat')!
    assert.deepEqual(session.subagents!.map(s=>[s.title,s.status]),[['剪辑宣传视频','working'],['Read docs pages','working']])
    assert.equal(session.status,'working')
  }finally{await rm(home,{recursive:true,force:true})}
})
// 实机复现：子代理被主人停掉后 meta 只写 stoppedByUser（没有 finished），最后一条还是没回结果的工具调用，整组一直显示卡住。
test('被主人停掉的子代理算结束（已停止），不判在干或卡住，整组随之完成',async()=>{
  const home=await fixtureHome(),chat=join(home,'.claude','projects','work','chat','subagents')
  try{
    await subagent(chat,'agent-live',[reply('chat',now-23*60*MIN,'m5',12000,[{type:'tool_use',id:'vnc',name:'Bash',input:{}}])],{description:'Set up VNC to Mac mini',agentType:'general-purpose',spawnDepth:1,stoppedByUser:true})
    await mkdir(join(home,'.claude','sessions'))
    const rows=visibleRows(await createDispatchReader(home).load(now,[],[]),now),session=rows.find(r=>r.id==='session:chat')!
    assert.deepEqual(session.subagents!.map(s=>[s.title,s.status,s.outcome,s.completedAt]),[['Set up VNC to Mac mini','done','aborted',now-23*60*MIN]])
    assert.equal(session.status,'done');assert.equal(session.completedAt,now-23*60*MIN);assert.equal(running(session),false)
    assert.deepEqual(counts([session]),{working:0,stuck:0})
  }finally{await rm(home,{recursive:true,force:true})}
})
// 实机：主会话用 TaskStop 停掉的子代理，meta 里没有任何结束字段，只有记录末尾的打断标记。
test('meta 没写结束但记录以打断标记收尾的子代理算已停止，之后续上又算在干',async()=>{
  const home=await fixtureHome(),chat=join(home,'.claude','projects','work','chat','subagents'),file=join(chat,'agent-live.jsonl')
  const interrupted=(at:number,text:string)=>line('chat','user',at,{role:'user',content:[{type:'text',text}]})
  try{
    await subagent(chat,'agent-live',[reply('chat',now-20*MIN,'m5',12000,[{type:'tool_use',id:'t',name:'Bash',input:{}}]),interrupted(now-19*MIN,'[Request interrupted by user for tool use]')],{description:'Package dev_live',agentType:'general-purpose',spawnDepth:1})
    const reader=createDispatchReader(home),state=async(at:number)=>{const s=visibleRows(await reader.load(at,[],[]),at).find(r=>r.id==='session:chat')!;return [s.status,s.subagents!.map(x=>[x.status,x.outcome])]}
    assert.deepEqual(await state(now),['done',[['done','aborted']]])
    await appendFile(file,reply('chat',now-MIN,'m6',13000)+'\n')
    assert.deepEqual(await state(now),['working',[['working',undefined]]])
  }finally{await rm(home,{recursive:true,force:true})}
})
test('会话行的子代理都结束后进入已完成，完成时间取最后一个',()=>{
  const base:BoardRow={...fixture.rows[0],id:'session:x',group:true,status:'working',subagents:[]}
  const sub={id:'a',title:'a',type:'',model:'',status:'done' as const,startedAt:now-10*MIN,completedAt:now-5*MIN,depth:1}
  const [row]=visibleRows([{...base,completedAt:now-5*MIN,subagents:[sub]}],now)
  assert.equal(row.status,'done');assert.deepEqual(counts([row]),{working:0,stuck:0})
})

const codexLine=(ordinal:number,at:number,type:string,payload:object)=>JSON.stringify({timestamp:new Date(at).toISOString(),ordinal,type,payload})
const codexMarker='You are working inside Orca. Your task ID is: task_2 Your Orca session ID is: orca_session_id:orca-2 --dispatch-id ctx_cx'
const spawned=(id:string,parent:string,depth:number,path:string,from:number)=>({id,session_id:'root',cwd:'C:/work',subagent_history_start_ordinal:from,source:{subagent:{thread_spawn:{parent_thread_id:parent,depth,agent_path:path,agent_nickname:'Planck',agent_role:null}}}})
async function codexHome(){
  const home=await mkdtemp(join(process.cwd(),'.orca','codex-subagents-fixture-')),day=join(home,'.codex','sessions','2026','12','07');await mkdir(day,{recursive:true})
  const tokens=(ordinal:number,at:number,total:number,last:number)=>codexLine(ordinal,at,'event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{total_tokens:last}}})
  await writeFile(join(day,'rollout-root.jsonl'),[codexLine(0,now-40*MIN,'session_meta',{id:'root',cwd:'C:/work'}),codexLine(1,now-40*MIN,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:codexMarker}]}),tokens(2,now-39*MIN,5000,5000)].join('\n')+'\n')
  // 子代理会话先复制父会话的 session_meta 与历史（含派活前言和父会话 token），从第 3 条起才是它自己的记录。
  await writeFile(join(day,'rollout-child.jsonl'),[codexLine(0,now-30*MIN,'session_meta',spawned('child','root',1,'/root/web_audit',3)),codexLine(1,now-30*MIN,'session_meta',{id:'root',cwd:'C:/work'}),
    codexLine(2,now-30*MIN,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:codexMarker}]}),
    codexLine(3,now-30*MIN,'event_msg',{type:'thread_settings_applied',thread_settings:{model:'gpt-6.2-astra'}}),codexLine(4,now-30*MIN,'event_msg',{type:'task_started',turn_id:'t1'}),
    tokens(5,now-25*MIN,99999,224998),codexLine(6,now-24*MIN,'event_msg',{type:'task_complete',turn_id:'t1'})].join('\n')+'\n')
  await writeFile(join(day,'rollout-grand.jsonl'),[codexLine(0,now-20*MIN,'session_meta',spawned('grand','child',2,'/root/web_audit/deep_check',1)),codexLine(1,now-20*MIN,'event_msg',{type:'task_started',turn_id:'g1'}),
    codexLine(2,now-19*MIN,'response_item',{type:'function_call',call_id:'c1',name:'shell'})].join('\n')+'\n')
  await writeFile(join(day,'rollout-chat.jsonl'),[codexLine(0,now-10*MIN,'session_meta',{id:'chat',cwd:'C:/work'}),
    codexLine(1,now-10*MIN,'event_msg',{type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'# 首条输入的标题'}]}})].join('\n')+'\n')
  await writeFile(join(home,'.codex','session_index.jsonl'),[{id:'chat',thread_name:'旧名字'},{id:'chat',thread_name:'评估单人绝本'}].map(x=>JSON.stringify(x)).join('\n')+'\n')
  await writeFile(join(day,'rollout-chat-child.jsonl'),[codexLine(0,now-5*MIN,'session_meta',{...spawned('chatchild','chat',1,'/root/explore',0),session_id:'chat'}),codexLine(1,now-5*MIN,'event_msg',{type:'task_started',turn_id:'x'}),
    codexLine(2,now-2*MIN,'event_msg',{type:'agent_message',message:'…'})].join('\n')+'\n')
  return home
}
test('Codex 子代理挂在派活 worker 下：任务名、在跑与结束、最新上下文、孙代理归到根会话；复制来的父会话历史不计',async()=>{
  const home=await codexHome()
  try{
    const row:BoardRow={...dispatchRow,id:'ctx_cx',sessionId:'orca-2',agent:'codex'}
    const rows=await createDispatchReader(home).load(now,[],[row]),task=rows.find(r=>r.id==='ctx_cx')!
    assert.equal(task.tokens,5000,'子代理会话里复制来的父会话 token 不能顶替父会话用量')
    assert.deepEqual(task.subagents!.map(s=>[s.title,s.type,s.status,s.depth]),[['web_audit','Planck','done',1],['deep_check','Planck','working',2]])
    const [child,grand]=task.subagents!
    assert.equal(child.tokens,224998);assert.equal(child.model,'gpt-6.2-astra');assert.equal(child.startedAt,now-30*MIN);assert.equal(child.completedAt,now-24*MIN)
    assert.equal(grand.activityAt,undefined,'工具调用还没结果，不判卡')
    const chat=rows.find(r=>r.id==='session:chat')!
    assert.equal(chat.agent,'codex');assert.equal(chat.group,true);assert.equal(chat.title,'评估单人绝本','Codex 会话标题取 session_index 里最后一次命名，优先于首条输入')
assert.deepEqual(chat.subagents!.map(s=>[s.title,s.status]),[['explore','working']])
  }finally{await rm(home,{recursive:true,force:true})}
})
test('启动器起的 Claude 会话：运行中按任务书原文认出，结束后按日志 session_id，子代理挂在该派活行下',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','launched-fixture-'))
  try{
    const work=join(home,'wd'),brief=join(home,'拆分_任务书.md'),lead=join(home,'.claude','projects','lead'),exec=join(home,'.claude','projects','wd');await mkdir(work,{recursive:true});await mkdir(lead,{recursive:true});await mkdir(join(exec,'exec','subagents'),{recursive:true})
    await writeFile(brief,'把解析器拆成三块。\r\n')
    await writeFile(join(lead,'lead.jsonl'),JSON.stringify({type:'assistant',timestamp:new Date(now-10*MIN).toISOString(),sessionId:'lead',cwd:home,message:{content:[{type:'tool_use',name:'Bash',id:'b1',input:{command:`python run_claude.py --task "${brief}" --workdir "${work}"`}}]}})+'\n')
    await writeFile(join(exec,'exec.jsonl'),JSON.stringify({type:'user',sessionId:'exec',cwd:work,timestamp:new Date(now-9*MIN).toISOString(),message:{role:'user',content:'把解析器拆成三块。'}})+'\n')
    await subagent(join(exec,'exec','subagents'),'agent-a',[reply('exec',now-8*MIN,'m1',8000)],{description:'读 tokenizer',agentType:'Explore',spawnDepth:1})
    const first=await createDispatchReader(home).load(now,[])
    const task=first.find(r=>r.title==='拆分')!
    assert.equal(task.transcript,'claude:exec');assert.deepEqual(task.subagents!.map(s=>s.title),['读 tokenizer']);assert.equal(first.some(r=>r.id==='session:exec'),false)
    // 任务书之后被改写也不影响：结束后日志给出 session_id。
    await writeFile(brief,'改过的任务书');await writeFile(join(home,'拆分_任务书_claude.log'),JSON.stringify({type:'result',is_error:false,result:'ok',session_id:'exec'}))
    const done=(await createDispatchReader(home).load(now,[])).find(r=>r.title==='拆分')!
    assert.equal(done.status,'done');assert.deepEqual(done.subagents!.map(s=>s.title),['读 tokenizer'])
  }finally{await rm(home,{recursive:true,force:true})}
})
// 实机复现：外派行（如 parser-fix_brief）没有 sessionId，曾被 undefined===undefined 当成任何会话的派活，把无关聊天的子代理挂到它下面。
test('子代理不挂到没有 sessionId 的外派行，也不挂到它开始前已结束的派活',async()=>{
  const home=await fixtureHome()
  try{
    const external:BoardRow={...fixture.rows[4],id:'dispatch:other:toolu_x:0',title:'parser-fix_brief',agent:'dispatch·codex',sessionId:undefined,transcript:'codex:other',status:'working',startedAt:now-50*MIN,completedAt:undefined}
    const finished:BoardRow={...dispatchRow,status:'done',completedAt:now-35*MIN}
    const rows=await createDispatchReader(home).load(now,[],[external,finished])
    assert.equal(rows.find(r=>r.id===external.id)!.subagents,undefined)
    assert.equal(rows.find(r=>r.id==='ctx_sub')!.subagents,undefined,'子代理都在这次派活结束之后才开始')
    assert.deepEqual(rows.find(r=>r.id==='session:chat')!.subagents!.map(s=>s.title),['剪辑宣传视频'])
    assert.deepEqual(rows.find(r=>r.id==='session:worker')!.subagents!.map(s=>s.title),['Timeline sheets 1-8','导出成片','没有动静'])
  }finally{await rm(home,{recursive:true,force:true})}
})
test('找不到父会话记录的子代理单独成一行：标题、类型、状态、tokens，不挂父级',async()=>{
  const home=await fixtureHome()
  try{
    await rm(join(home,'.claude','projects','work','chat.jsonl'))
    const rows=await createDispatchReader(home).load(now,[],[dispatchRow]),row=rows.find(r=>r.id==='subagent:chat:agent-live')!
    assert.deepEqual([row.title,row.agent,row.status,row.tokens,row.startedAt,row.group,row.subagents],['剪辑宣传视频','General purpose','working',12000,now-2*MIN,undefined,undefined])
    assert.equal(rows.some(r=>r.id==='session:chat'),false)
  }finally{await rm(home,{recursive:true,force:true})}
})
test('行已完成但子代理还在跑：算进行中，超过一天也不隐藏',()=>{
  const sub={id:'a',title:'a',type:'',model:'',status:'working' as const,startedAt:now-2*MIN,depth:1}
  const row:BoardRow={...fixture.rows[4],completedAt:now-25*60*MIN,subagents:[sub]}
  assert.equal(running(row),true);assert.equal(running({...row,subagents:[{...sub,status:'done'}]}),false)
  assert.deepEqual(visibleRows([row],now).map(r=>r.id),['done'])
})

test('同一子代理的重复记录只计一次，重派会话归到开始时对应的派活',async()=>{
  const {attachSubagents}=await import('./subagents'),{createUsageState}=await import('./usage')
  const usage={...createUsageState(true),sessionId:'c',first:20,last:30,spawn:{parent:'p',root:'p',name:'child',depth:1,from:0}}
  const child={usage,provider:'codex' as const,path:'child'}
  const task={...fixture.rows[2],transcript:'codex:p'}
  const rows=await attachSubagents([{...task,id:'new',startedAt:40},{...task,id:'old',startedAt:10,completedAt:35,status:'done'}],[child,child],[],40)
  assert.equal(rows[1].subagents?.length,1);assert.equal(rows[0].subagents,undefined)
})

test('父会话没有写入主记录时，监听到的子代理仍在快速扫描中出现',async()=>{
  const home=await fixtureHome(),reader=createDispatchReader(home)
  try{
    await reader.load(now,[])
    const dir=join(home,'.claude','projects','work','lost','subagents')
    await mkdir(dir,{recursive:true})
    await subagent(dir,'agent-missing',[reply('lost',now,'m6',300)],{description:'孤立任务'})
    const rows=await reader.load(now,[],[],undefined,[join(dir,'agent-missing.jsonl')])
    assert.ok(rows.some(r=>r.title==='孤立任务'))
  }finally{await rm(home,{recursive:true,force:true})}
})
