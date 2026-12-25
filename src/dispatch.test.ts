import { packedGet } from './cache'
import {test,assert} from 'orca/testing'
import {mkdir,mkdtemp,writeFile,appendFile,stat,utimes,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {parseInvocations,parseDispatchLog,scanTranscript,createDispatchReader,rowFromRun} from './dispatch'
const now=Date.now()
test('只认实际 Python 启动命令，解析 Bash 与 PowerShell 字面参数，忽略阅读/转述/dry-run',()=>{
  const win=process.platform==='win32' // 盘符路径只在 Windows 上算绝对路径
  const bash=parseInvocations('S=/c/Temp/fixture; cd $S && env -u X python /c/work/dispatch/scripts/run_codex.py --task "冒烟_任务书.md" --model gpt-6.1-terra --effort low --mode read --fast')
  assert.equal(bash.length,1);assert.equal(bash[0].title,'冒烟');assert.equal(bash[0].executor,'codex');assert.equal(bash[0].model,'gpt-6.1-terra');assert.equal(bash[0].effort,'low');assert.equal(bash[0].mode,'read');assert.equal(bash[0].fast,true);if(win)assert.ok(bash[0].log?.endsWith('冒烟_任务书_codex.log'))
  const ps=parseInvocations("Start-Process -FilePath python -ArgumentList @('C:/dispatch/run_claude.py','--task','C:/Test Folder/设计_任务书.md','--model','opus','--workdir','C:/Project')")
  assert.equal(ps.length,1);assert.equal(ps[0].title,'设计');assert.equal(ps[0].model,'opus');if(win)assert.ok(ps[0].workdir?.endsWith('Project'))
  assert.equal(parseInvocations('cat C:/dispatch/run_codex.py; orca send --body "python run_codex.py --task x.md"; python run_codex.py --task x.md --dry-run','C:/test').length,0)
  const stdin=parseInvocations('python run_gemini.py --task - --name 配置_任务书 --out-dir "C:/Test Folder"')[0]
  assert.equal(stdin.title,'配置');if(win)assert.ok(stdin.log?.endsWith('配置_任务书_gemini.log'))
})
test('heredoc 和 PowerShell here-string 里的示例不是启动，真正的 stdin 启动仍可识别',()=>{
  const bash="cat > docs.md <<'EOF'\ndon't run examples\npython run_codex.py --task fake_任务书.md\nEOF\npython run_codex.py --task real_任务书.md"
  assert.deepEqual(parseInvocations(bash,'C:/test').map(r=>r.title),['real'])
  const ps="@'\npython run_codex.py --task fake.md\ndon't execute\n'@ | Set-Content doc.md; python run_claude.py --task real.md"
  assert.deepEqual(parseInvocations(ps,'C:/test').map(r=>r.title),['real'])
  assert.deepEqual(parseInvocations('python run_gemini.py --task - --name actual <<EOF\npython run_codex.py --task fake.md\nEOF','C:/test').map(r=>r.title),['actual'])
})
test('各 executor 的真实格式：JSONL 结束和进度、Claude/Gemini JSON 成败和用量',()=>{
  assert.deepEqual(parseDispatchLog('codex','{"type":"item.updated","item":{"type":"reasoning","text":"private"}}',now),{completed:false,at:now,progress:'正在思考'})
  assert.equal(parseDispatchLog('codex','{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":50,"output_tokens":20}}',now).tokens,120)
  assert.equal(parseDispatchLog('codex','{"type":"turn.failed"}',now).failed,true)
  assert.equal(parseDispatchLog('claude','notice\n{"type":"result","is_error":false,"result":"ok","usage":{"input_tokens":10,"output_tokens":5}}',now).tokens,15)
  assert.equal(parseDispatchLog('claude','{"is_error":true,"result":"failed"}',now).failed,true)
  assert.equal(parseDispatchLog('gemini','{"response":"ok","stats":{"models":{"g":{"tokens":{"total":99}}}}}',now).tokens,99)
  assert.equal(parseDispatchLog('gemini','{"error":"bad"}',now).failed,true)
  assert.equal(parseDispatchLog('gemini','{"response":',now).completed,false)
  const running=parseDispatchLog('codex','{"type":"item.started","item":{"id":"cmd","type":"command_execution","status":"in_progress"}}',now)
  assert.equal(running.commandRunning,true)
  const run={id:'r',identity:'r',parent:'s',provider:'codex',executor:'codex' as const,title:'长命令',fast:false,startedAt:now}
  assert.equal(rowFromRun(run,running,now+20*60000).status,'working')
  assert.equal(rowFromRun(run,running,now+3*3600000).status,'stuck')
  const ended=parseDispatchLog('codex','{"type":"item.started","item":{"id":"cmd","type":"command_execution"}}\n{"type":"item.completed","item":{"id":"cmd","type":"command_execution"}}',now)
  assert.equal(ended.commandRunning,undefined)
})
test('增量读取完整行、旧日志不串任务，前台 exit 与后台日志各自结算',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','dispatch-fixture-'))
  try{
    const dir=join(home,'.claude','projects','fixture');await mkdir(dir,{recursive:true})
    const path=join(dir,'parent.jsonl'),brief=join(home,'前台_任务书.md'),bg=join(home,'后台_任务书.md'),stale=join(home,'旧日志_任务书.md')
    const call=(id:string,task:string,at:number,executor='codex')=>JSON.stringify({type:'assistant',timestamp:new Date(at).toISOString(),sessionId:'parent',cwd:home,message:{content:[{type:'tool_use',name:'Bash',id,input:{command:`python run_${executor}.py --task "${task}" --model test --effort high`}}]}})
    const output=JSON.stringify({type:'user',timestamp:new Date(now-500).toISOString(),sessionId:'parent',message:{content:[{type:'tool_result',tool_use_id:'f',content:'codex exit=0 minutes=0.1 mode=full workdir='+home}]}})
    await writeFile(path,call('f',brief,now-2000)+'\n'+output.slice(0,30))
    const first=await scanTranscript(path,'claude',now);assert.equal(first.calls.get('f')?.[0].completedAt,undefined)
    await appendFile(path,output.slice(30)+'\n'+call('b',bg,now-1000)+'\n'+call('s',stale,now-2000)+'\n')
    // 两个同名输出中，旧日志 mtime 早于本次启动，不得认作已完成。
    const bLog=join(home,'后台_任务书_codex.log'),sLog=join(home,'旧日志_任务书_codex.log')
    await writeFile(bLog,'{"type":"turn.completed","usage":{"input_tokens":8,"output_tokens":2}}\n')
    await writeFile(sLog,'{"type":"turn.completed","usage":{"input_tokens":999,"output_tokens":1}}\n');await utimes(sLog,new Date(now-200000),new Date(now-200000))
    const second=await scanTranscript(path,'claude',now,first);assert.equal(second.calls.size,3);assert.equal(second.calls.get('f')?.[0].exit,0);assert.equal(second.offset,(await stat(path)).size)
    const reader=createDispatchReader(home),rows=await reader.load(now,[])
    assert.equal(rows.find(x=>x.title==='前台')?.status,'done');assert.equal(rows.find(x=>x.title==='后台')?.tokens,10)
    assert.equal(rows.find(x=>x.title==='旧日志')?.status,'working');assert.equal(rows.find(x=>x.title==='旧日志')?.tokens,undefined)
    const again=await reader.load(now,[]);assert.equal(again.length,3)
    const run=second.calls.get('s')![0];assert.equal(rowFromRun(run,undefined,now+16*60000).progress,'可能已中断')
    assert.equal(rowFromRun({...run,executor:'claude'},undefined,now+16*60000).status,'working');assert.equal(rowFromRun({...run,executor:'gemini'},undefined,now+3*3600000).status,'stuck')
  }finally{await rm(home,{recursive:true,force:true})}
})
test('Codex 文本历史只读真实 shell 参数和对应 call_id，失败退出码保留',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','codex-dispatch-fixture-'))
  try{
    const dir=join(home,'.codex','sessions','2026','12','06');await mkdir(dir,{recursive:true})
    const path=join(dir,'rollout-fixture.jsonl'),rec=(type:string,payload:object,at:number)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()})
    await writeFile(path,[rec('session_meta',{id:'provider-session',cwd:home},now-2000),rec('response_item',{type:'function_call',name:'shell_command',call_id:'x',arguments:JSON.stringify({command:'python run_gemini.py --task job_任务书.md --model gemini-test --mode read',workdir:home})},now-1000),rec('response_item',{type:'function_call_output',call_id:'other',output:'gemini exit=0'},now-500),rec('response_item',{type:'function_call_output',call_id:'x',output:'gemini exit=65 minutes=0.1 mode=read'},now-200)].join('\n')+'\n')
    const rows=await createDispatchReader(home).load(now,[])
    assert.equal(rows.length,1);assert.equal(rows[0].title,'job');assert.equal(rows[0].agent,'dispatch·gemini');assert.equal(rows[0].outcome,'failed');assert.equal(rows[0].completedAt,now-200)
  }finally{await rm(home,{recursive:true,force:true})}
})
test('真实 Codex exec 记录结构：CommandExecution 权威、custom 回执补充、避免两种记录重复',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','real-shape-fixture-'))
  try{
    const path=join(home,'rollout.jsonl'),rec=(type:string,payload:object,at:number)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()})
    const cmd='python C:/dispatch/run_codex.py --task C:/test/真实_任务书.md --effort low',fallback='python run_claude.py --task C:/test/补充.md'
    const custom=(id:string,c:string,at:number)=>rec('response_item',{type:'custom_tool_call',name:'exec',call_id:id,input:`text(await tools.exec_command({cmd:${JSON.stringify(c)}}))`},at)
    const output=(id:string,value:object,at:number)=>rec('response_item',{type:'custom_tool_call_output',call_id:id,output:[{type:'input_text',text:JSON.stringify(value)}]},at)
    const event=rec('event_msg',{type:'item_completed',item:{type:'CommandExecution',id:'exec-actual',command:['C:/Windows/powershell.exe','-Command',cmd],cwd:'file:///C:/test',duration:{secs:1,nanos:0},aggregated_output:'codex exit=0 minutes=0.1 mode=read',exit_code:0}},now-1000)
    const exec=(id:string,command:string,code:number)=>rec('event_msg',{type:'item_completed',item:{type:'CommandExecution',id,command:['powershell.exe','-Command',command],cwd:'file:///C:/test',exit_code:code,aggregated_output:''}},now-500)
    await writeFile(path,[custom('real',cmd,now-2000),event,output('real',{output:'codex exit=0'},now-900),custom('fallback',fallback,now-800),output('fallback',{output:'claude exit=0'},now-700),custom('unconfirmed','python run_codex.py --task C:/test/fake.md',now-600),exec('direct-fail','python run_codex.py --task C:/test/failed.md',2),exec('background','Start-Process python -ArgumentList "run_codex.py --task C:/test/bg.md"',0)].join('\n')+'\n')
    const p=await scanTranscript(path,'codex',now);assert.equal(p.calls.size,4);assert.equal(p.calls.get('exec-actual')?.[0].title,'真实');assert.equal(p.calls.get('exec-actual')?.[0].startedAt,now-2000);assert.equal(p.calls.get('fallback')?.[0].exit,0);assert.equal(p.calls.has('real'),false);assert.equal(p.calls.has('unconfirmed'),false);assert.equal(p.calls.get('direct-fail')?.[0].exit,2);assert.equal(p.calls.get('background')?.[0].completedAt,undefined)
  }finally{await rm(home,{recursive:true,force:true})}
})
test('重复任务书只显示最新未结算运行，同一 call_id 跨文件去重，stdin 无名不判卡',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','redisp-fixture-'))
  try{
    const dir=join(home,'.claude','projects','test');await mkdir(dir,{recursive:true});const task=join(home,'同任务.md')
    const call=(id:string,cmd:string,at:number,sessionId:string)=>JSON.stringify({type:'assistant',timestamp:new Date(at).toISOString(),sessionId,cwd:home,message:{content:[{type:'tool_use',name:'Bash',id,input:{command:cmd}}]}})
    const cmd=`python run_codex.py --task "${task}"`
    await writeFile(join(dir,'one.jsonl'),[call('old',cmd,now-40*60000,'one'),call('new',cmd,now-60000,'one'),call('stdin','python run_codex.py --task -',now-40*60000,'one')].join('\n')+'\n')
    await writeFile(join(dir,'fork.jsonl'),call('new',cmd,now-60000,'fork')+'\n')
    const rows=await createDispatchReader(home).load(now,[]);assert.equal(rows.length,1);assert.equal(rows[0].status,'working');assert.equal(rows[0].title,'同任务')
  }finally{await rm(home,{recursive:true,force:true})}
})
test('重启 reader 从 storage 恢复文件偏移与 tokens/外派结果，只读新增字节',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','cache-restart-fixture-'))
  try{
    const dir=join(home,'.codex','sessions','2026','12','06');await mkdir(dir,{recursive:true});const path=join(dir,'rollout-cache.jsonl')
    const rec=(type:string,payload:object,at:number)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()})+'\n'
    const prompt=rec('response_item',{type:'message',role:'user',content:[{type:'input_text',text:'You are working inside Orca. Your task ID is: task_test Your Orca session ID is: orca_session_id:s --dispatch-id ctx_cache'}]},now-2000)
    const count=(n:number)=>rec('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:n}}},now-1000)
    const brief=join(home,'缓存外派.md'),log=join(home,'缓存外派_codex.log')
    const call=rec('response_item',{type:'function_call',name:'shell_command',call_id:'cached-run',arguments:JSON.stringify({command:`python run_codex.py --task "${brief}"`,workdir:home})},now-1000)
    await writeFile(path,prompt+count(100)+call+'x'.repeat(1024*1024)+'\n');await writeFile(log,'{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":2}}\n')
    const values=new Map<string,any>(),store={get:async(k:string)=>values.get(k)??null,set:async(k:string,v:any)=>{values.set(k,v)}}
    const row={id:'ctx_cache',sessionId:'s',agent:'codex',title:'缓存',model:'',effort:'',speed:'',chatId:'',chat:'',workspace:'',branch:'',status:'working' as const,note:'',startedAt:now-2000,at:now-2000,progressAt:now-2000}
    const first=createDispatchReader(home),firstRows=await first.load(now,[],[row],store);assert.equal(firstRows[0].tokens,100);assert.equal(firstRows[1].tokens,7);assert.ok(values.get('board.local.logs.v2')?.length)
    // 抹掉已读过的派活标记（字节数不变）：若重启后从头重读就找不到派活、拿不到 tokens。
    await writeFile(path,' '.repeat(Buffer.byteLength(prompt)-1)+'\n'+count(100)+call+'x'.repeat(1024*1024)+'\n');await appendFile(path,count(150));const restarted=createDispatchReader(home),restartedRows=await restarted.load(now,[],[row],store);assert.equal(restartedRows[0].tokens,150);assert.equal(restartedRows[1].tokens,7)
    // 大块缓存压缩后存；旧版留下的没压缩的照样能读，并在下次保存时换成压缩的。
    const local=[...values.keys()].filter(k=>k.startsWith('board.local.'));assert.ok(local.length>1);for(const k of local)assert.match(values.get(k),/^gz:/)
    for(const k of local){const {value}=(await packedGet<unknown>(store,k))!;values.delete(k);values.set(k.replace('.v8.','.v7.'),value)}
    const upgraded=await createDispatchReader(home).load(now,[],[row],store);assert.equal(upgraded[0].tokens,150);assert.equal(upgraded[1].tokens,7)
    for(const k of local)assert.match(values.get(k),/^gz:/)
  }finally{await rm(home,{recursive:true,force:true})}
})
test('无最终结果但启动进程已结束：后台被杀/前台返回判已中止，标出同前缀后续接手；脱离 shell 的不算',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','aborted-fixture-'))
  try{
    const dir=join(home,'.claude','projects','test');await mkdir(dir,{recursive:true})
    const line=(type:string,content:unknown,at:number)=>JSON.stringify({type,timestamp:new Date(at).toISOString(),sessionId:'p',cwd:home,message:{content}})
    const call=(id:string,command:string,at:number)=>line('assistant',[{type:'tool_use',name:'Bash',id,input:{command,run_in_background:true}}],at)
    const result=(id:string,text:string,at:number)=>line('user',[{type:'tool_result',tool_use_id:id,content:text}],at)
    const notice=(id:string,at:number)=>line('user',`<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>killed</status>\n</task-notification>`,at)
    const task=(name:string)=>`python run_codex.py --task "${join(home,name+'.md')}"`
    await writeFile(join(dir,'p.jsonl'),[
      call('go',task('r4_go'),now-7200000),result('go','Command running in background with ID: b1. Output is being written to: x',now-7200000),
      call('fg',task('前台'),now-7000000),result('fg','Exit code 1\nTraceback',now-6900000),
      call('ps','Start-Process python -ArgumentList run_codex.py,--task,ps.md',now-60000),result('ps','',now-50000),
      call('bg',`nohup ${task('脱离')} &`,now-60000),result('bg','Command running in background with ID: b2.',now-60000),notice('bg',now-50000),
      notice('go',now-3600000),call('finish',task('r4_finish'),now-3000000),
    ].join('\n')+'\n')
    await writeFile(join(home,'r4_go_codex.log'),'{"type":"item.started","item":{"id":"c","type":"command_execution"}}\n');await writeFile(join(home,'r4_go_last.md'),'')
    await writeFile(join(home,'r4_finish_codex.log'),'{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\n')
    const rows=await createDispatchReader(home,undefined,async()=>{throw new Error('有记录信号时不该查进程')}).load(now,[])
    const go=rows.find(r=>r.title==='r4_go')!
    assert.equal(rows.find(r=>r.title==='ps')?.status,'working')
    assert.equal(go.status,'done');assert.equal(go.outcome,'aborted');assert.equal(go.completedAt,now-3600000);assert.equal(go.takenOverBy,'r4_finish');assert.equal(go.reportPath,undefined)
    assert.equal(rows.find(r=>r.title==='前台')?.outcome,'aborted');assert.equal(rows.find(r=>r.title==='前台')?.takenOverBy,undefined)
    assert.equal(rows.find(r=>r.title==='脱离')?.status,'working');assert.equal(rows.find(r=>r.title==='r4_finish')?.outcome,'success')
  }finally{await rm(home,{recursive:true,force:true})}
})
test('记录里没有结束信号的卡住派活才查进程：命令行里已无任务名判已中止',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','process-fixture-'))
  try{
    const dir=join(home,'.claude','projects','test');await mkdir(dir,{recursive:true})
    await writeFile(join(dir,'p.jsonl'),JSON.stringify({type:'assistant',timestamp:new Date(now-3600000).toISOString(),sessionId:'p',cwd:home,message:{content:[{type:'tool_use',name:'Bash',id:'x',input:{command:`python run_codex.py --task "${join(home,'Crash_Job.md')}"`}}]}})+'\n')
    const load=(list:string|undefined)=>createDispatchReader(home,undefined,async()=>list).load(now,[])
    assert.equal((await load('python C:/x/run_codex.py --task C:/y/crash_job.md'))[0].status,'stuck')
    assert.equal((await load(undefined))[0].status,'stuck')
    const gone=(await load('explorer.exe'))[0];assert.equal(gone.outcome,'aborted');assert.equal(gone.status,'done')
  }finally{await rm(home,{recursive:true,force:true})}
})

