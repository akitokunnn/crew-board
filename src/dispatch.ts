import { stat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { DAY, STUCK_AFTER, type BoardRow, type War } from './protocol'
import { claudeTokens,createUsageState,ingestUsage,enrichUsage,packDispatch,promptKey,unpackDispatch,type Parsed } from './usage'
import { createCatalog,readNewLines,type Cursor,type FileStat,type Provider } from './local-transcripts'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { packedGet,packedSet,type CacheStore } from './cache'
import { processCommandLines } from './processes'
import { createCodexTitles } from './subagents'
import { warOf } from './war'

type Executor='codex'|'claude'|'gemini'
export type Invocation={executor:Executor;title:string;model?:string;effort?:string;mode?:string;fast:boolean;workdir?:string;log?:string;brief?:string}
type Run=Invocation&{id:string;identity:string;parent:string;provider:string;startedAt:number;completedAt?:number;exit?:number;commandKey?:string;endedAt?:number;detached?:boolean}
/** session：执行方自己的会话 ID（Codex thread.started、Claude 结果 JSON 的 session_id）。 */
type LogState={completed:boolean;failed?:boolean;tokens?:number;progress?:string;at:number;commandRunning?:boolean;session?:string}
type CustomExec={key:string;runs:Invocation[];foreground:boolean;at:number}
type Transcript=Cursor&{cwd?:string;calls:Map<string,Run[]>;sessionId:string;provider:Provider;usage:Parsed;custom:Map<string,CustomExec>;executed:Map<string,number>}
const MAX_LOG=64*1024*1024
const SCANS=4
const absolute=(p:string|undefined,cwd?:string)=>{
  if(!p)return
  // Git Bash 的 /c/foo 与 Windows C:/foo 是同一个实际路径。
  p=p.replace(/^\/([a-z])\//i,(_,drive)=>`${drive.toUpperCase()}:/`).replace(/^~(?=[\\/]|$)/,homedir())
  if(/[$%]/.test(p))return
  return isAbsolute(p)?resolve(p):cwd?resolve(cwd,p):undefined
}
const titleOf=(p:string)=>basename(p,extname(p)).replace(/_任务书$/,'')
// 丢弃 Bash heredoc / PowerShell here-string 的正文，保留真正执行的命令头。
function withoutTextBodies(command:string){
  let body:{end:string;ps?:boolean;tabs?:boolean}|undefined
  const result:string[]=[]
  for(const line of command.split(/\r?\n/)){
    if(body){
      const candidate=body.ps?line.trimStart():body.tabs?line.replace(/^\t+/,''):line
      if(body.ps?candidate.startsWith(body.end):candidate===body.end){if(body.ps)result.push(candidate.slice(body.end.length));body=undefined}
      continue
    }
    let quote=''
    for(let i=0;i<line.length;i++){
      const c=line[i];if(quote){if(c===quote)quote='';continue}
      const ps=c==='@'?line.slice(i).match(/^@(['"])\s*$/):null
      if(ps){body={end:ps[1]+'@',ps:true};result.push(line.slice(0,i));break}
      const heredoc=c==='<'&&line[i+1]==='<'?line.slice(i).match(/^<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|([\w.-]+))/):null
      if(heredoc){body={end:heredoc[2]??heredoc[3]??heredoc[4],tabs:heredoc[1]==='-'};result.push(line.slice(0,i));break}
      if(c==='"'||c==="'")quote=c
    }
    if(!body)result.push(line)
  }
  return result.join('\n')
}
// 只分词，不运行、插值或解释任何 shell 内容。
function segments(command:string):string[][] {
  const result:string[][]=[];let words:string[]=[],word='',quote=''
  const flush=()=>{if(word){words.push(word);word=''}}
  const cut=()=>{flush();if(words.length){result.push(words);words=[]}}
  for(let i=0;i<command.length;i++){
    const c=command[i]
    if(quote){if(c===quote)quote='';else word+=c;continue}
    if(c==='"'||c==="'"){quote=c;continue}
    if(';|&\n\r'.includes(c)){cut();continue}
    if(words[0]?.toLowerCase()==='start-process'&&(',()'.includes(c)||c==='@'&&command[i+1]==='(')){flush();continue}
    if(/\s/.test(c)){flush();continue}
    word+=c
  }
  cut();return result
}
export function parseInvocations(command:string,cwd?:string):Invocation[] {
  const result:Invocation[]=[],vars=new Map<string,string>()
  const expand=(s:string)=>s.replace(/\$\{?(\w+)\}?/g,(match,key)=>vars.get(key)??match)
  for(let argv of segments(withoutTextBodies(command))){
    argv=argv.map(expand)
    if(argv.length===1&&/^\w+=/.test(argv[0])){const i=argv[0].indexOf('=');vars.set(argv[0].slice(0,i),argv[0].slice(i+1));continue}
    if(argv[0].startsWith('$')&&argv[1]==='='&&argv[2]){vars.set(argv[0].slice(1),argv[2]);continue}
    if(/^(cd|set-location)$/i.test(argv[0])){cwd=absolute(argv.at(-1),cwd)??cwd;continue}
    const first=basename(argv[0]).toLowerCase(),startProcess=first==='start-process'
    if(startProcess) {
      // PowerShell 的字面 ArgumentList（不解释动态表达式）。
      const i=argv.findIndex(x=>x.toLowerCase()==='-argumentlist')
      if(i>=0)argv=[...argv.slice(0,i),...argv.slice(i+1).flatMap(x=>/run_(codex|claude|gemini)\.py.*--task/.test(x)?segments(x).flat():[x])]
    }
    const ix=argv.findIndex(x=>/^run_(codex|claude|gemini)\.py$/i.test(basename(x)))
    if(ix<0)continue
    const python=(s:string)=>/^(python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(basename(s))
    if(ix!==0&&!(python(argv[0])||['env','nohup','start-process'].includes(first))||ix>0&&!argv.slice(0,ix).some(python))continue
    const executor=basename(argv[ix]).match(/^run_(codex|claude|gemini)/i)![1].toLowerCase() as Executor
    const args=argv.slice(ix+1);const passthrough=args.indexOf('--');if(passthrough>=0)args.splice(passthrough)
    const flag=(name:string)=>{const i=args.indexOf(name);return i>=0?args[i+1]:args.find(s=>s.startsWith(name+'='))?.slice(name.length+1)}
    const task=flag('--task');if(!task||args.includes('--dry-run'))continue
    const name=flag('--name'),workdir=absolute(flag('--workdir'),cwd)??cwd
    const brief=task==='-'?undefined:absolute(task,cwd)
    const folder=task==='-'?absolute(flag('--out-dir')??'.',cwd):undefined
    const base=brief?join(dirname(brief),basename(brief,extname(brief))):folder&&name?join(folder,name):undefined
    result.push({executor,title:task==='-'?(name?titleOf(name):'dispatch（stdin）'):titleOf(task),model:flag('--model'),effort:flag('--effort'),mode:flag('--mode')??'full',fast:args.includes('--fast'),workdir,log:base?`${base}_${executor}.log`:undefined,brief})
  }
  return result
}
const resultText=(content:unknown)=>typeof content==='string'?content:Array.isArray(content)?content.map(c=>typeof c==='string'?c:c?.text??'').join('\n'):''
export function applyResult(runs:Run[],output:string,at:number){
  for(const executor of ['codex','claude','gemini'] as const){
    const target=runs.filter(r=>r.executor===executor)
    const matches=[...output.matchAll(new RegExp(`(?:^|\\n)\\s*${executor} exit=(-?\\d+)[^\\r\\n]*`,'g'))]
    for(const [i,r] of target.entries()){
      const m=matches[i];if(!m)break;r.exit=Number(m[1]);r.completedAt=at
      const next=output.slice((m.index??0)+m[0].length).split(/\n\s*(?:codex|claude|gemini) exit=/)[0]
      const log=next.match(/(?:^|\n)log=([^\r\n]+)/)?.[1]?.trim()
      const workdir=m[0].match(/ workdir=(.+)$/)?.[1]?.trim()
      if(log?.toLowerCase().endsWith(`_${executor}.log`)){r.log=absolute(log)??r.log;if(r.title==='dispatch（stdin）')r.title=titleOf(basename(log).replace(new RegExp(`_${executor}\\.log$`),'').replace(/_任务书$/,''))}
      if(workdir)r.workdir=absolute(workdir)??r.workdir
    }
  }
}
export function parseDispatchLog(executor:Executor,raw:string,at:number):LogState {
  let result:LogState={completed:false,at}
  if(executor==='codex'){
    const commands=new Set<string>()
    for(const line of raw.split(/\r?\n/)){
      let j:any;try{j=JSON.parse(line)}catch{continue}
      if(j.type==='thread.started'&&typeof j.thread_id==='string')result.session=j.thread_id
      if(j.type==='turn.completed'){
        const u=j.usage;const tokens=typeof u?.total_tokens==='number'?u.total_tokens:typeof u?.input_tokens==='number'&&typeof u?.output_tokens==='number'?u.input_tokens+u.output_tokens:undefined
        result={...result,completed:true,failed:false,tokens}
      }else if(j.type==='turn.failed'||j.type==='error')result={...result,completed:true,failed:true}
      else if(j.item){
        const item=j.item
        if(item.type==='reasoning')result.progress='正在思考'
        else if(item.type==='agent_message'&&typeof item.text==='string')result.progress=item.text.trim().split(/\r?\n/)[0].slice(0,120)
        else if(item.type==='command_execution'){
          result.progress='执行命令'
          if(j.type==='item.started'&&item.id)commands.add(item.id)
          if(j.type==='item.completed')commands.delete(item.id)
        }
      }
    }
    if(!result.completed&&commands.size)result.commandRunning=true
  }else{
    try{
      const j=JSON.parse(raw.slice(raw.indexOf('{')))
      const failed=executor==='claude'?j.is_error===true:!!j.error
      const complete=failed||(executor==='claude'?typeof j.result==='string':typeof j.response==='string')
      if(complete){
        const modelTokens=Object.values(j.stats?.models??{}).map((m:any)=>m.tokens?.total)
        const tokens=typeof j.usage?.total_tokens==='number'?j.usage.total_tokens:executor==='claude'?claudeTokens(j.usage):modelTokens.length&&modelTokens.every(n=>typeof n==='number')?modelTokens.reduce((a,b)=>a+b,0):undefined
        result={...result,completed:true,failed,tokens,session:typeof j.session_id==='string'?j.session_id:undefined}
      }
    }catch{/* JSON 还没有完整写入 */}
  }
  return result
}
// 真实 CommandExecution 的 cwd 有时为 file:// URI，优先使用执行器记下的 shell argv。
function shellCommand(argv:unknown):string|undefined{
  if(!Array.isArray(argv)||!argv.length)return
  const flag=argv.findIndex(x=>typeof x==='string'&&/^(?:-command|-c|-lc|\/c)$/i.test(x))
  if(flag>=0)return String(argv[flag+1]??'')
  return argv.map(x=>`"${String(x)}"`).join(' ')
}
function actualCwd(s?:string){return s?.startsWith('file:')?fileURLToPath(s):s}
// 只提取真实 exec 工具直接调用的字面 cmd，绝不解释 JS；必须有对应执行结果才登记。
function customCommand(input:string):string|undefined{
  const m=input.match(/^\s*(?:text\(\s*)?await\s+tools\.exec_command\(\s*\{\s*cmd\s*:\s*("(?:\\.|[^"\\])*")/s)
  if(m){try{return JSON.parse(m[1])}catch{return}}
}
const commandKey=(command:string)=>createHash('sha256').update(command).digest('hex')
function foreground(command:string){
  const commands=segments(withoutTextBodies(command))
  return commands.length===1&&!/^(start-process|nohup)$/i.test(basename(commands[0][0]??''))&&!/&\s*$/.test(command)
}
function applyExecution(runs:Run[],isForeground:boolean,output:string,at:number,exit?:number){
  applyResult(runs,output,at)
  // 只有单条前台启动命令才可用 shell 自身退出码；管道、后台、复合命令不冒充 executor 结果。
  if(runs.length===1&&runs[0].completedAt===undefined&&typeof exit==='number'&&isForeground){
    runs[0].exit=exit;runs[0].completedAt=at
  }
}
// 启动命令所在进程已退出（结果另由日志/exit 判定）。
const ended=(runs:Run[]|undefined,at:number)=>{for(const r of runs??[])if(r.completedAt===undefined&&!r.detached)r.endedAt=at}
// 脱离 shell 启动的派活比 shell 活得久，shell 结束不代表它结束。
const detaches=(tool:string,cmd:string)=>/\b(nohup|setsid|start-process|start-job)\b/i.test(cmd)||/^bash$/i.test(tool)&&/(?<![&>|])&(?![&>])/.test(withoutTextBodies(cmd))
const RELEVANT=/run_(codex|claude|gemini)\.py|function_call_output|custom_tool_call_output|CommandExecution|tool_result|task-notification|session_meta|turn_context/
// Codex 会话里还没有派活时，工具输出没有可结算的对象，不必解析。
const CODEX_START=/run_(codex|claude|gemini)\.py|session_meta|turn_context/
function ingest(state:Transcript,line:string,now:number,parse:()=>any){
  if(!RELEVANT.test(line)||state.provider==='codex'&&!state.calls.size&&!state.custom.size&&!CODEX_START.test(line))return
  let j:any;try{j=parse()}catch{return}
  const at=Date.parse(j.timestamp??'');if(!Number.isFinite(at))return
  const addParsed=(id:string,invocations:Invocation[],key:string,startedAt=at)=>{
    if(!id||now-startedAt>=DAY||state.calls.has(id))return
    const runs=invocations.map((r,i)=>({...r,id:`dispatch:${state.sessionId}:${id}:${i}`,identity:`${state.provider}:${id}:${i}`,parent:state.sessionId,provider:state.provider,startedAt,commandKey:key}))
    if(runs.length)state.calls.set(id,runs)
  }
  const add=(id:string,cmd:string,cd?:string,startedAt=at)=>{if(typeof cmd==='string'){const invocations=parseInvocations(cmd,cd??state.cwd);if(invocations.length)addParsed(id,invocations,commandKey(cmd),startedAt)}}
  if(state.provider==='codex'){
    const p=j.payload
    if(j.type==='session_meta'||j.type==='turn_context'){if(typeof p?.cwd==='string')state.cwd=p.cwd;if(j.type==='session_meta'&&p?.id)state.sessionId=p.id}
    if(j.type==='event_msg'&&p?.item?.type==='CommandExecution'&&['item_started','item_completed','item_updated'].includes(p.type)){
      const i=p.item,command=shellCommand(i.command);if(!command)return
      if(!/run_(codex|claude|gemini)\.py/i.test(command))return
      const duration=i.duration?.secs*1000+(i.duration?.nanos??0)/1e6,startedAt=Number.isFinite(duration)?at-duration:at
      const key=commandKey(command);state.executed.set(key,at)
      // 同一 custom call 已由权威 CommandExecution 证实，避免两种记录重复。
      const matched=[...state.custom].filter(([,c])=>c.key===key&&c.at<=startedAt+1000&&c.at>=startedAt-10000).sort((a,b)=>Math.abs(a[1].at-startedAt)-Math.abs(b[1].at-startedAt))[0]
      if(matched){state.calls.delete(matched[0]);state.custom.delete(matched[0])}
      add(i.id,command,actualCwd(i.cwd),startedAt)
      if(p.type==='item_completed'&&state.calls.has(i.id))applyExecution(state.calls.get(i.id)!,foreground(command),resultText(i.aggregated_output),at,i.exit_code)
      return
    }
    if(j.type!=='response_item')return
    if(p?.type==='custom_tool_call'&&p.name==='exec'&&typeof p.input==='string'){
      const cmd=customCommand(p.input);if(cmd){const runs=parseInvocations(cmd,state.cwd);if(runs.length)state.custom.set(p.call_id,{key:commandKey(cmd),runs,foreground:foreground(cmd),at})}
    }
    if(p?.type==='custom_tool_call_output'&&state.custom.has(p.call_id)){
      const c=state.custom.get(p.call_id)!
      if((state.executed.get(c.key)??0)<c.at){
        const outputParts=Array.isArray(p.output)?p.output.map((x:any)=>x.text):[p.output]
        for(const part of outputParts){
          try{const o=JSON.parse(part);if(typeof o.output!=='string')continue
            if(/(?:^|\n)\s*(?:codex|claude|gemini) exit=-?\d+/.test(o.output)||o.session_id!==undefined&&o.session_id!==null||typeof o.exit_code==='number'){addParsed(p.call_id,c.runs,c.key,c.at);if(state.calls.has(p.call_id))applyExecution(state.calls.get(p.call_id)!,c.foreground,o.output,at,o.exit_code)}
          }catch{/* 非真实 exec_command 回执 */}
        }
      }
    }
    if(p?.type==='function_call'&&/(shell_command|exec_command|powershell|bash)$/i.test(p.name??'')){
      try{const a=typeof p.arguments==='string'?JSON.parse(p.arguments):p.arguments;add(p.call_id,a?.command??a?.cmd,a?.workdir??a?.cwd)}catch{/* 非命令 */}
    }
    if(p?.type==='function_call_output'&&state.calls.has(p.call_id))applyResult(state.calls.get(p.call_id)!,resultText(p.output),at)
  }else{
    if(typeof j.cwd==='string')state.cwd=j.cwd
    if(j.sessionId)state.sessionId=j.sessionId
    const content=j.message?.content
    // 后台命令无论完成、失败还是被杀（如超出后台时限），Claude Code 都会写一条 task-notification。
    const notice=j.type==='user'&&resultText(content).match(/<task-notification>[\s\S]*?<tool-use-id>([^<]+)<\/tool-use-id>[\s\S]*?<status>\w+<\/status>/)
    if(notice)ended(state.calls.get(notice[1]),at)
    if(!Array.isArray(content))return
    for(const c of content){
      if(j.type==='assistant'&&c.type==='tool_use'&&/^(Bash|PowerShell)$/i.test(c.name)){add(c.id,c.input?.command,j.cwd);if(detaches(c.name,c.input?.command??''))for(const r of state.calls.get(c.id)??[])r.detached=true}
      if(j.type==='user'&&c.type==='tool_result'&&state.calls.has(c.tool_use_id)){
        const runs=state.calls.get(c.tool_use_id)!,text=resultText(c.content)
        applyResult(runs,text,at)
        // 前台命令的结果返回即进程结束；转入后台的只回一个 ID，要等 task-notification。
        if(!/^Command .*background.*ID: \w+/.test(text))ended(runs,at)
      }
    }
  }
}
// 仅重读新增的完整 JSONL 行；最后一条未写完的保留偏移，下次继续。
export async function scanTranscript(path:string,provider:Provider,now:number,old?:Transcript,fileStat?:FileStat):Promise<Transcript> {
  const s=fileStat??await stat(path);const state:Transcript=old&&s.size>=old.offset?old:{offset:0,mtime:0,calls:new Map(),sessionId:basename(path,'.jsonl'),provider,usage:createUsageState(/[/\\]subagents[/\\]/.test(path)),custom:new Map(),executed:new Map()}
  await readNewLines(path,state,s,line=>{let j:any;const parse=()=>j??=JSON.parse(line);ingest(state,line,now,parse);ingestUsage(state.usage,line,provider,parse)},provider)
  for(const [id,runs] of state.calls){const keep=runs.filter(r=>now-r.startedAt<DAY);if(keep.length)state.calls.set(id,keep);else state.calls.delete(id)}
  for(const [id,c] of state.custom)if(now-c.at>=DAY)state.custom.delete(id)
  for(const [cmd,at] of state.executed)if(now-at>=DAY)state.executed.delete(cmd)
  return state
}
export function rowFromRun(run:Run,log:LogState|undefined,now:number,workspaceId?:string):BoardRow {
  const result=run.completedAt??(log?.completed?log.at:undefined),aborted=result===undefined&&run.endedAt!==undefined
  const end=result??run.endedAt,failed=run.exit!==undefined?run.exit!==0:log?.failed===true
  const at=log?.at??run.startedAt,limit=run.executor==='codex'&&!log?.commandRunning?STUCK_AFTER:3*60*60*1000
  const status=end!==undefined?'done':now-at>=limit?'stuck':'working'
  const progress=status==='stuck'?['可能已中断',log?.progress].filter(Boolean).join(' · '):status==='working'?log?.progress:undefined
  return {id:run.id,title:run.title,agent:`dispatch·${run.executor}`,model:run.model??'',effort:run.effort??'',speed:run.fast?'fast':'',tokens:log?.tokens,chatId:`dispatch:${run.parent}`,chat:`dispatch · ${run.provider}`,workspace:run.workdir??'',branch:'',workspaceId,status,outcome:aborted?'aborted':end!==undefined?(failed?'failed':'success'):undefined,progress,note:[`模式：${run.mode??''}`,run.log&&`日志：${run.log}`,progress].filter(Boolean).join('\n'),startedAt:run.startedAt,completedAt:end,at:end??at,progressAt:at,since:end===undefined?at:undefined}
}
// 游标与摘要只供重启后少读字节；storage 是一个整文件，活跃会话每轮都在长，最多每 saveMs 写一次。
export function createDispatchReader(home=homedir(),saveMs=5*60000,listProcesses=processCommandLines){
  const transcripts=new Map<string,Transcript>(),logs=new Map<string,{mtime:number;state:LogState}>(),catalog=createCatalog(home),codexTitles=createCodexTitles(home)
  // v7：新增子代理被打断的标记，旧游标已越过这些行，换键重读并清掉旧键。
  // entries 改成按列存时没换键：旧数据能原样换算（unpackDispatch），换键反而要所有人把几 GB 会话从头重读一遍。
  const shardCount=8,keyOf=(i:number)=>`board.local.v7.${i}`,saved=new Map<number,string>(),logKey='board.local.logs.v2'
  const serial=(s:Transcript)=>({...s,calls:[...s.calls],custom:[...s.custom],executed:[...s.executed],usage:{...s.usage,dispatches:[...s.usage.dispatches].map(([id,d])=>[id,packDispatch(d)] as const)}})
  type Stored=ReturnType<typeof serial>
  const hydrate=(s:Stored):Transcript=>({...s,calls:new Map(s.calls),custom:new Map(s.custom),executed:new Map(s.executed),usage:{...s.usage,dispatches:new Map(s.usage.dispatches.map(([id,d])=>[id,unpackDispatch(d)]))}})
  let restored=false,savedLogs=''
  async function restore(store?:CacheStore){
    if(restored||!store)return;restored=true
    // 列键后只删除旧分片，不把整份旧会话摘要读进 worker。
    if(store.keys&&store.delete)for(const key of await store.keys().catch(()=>[])){
      if(/^board\.local\.(v[1-6]\.\d+|logs\.v1)$/.test(key))await store.delete(key).catch(()=>{})
    }
    for(let i=0;i<shardCount;i++){
      const stored=await packedGet<[string,Stored][]>(store,keyOf(i));if(!stored)continue
      for(const [path,state] of stored.value)transcripts.set(path,hydrate(state))
      // 旧版没压缩的不记成已存，下次保存时换成压缩的。
      if(stored.packed)saved.set(i,JSON.stringify(stored.value))
    }
    const storedLogs=await packedGet<[string,{mtime:number;state:LogState}][]>(store,logKey);if(storedLogs){for(const [path,entry] of storedLogs.value)logs.set(path,entry);if(storedLogs.packed)savedLogs=JSON.stringify(storedLogs.value)}
  }
  // 任务书只读一次（按 mtime 缓存）：摘要用来认出启动器起的会话，war 标记决定它归哪个 War Room。
  const briefs=new Map<string,{mtime:number;key:string;war?:War}>()
  async function briefOf(path?:string){
    if(!path)return
    try{
      const s=await stat(path),cached=briefs.get(path);if(cached?.mtime===s.mtimeMs)return cached
      const text=await readFile(path,'utf8'),brief={mtime:s.mtimeMs,key:promptKey(text),war:warOf(text)};briefs.set(path,brief);return brief
    }catch{/* 任务书已移走或用 stdin 交付 */}
  }
  // 启动器经 stdin 把任务书交给 claude -p，那次会话的首条用户消息就是任务书原文；结束前日志里还没有 session_id，
  // 靠任务书内容、工作目录和开始时间认出它。
  function launchedSession(r:Run,key?:string){
    if(r.executor!=='claude'||!key)return
    const same=(a?:string,b?:string)=>!!a&&!!b&&resolve(a).toLowerCase()===resolve(b).toLowerCase()
    return [...transcripts.values()].map(t=>t.usage).filter(u=>u.prompt===key&&u.sessionId&&u.first!==undefined&&u.first>=r.startedAt-60000&&(!r.workdir||same(u.cwd,r.workdir)))
      .sort((a,b)=>a.first!-b.first!)[0]?.sessionId
  }
  const sessionWar=(provider:string,id:string)=>[...transcripts.values()].find(t=>t.provider===provider&&t.usage.sessionId===id)?.usage.war
  let persistedAt=0
  async function persist(store?:CacheStore){
    if(!store||Date.now()-persistedAt<saveMs)return
    persistedAt=Date.now()
    const shards=Array.from({length:shardCount},()=>[] as [string,Stored][])
    for(const [path,s] of transcripts){const bucket=parseInt(commandKey(path).slice(0,2),16)%shardCount;shards[bucket].push([path,serial(s)])}
    for(let i=0;i<shardCount;i++){const sig=JSON.stringify(shards[i]);if(sig!==saved.get(i)&&await packedSet(store,keyOf(i),sig))saved.set(i,sig)}
    const logEntries=[...logs],sig=JSON.stringify(logEntries);if(sig!==savedLogs&&await packedSet(store,logKey,sig))savedLogs=sig
  }
  return {async load(now:number,workspaces:{id:string;path?:string;name?:string}[],orcaRows:BoardRow[]=[],store?:CacheStore,hints?:string[]):Promise<BoardRow[]>{
    await restore(store)
    const seen=new Set<string>(),runs:Run[]=[]
    const files=await catalog.recent(now,hints),states:(Transcript|undefined)[]=[];let next=0
    // 几份会话同时读，一份在等磁盘时另一份在解析；结果仍按目录顺序合并。
    await Promise.all(Array.from({length:SCANS},async()=>{
      while(next<files.length){const i=next++,{path,provider,stat:s}=files[i];seen.add(path);states[i]=await scanTranscript(path,provider,now,transcripts.get(path),s).catch(()=>undefined/* 本机记录被删除/轮替 */)}
    }))
    files.forEach(({path},i)=>{const state=states[i];if(state){transcripts.set(path,state);for(const list of state.calls.values())runs.push(...list.filter(r=>now-r.startedAt<DAY))}})
    for(const path of transcripts.keys())if(!seen.has(path))transcripts.delete(path)
    const unique=new Map<string,Run>(),latest=new Map<string,Run>(),key=(path:string)=>process.platform==='win32'?path.toLowerCase():path
    for(const r of runs){const old=unique.get(r.identity);if(!old||old.completedAt===undefined&&r.completedAt!==undefined)unique.set(r.identity,r)}
    for(const r of unique.values())if(r.log&&(!latest.has(key(r.log))||latest.get(key(r.log))!.startedAt<r.startedAt))latest.set(key(r.log),r)
    const rows:BoardRow[]=[],shown:[Run,BoardRow][]=[];let processes:Promise<string|undefined>|undefined
    for(const r of unique.values()){
      // 同一 log 被重派覆盖，未能独立结算的旧行不显示；无日志路径又无退出证据也不判卡。
      if(r.completedAt===undefined&&(!r.log||latest.get(key(r.log))!==r))continue
      let log:LogState|undefined
      if(r.log&&latest.get(key(r.log))===r){
        try{const s=await stat(r.log);if(s.mtimeMs>=r.startedAt&&s.size<=MAX_LOG){const cached=logs.get(r.log);if(cached?.mtime===s.mtimeMs)log=cached.state;else{log=parseDispatchLog(r.executor,await readFile(r.log,'utf8'),s.mtimeMs);logs.set(r.log,{mtime:s.mtimeMs,state:log})}}}catch{/* 尚无日志，按启动时间 */}
        try{const err=await stat(r.log.replace(/\.log$/,'.err.log'));if(err.mtimeMs>=r.startedAt&&!log?.completed)log={...log,completed:false,at:Math.max(log?.at??r.startedAt,err.mtimeMs)}}catch{/* 无 stderr 活动 */}
      }
      const workspace=workspaces.find(w=>w.path&&r.workdir&&resolve(w.path).toLowerCase()===resolve(r.workdir).toLowerCase())
      let row=rowFromRun(r,log,now,workspace?.id)
      // 记录里没有结束信号（会话崩溃、外部强杀）时才查进程：命令行里已没有这个任务名即视为已退出。
      if(row.status==='stuck'&&r.log){
        const name=basename(r.log).replace(/_(codex|claude|gemini)\.log$/i,'').toLowerCase(),list=await (processes??=listProcesses())
        if(list!==undefined&&!list.toLowerCase().includes(name)){r.endedAt=row.progressAt;row=rowFromRun(r,log,now,workspace?.id)}
      }
      // 启动器把最终回复写到 <brief>_last.md，结束后且确是本次写的才算报告。
      if(row.outcome!=='aborted'&&row.status==='done'&&r.log){const last=r.log.replace(/_(codex|claude|gemini)\.log$/i,'_last.md');try{if(last!==r.log&&(await stat(last)).mtimeMs>=r.startedAt)row.reportPath=last}catch{/* 没有最终回复 */}}
      const brief=await briefOf(r.brief),session=log?.session??launchedSession(r,brief?.key)
      if(session&&r.executor!=='gemini')row.transcript=`${r.executor}:${session}`
      const war=brief?.war??(session?sessionWar(r.executor,session):undefined);if(war)row.war=war
      rows.push(row);shown.push([r,row])
    }
    // 中止的派活若有同目录、同前缀（如 x_go → x_finish）的后续派活成功完成，标出接手者。
    for(const [r,row] of shown)if(row.outcome==='aborted'&&r.log){
      const prefix=r.title.replace(/_[^_]+$/,''),dir=key(dirname(r.log))
      row.takenOverBy=shown.find(([s,other])=>other.outcome==='success'&&s.startedAt>r.startedAt&&s.log&&key(dirname(s.log))===dir&&(s.title===prefix||s.title.startsWith(prefix+'_')))?.[0].title
    }
    for(const path of logs.keys())if(!latest.has(key(path)))logs.delete(path)
    for(const path of briefs.keys())if(![...unique.values()].some(r=>r.brief===path))briefs.delete(path)
    const enriched=await enrichUsage([...orcaRows,...rows],[...transcripts].map(([path,s])=>({path,provider:s.provider,usage:s.usage})),workspaces,now,await codexTitles())
    await persist(store)
    return enriched
  }}
}
