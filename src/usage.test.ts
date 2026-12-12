import { test, assert } from 'orca/testing'
import { writeFile, appendFile, unlink,stat,utimes } from 'node:fs/promises'
import {join} from 'node:path'
import {parseTranscript,dispatchUsage,claudeTokens,summed} from './usage'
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
  assert.deepEqual(summed([{at:1,id:'a',tokens:100},{at:2,id:'a',tokens:150},{at:3,id:'b',tokens:20,fast:true}]),{tokens:170,speed:'fast'})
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
