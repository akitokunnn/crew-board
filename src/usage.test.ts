import { test, assert } from 'orca/testing'
import { writeFile, appendFile, unlink,stat,utimes } from 'node:fs/promises'
import {join} from 'node:path'
import {parseTranscript,dispatchUsage,claudeTokens,createUsageState,ingestUsage,packDispatch,unpackDispatch,type StoredDispatch} from './usage'
import {fixture} from './fixtures'
const mark=(id:string)=>`You are working inside Orca. Your task ID is: task_test Your Orca session ID is: orca_session_id:session-1 --dispatch-id ${id}`
test('会话重用：只统计明确 dispatch 标记之间的 tokens，不把整会话总用量塞入每行',async()=>{
  const path=join(process.cwd(),'.orca','test-dispatch-usage.jsonl')
  const rec=(at:number,type:string,payload:object)=>({timestamp:new Date(at).toISOString(),type,payload})
  const prompt=(at:number,id:string)=>rec(at,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:mark(id)}]})
  const count=(at:number,n:number)=>rec(at,'event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:n}}})
  await writeFile(path,[prompt(1000,'ctx_a'),count(2000,500),prompt(3000,'ctx_b'),count(4000,900),count(6000,1600)].map(x=>JSON.stringify(x)).join('\n')+'\n')
  try{
    const p=await parseTranscript(path,'codex'),base={...fixture.rows[0],sessionId:'session-1'}
    assert.equal(dispatchUsage(p,{...base,id:'ctx_a',completedAt:2500},'codex').tokens,500)
    assert.equal(dispatchUsage(p,{...base,id:'ctx_b',completedAt:5000},'codex').tokens,400)
    assert.equal(dispatchUsage(p,{...base,id:'ctx_b'},'codex').tokens,1100)
    assert.equal(dispatchUsage(p,{...base,id:'ctx_b',sessionId:'wrong'},'codex').tokens,undefined)
  }finally{await unlink(path)}
})
test('Claude 的重复 message id 只计一次，cache tokens 明确计入',()=>{
  assert.equal(claudeTokens({input_tokens:100,output_tokens:20,cache_read_input_tokens:40,cache_creation_input_tokens:5}),165)
})
test('用量按任意截止时间都与逐条记录的算法一致：流式重写、时间倒退、fast、续做同一派活、存盘重启',()=>{
  // 对照：把每条记录都留下，结算时再筛。
  const reference=(provider:'claude'|'codex',list:{at:number;tokens:number;id:string;fast:boolean}[],end:number)=>{
    const seen=list.filter(e=>e.at<=end),speed=seen.some(e=>e.fast)?'fast':undefined
    if(!seen.length)return {tokens:undefined,speed:undefined}
    if(provider==='codex')return {tokens:seen.at(-1)!.tokens,speed}
    const messages=new Map<string,number>();for(const e of seen)messages.set(e.id,Math.max(messages.get(e.id)??0,e.tokens))
    return {tokens:[...messages.values()].reduce((a,b)=>a+b,0),speed}
  }
  let seed=7;const random=(n:number)=>(seed=(seed*48271)%2147483647)%n
  for(const provider of ['claude','codex'] as const)for(let round=0;round<60;round++){
    let p=createUsageState();const kept:{at:number;tokens:number;id:string;fast:boolean}[]=[],feed=(record:object)=>ingestUsage(p,JSON.stringify(record),provider)
    const start=(id:string)=>feed(provider==='claude'?{timestamp:1,type:'user',message:{content:mark(id)}}:{timestamp:1,type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:mark(id)}]}})
    start('ctx_a')
    for(let i=0;i<40;i++){
      const e={at:100+i*3-random(12),tokens:100+random(5)*10,id:'msg_'+random(12),fast:random(15)===0};kept.push(e)
      if(provider==='claude')feed({timestamp:e.at,type:'assistant',message:{id:e.id,content:[],usage:{input_tokens:e.tokens,output_tokens:0,speed:e.fast?'fast':'standard'}}})
      else{feed({timestamp:e.at,type:'event_msg',payload:{type:'thread_settings_applied',thread_settings:{service_tier:e.fast?'fast':'default'}}});feed({timestamp:e.at,type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:e.tokens}}}})}
      if(i===15)start('ctx_a')
      // 半路存盘再恢复，后面的重复消息仍要认得出。
      if(i===20)p={...p,dispatches:new Map([...p.dispatches].map(([id,d])=>[id,unpackDispatch(JSON.parse(JSON.stringify(packDispatch(d))))]))}
    }
    const row={...fixture.rows[0],id:'ctx_a',sessionId:'session-1'},old=unpackDispatch({sessionId:'session-1',baseline:0,entries:kept.map(e=>provider==='claude'?e:{...e,id:undefined})})
    for(let end=80;end<230;end++){
      const want=reference(provider,kept,end)
      for(const dispatches of [p.dispatches,new Map([['ctx_a',old]])])assert.deepEqual({tokens:undefined,speed:undefined,...dispatchUsage({...p,dispatches},{...row,completedAt:end},provider)},want)
    }
  }
})
test('用量记录不随重复行变多，存盘按列存',()=>{
  const p=createUsageState(),feed=(record:object)=>ingestUsage(p,JSON.stringify(record),'claude')
  feed({timestamp:1,type:'user',message:{content:mark('ctx_a')}})
  for(let i=0;i<30;i++)feed({timestamp:1000+i,type:'assistant',message:{id:'msg_'+Math.floor(i/3),content:[],usage:{input_tokens:50,output_tokens:5}}})
  const d=p.dispatches.get('ctx_a')!;assert.equal(d.entries.length,10)
  const stored:StoredDispatch=packDispatch(d);assert.deepEqual(stored.entries[0],[1000,3,3,3,3,3,3,3,3,3]);assert.deepEqual(unpackDispatch(stored),d)
})
test('超过 64MiB 的会话仍有 tokens；追加只读偏移后的完整行、不重复累计',async()=>{
  const path=join(process.cwd(),'.orca','test-large-usage.jsonl'),record=(at:number,type:string,payload:object)=>JSON.stringify({timestamp:new Date(at).toISOString(),type,payload})
  const prompt=record(1000,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:mark('ctx_large')}]})
  const count=(at:number,tokens:number)=>record(at,'event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:tokens}}})
  await writeFile(path,prompt+'\n'+ 'x'.repeat(65*1024*1024)+'\n'+count(2000,1000)+'\n')
  try{
    const p=await parseTranscript(path,'codex'),old=p.offset;assert.ok(old>64*1024*1024)
    const row={...fixture.rows[0],id:'ctx_large',sessionId:'session-1'};assert.equal(dispatchUsage(p,row,'codex').tokens,1000)
    await appendFile(path,count(3000,1250)+'\n'+count(4000,1500).slice(0,25))
    const next=await parseTranscript(path,'codex',p);assert.equal(next,p);assert.equal(dispatchUsage(next,row,'codex').tokens,1250);assert.ok(next.offset-old<1000)
    const mtime=(await stat(path)).mtime;await appendFile(path,count(4000,1500).slice(25)+'\n');await utimes(path,mtime,mtime);const last=await parseTranscript(path,'codex',next)
    assert.equal(last.offset,(await stat(path)).size);assert.equal(last.dispatches.get('ctx_large')?.entries.length,3);assert.equal(dispatchUsage(last,row,'codex').tokens,1500)
  }finally{await unlink(path)}
})

test('Codex 子代理只有首行时即可显示，不用等它首次回复',async()=>{
  const path=join(process.cwd(),'.orca','test-spawn-head.jsonl')
  await writeFile(path,'{"timestamp":1000,"type": "session_meta","payload":{"id":"child","source":{"subagent":{"thread_spawn":{"parent_thread_id":"parent"}}}}}\n')
  try{const child=await parseTranscript(path,'codex');assert.equal(child.last,1000)}finally{await unlink(path)}
})
