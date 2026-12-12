import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DAY } from './protocol'
import { performance } from 'node:perf_hooks'
import { setImmediate as yieldLoop } from 'node:timers/promises'
export type Provider='codex'|'claude'
export type Cursor={offset:number;mtime:number;size?:number}
export type FileStat={size:number;mtimeMs:number}
// 按字节增量读取；只在新块里找换行，完整行才拼接一次，未完成的尾行下轮重读。
export async function readNewLines(path:string,state:Cursor,s:FileStat,consume:(line:string)=>void,provider?:Provider){
  if(state.mtime===s.mtimeMs&&state.size===s.size)return
  let pending:Buffer[]=[],pendingSize=0
  let sliceAt=performance.now()
  const markers=provider==='codex'?['token_count','thread_settings_applied','Your Orca session ID is:','run_codex.py','run_claude.py','run_gemini.py','function_call_output','custom_tool_call_output','CommandExecution','session_meta','turn_context']:provider==='claude'?['"type":"assistant"','"type":"attachment"','"type":"user"','"type":"custom-title"','"type":"ai-title"','tool_result']:undefined
  if(s.size>state.offset)for await(const data of createReadStream(path,{start:state.offset,end:s.size-1})){
    const chunk=data as Buffer;let from=0,end:number
    while((end=chunk.indexOf(10,from))>=0){
      const part=chunk.subarray(from,end);const line=pending.length?Buffer.concat([...pending,part],pendingSize+part.length):part
      if(line.length<262144||!markers||markers.some(marker=>line.includes(marker)))consume(line.toString('utf8'))
      state.offset+=pendingSize+part.length+1;pending=[];pendingSize=0;from=end+1
      if(performance.now()-sliceAt>=8){await yieldLoop();sliceAt=performance.now()}
    }
    if(from<chunk.length){const rest=chunk.subarray(from);pending.push(rest);pendingSize+=rest.length}
  }
  state.mtime=s.mtimeMs;state.size=s.size
}
const dirs=async(path:string)=>(await readdir(path,{withFileTypes:true}).catch(()=>[])).filter(x=>x.isDirectory()).map(x=>join(path,x.name))
const jsonls=async(path:string)=>(await readdir(path,{withFileTypes:true}).catch(()=>[])).filter(x=>x.isFile()&&x.name.endsWith('.jsonl')).map(x=>join(path,x.name))
async function walk(root:string,depth:number):Promise<string[]>{
  const top=await jsonls(root);if(depth===0)return top
  return [...top,...(await Promise.all((await dirs(root)).map(d=>walk(d,depth-1)))).flat()]
}
const dayPath=(time:number)=>{const d=new Date(time);return [String(d.getFullYear()),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')]}
export function createCatalog(home:string){
  const hot=new Map<string,Provider>(),known=new Set<string>();let sweepAt=0
  const claude=join(home,'.claude','projects'),codex=join(home,'.codex','sessions')
  return {async recent(now:number){
    const found:{path:string;provider:Provider;stat:FileStat}[]=[]
    async function discover(paths:string[],provider:Provider){
      for(const path of paths)if(!known.has(path)){
        known.add(path);try{const s=await stat(path);if(now-s.mtimeMs<DAY)hot.set(path,provider)}catch{/* 文件轮替 */}
      }
    }
    // 旧日期的会话可能 resume 后继续写：每 2 分钟低频补扫，通常仅检查热文件和当天目录。
    if(!sweepAt||now-sweepAt>=120000){
      known.clear();hot.clear();await discover(await walk(claude,4),'claude');await discover(await walk(codex,3),'codex');sweepAt=now
    }else{
      for(const path of await dirs(claude))await discover(await jsonls(path),'claude')
      // 子代理记在 <项目>/<会话>/subagents/ 下；只靠补扫发现的话，几十秒就跑完的子代理整段都看不到。
      for(const [path,provider] of [...hot])if(provider==='claude'&&dirname(dirname(path))===claude)await discover(await jsonls(join(path.slice(0,-'.jsonl'.length),'subagents')),'claude')
      for(const day of [now,now-DAY])await discover(await jsonls(join(codex,...dayPath(day))),'codex')
    }
    for(const [path,provider] of hot){
      try{const s=await stat(path);if(now-s.mtimeMs<DAY)found.push({path,provider,stat:s});else hot.delete(path)}catch{hot.delete(path);known.delete(path)}
    }
    return found
  }}
}
