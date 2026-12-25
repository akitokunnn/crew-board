import { createReadStream, watch, type FSWatcher } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DAY } from './protocol'
import { performance } from 'node:perf_hooks'
import { setImmediate as yieldLoop } from 'node:timers/promises'
export type Provider='codex'|'claude'
export type Cursor={offset:number;mtime:number;size?:number}
export type FileStat={size:number;mtimeMs:number}
// 每读一块都要等一次异步往返，电脑满载时要十来毫秒：默认 64 KiB 一块只有约 10 MB/s，4 MiB 一块快几十倍。
const CHUNK=4*1024*1024
// 按字节增量读取；只在新块里找换行，完整行才拼接一次，未完成的尾行下轮重读。
export async function readNewLines(path:string,state:Cursor,s:FileStat,consume:(line:string)=>void,provider?:Provider){
  if(state.mtime===s.mtimeMs&&state.size===s.size)return
  let pending:Buffer[]=[],pendingSize=0
  let sliceAt=performance.now()
  // 大行多半是工具输出，最常见的标记排前面，命中就不用再扫整行。
  const markers=provider==='codex'?['function_call_output','custom_tool_call_output','CommandExecution','token_count','thread_settings_applied','Your Orca session ID is:','run_codex.py','run_claude.py','run_gemini.py','session_meta','turn_context']:provider==='claude'?['"type":"user"','"type":"assistant"','"type":"attachment"','tool_result','"type":"custom-title"','"type":"ai-title"']:undefined
  if(s.size>state.offset)for await(const data of createReadStream(path,{start:state.offset,end:s.size-1,highWaterMark:CHUNK})){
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
  const entries=await readdir(root,{withFileTypes:true}).catch(()=>[])
  const top=entries.filter(x=>x.isFile()&&x.name.endsWith('.jsonl')).map(x=>join(root,x.name))
  if(!depth)return top
  const nested=entries.filter(x=>x.isDirectory()).map(x=>walk(join(root,x.name),depth-1))
  return top.concat(...await Promise.all(nested))
}
const dayPath=(time:number)=>{const d=new Date(time);return [String(d.getFullYear()),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')]}
export function createCatalog(home:string){
  const hot=new Map<string,Provider>(),known=new Set<string>();let sweepAt=0
  const claude=join(home,'.claude','projects'),codex=join(home,'.codex','sessions')
  return {async recent(now:number,hints:string[]=[]){
    const found:{path:string;provider:Provider;stat:FileStat}[]=[]
    function discover(paths:string[],provider:Provider){
      for(const path of paths)if(!known.has(path)){known.add(path);hot.set(path,provider)}
    }
    // 旧日期的会话可能 resume 后继续写：每 2 分钟低频补扫，通常仅检查热文件和当天目录。
    if(!sweepAt||now-sweepAt>=120000){
      known.clear();hot.clear();discover(await walk(claude,4),'claude');discover(await walk(codex,3),'codex');sweepAt=now
    }else{
      // 父记录尚未落盘或旧会话刚恢复时，目录列表里可能还找不到它。
      for(const path of hints){
        const provider=path.startsWith(claude)?'claude':'codex'
        hot.set(path,provider)
        if(provider==='claude')hot.set(dirname(dirname(path))+'.jsonl',provider)
      }
      const list=async(paths:string[],provider:Provider)=>{
        for(let i=0;i<paths.length;i+=16)discover((await Promise.all(paths.slice(i,i+16).map(jsonls))).flat(),provider)
      }
      await list(await dirs(claude),'claude')
      // 先找新会话，再查它的子代理目录，避免错过两次轮询之间启动的聊天。
      const children=[...hot].filter(([path,provider])=>provider==='claude'&&dirname(dirname(path))===claude)
      await list(children.map(([path])=>join(path.slice(0,-'.jsonl'.length),'subagents')),'claude')
      await list([now,now-DAY].map(day=>join(codex,...dayPath(day))),'codex')
    }
    // 分批只查一次文件属性，避免全量补扫时排入数千个并发请求。
    const paths=[...hot]
    for(let i=0;i<paths.length;i+=16){
      const batch=paths.slice(i,i+16)
      const stats=await Promise.all(batch.map(([path])=>stat(path).catch(()=>undefined)))
      batch.forEach(([path,provider],index)=>{
        const s=stats[index]
        if(s&&now-s.mtimeMs<DAY)found.push({path,provider,stat:s})
        else{hot.delete(path);if(!s)known.delete(path)}
      })
    }
    return found
  }}
}

// Windows 的 recursive 由系统监视子树，每个根目录只占一个句柄。
// 创建通常是 rename，随后才写入内容；合并同批事件，避免每次追加 tokens 都扫描。
export function watchSessions(home:string,refresh:(paths:string[])=>void){
  const handles=new Map<string,FSWatcher>()
  let timer:ReturnType<typeof setTimeout>|undefined
  const changes=new Set<string>()
  // macOS 会把新文件的连续追加也报成 rename，同一个会话文件只认第一次。
  const created=new Set<string>()
  const isNew=(path:string)=>{if(process.platform!=='darwin')return true;if(created.has(path))return false;created.add(path);return true}
  const schedule=(path:string)=>{
    changes.add(path.replace(/\.meta\.json$/i,'.jsonl'))
    timer??=setTimeout(()=>{timer=undefined;const paths=[...changes];changes.clear();refresh(paths)},100)
    timer.unref()
  }
  function ensure(){
    // Linux 上 Node 递归监听会为每个目录分配监听器，保留定时扫描。
    if(process.platform!=='win32'&&process.platform!=='darwin')return
    for(const root of [join(home,'.claude','projects'),join(home,'.codex','sessions')]){
      if(handles.has(root))continue
      try{
        const handle=watch(root,{recursive:true,persistent:false},(event,name)=>{
          if(!name)return
          if(/(?:^|[/\\])subagents[/\\]agent-[^/\\]+\.meta\.json$/i.test(name)||
             event==='rename'&&/(?:^|[/\\])(?:subagents[/\\]agent-|rollout-)[^/\\]+\.jsonl$/i.test(name)&&isNew(join(root,name)))schedule(join(root,name))
        })
        handle.on('error',()=>{handle.close();handles.delete(root)})
        handles.set(root,handle)
      }catch{/* 尚未创建的目录在下次定时扫描时重试 */}
    }
  }
  ensure()
  return {ensure,close(){clearTimeout(timer);for(const h of handles.values())h.close();handles.clear()}}
}