test('迁移只清掉过期的分片和日志，保留快照与当前游标',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','crew-storage-'))
  try{
    const removed:string[]=[]
    const store={keys:async()=>['board.local.v1.3','board.local.v5.7','board.local.logs.v1','board.local.v6.0','board.local.v7.0','board.snapshot.v1'],delete:async(k:string)=>{removed.push(k)},get:async()=>null,set:async()=>{}}
    await createDispatchReader(home).load(now,[],[],store)
    assert.deepEqual(removed,['board.local.v1.3','board.local.v5.7','board.local.logs.v1','board.local.v6.0'])
  }finally{await rm(home,{recursive:true,force:true})}
})

test('v7 的会话游标换算成 v8 不重读；v8 写成功才删 v7，退回旧版再升级也不少算',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','crew-v8-'))
  try{
    const dir=join(home,'.claude','projects','test');await mkdir(dir,{recursive:true});const path=join(dir,'s.jsonl')
    const line=(o:object)=>JSON.stringify(o)+'\n',answer=(id:string,at:number,tokens:number,fast=false)=>line({type:'assistant',timestamp:at,message:{id,content:[],usage:{input_tokens:tokens,output_tokens:0,speed:fast?'fast':'standard'}}})
    const prompt=line({type:'user',timestamp:1,message:{content:'You are working inside Orca. Your task ID is: task_test Your Orca session ID is: orca_session_id:s --dispatch-id ctx_v8'}})
    await writeFile(path,prompt+answer('a',2,100,true)+answer('a',3,120)+answer('b',4,30))
    const values=new Map<string,any>();let failing=false
    const store={get:async(k:string)=>values.get(k)??null,keys:async()=>[...values.keys()],delete:async(k:string)=>{values.delete(k)},set:async(k:string,v:any)=>{if(failing)throw new Error('busy');values.set(k,v)}}
    const row={id:'ctx_v8',sessionId:'s',agent:'claude',title:'t',model:'',effort:'',speed:'',chatId:'',chat:'',workspace:'',branch:'',status:'working' as const,note:'',startedAt:1,at:1,progressAt:1}
    const load=async()=>{const [r]=await createDispatchReader(home).load(now,[],[row],store);return [r.tokens,r.speed]},cursors=(v:number)=>[...values.keys()].filter(k=>k.startsWith(`board.local.v${v}.`))
    assert.deepEqual(await load(),[150,'fast']);assert.deepEqual([cursors(7).length,cursors(8).length],[0,8])
    // 还原成 0.4.7 存的样子：v7 键，逐条记录。
    const legacy=async()=>{for(const k of cursors(8)){
      const list=(await packedGet<any[]>(store,k))!.value
      for(const [,s] of list)for(const [,d] of s.usage.dispatches){d.entries=[{at:2,tokens:100,id:'a',fast:true},{at:3,tokens:120,id:'a',fast:false},{at:4,tokens:30,id:'b',fast:false}];delete d.fastAt}
      values.set(k.replace('v8','v7'),list)
    }}
    await legacy();const v8=new Map([...values].filter(([k])=>k.startsWith('board.local.v8.')));for(const k of v8.keys())values.delete(k)
    // 抹掉已读过的派活标记（字节数不变）：从头重读就会丢掉 tokens。
    await writeFile(path,' '.repeat(Buffer.byteLength(prompt)-1)+'\n'+answer('a',2,100,true)+answer('a',3,120)+answer('b',4,30)+answer('c',5,70))
    failing=true;assert.deepEqual(await load(),[220,'fast']);assert.deepEqual([cursors(7).length,cursors(8).length],[8,0])
    failing=false;assert.deepEqual(await createDispatchReader(home).load(now,[],[row],{...store}).then(([r])=>[r.tokens,r.speed]),[220,'fast']);assert.deepEqual([cursors(7).length,cursors(8).length],[0,8])
    // 退回旧版时它自己重新写了 v7，v8 还停在旧位置：再升级从 v8 接着读。
    for(const [k,v] of v8)values.set(k,v);await legacy();assert.deepEqual(await load(),[220,'fast']);assert.equal(cursors(7).length,0)
  }finally{await rm(home,{recursive:true,force:true})}
})
test('启动器文件名大小写不同的 Codex 执行记录照样认得出',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','case-fixture-'))
  try{
    const path=join(home,'rollout.jsonl')
    await writeFile(path,JSON.stringify({type:'event_msg',timestamp:new Date(now).toISOString(),payload:{type:'item_completed',item:{type:'CommandExecution',id:'x',command:['powershell.exe','-Command','python RUN_CODEX.PY --task C:/test/x.md'],cwd:'file:///C:/test',exit_code:0,aggregated_output:'codex exit=0'}}})+'\n')
    assert.equal((await scanTranscript(path,'codex',now)).calls.get('x')?.[0].exit,0)
  }finally{await rm(home,{recursive:true,force:true})}
})
