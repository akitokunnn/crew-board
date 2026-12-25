import type { OrcaWorkerApi } from 'orca/worker'
import { homedir } from 'node:os'
import { watchSessions } from './local-transcripts'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Source, SourceResult } from './data'
import { createHostsSource, type HostsSource } from './hosts'
import { createHistory } from './history-store'
import { ownState } from './activity'
import { EMPTY, counts, isRecent, longAway, recall, activeStatus, mainWorking, workingTotal, running, visibleRows, publicRows, type BoardRow, type MainSession, type Snapshot, type Status } from './protocol'
import { language, t, setLanguage, type Language } from './i18n'
import { LOCALE_KEY } from './cache-key'
import { SNAPSHOT_KEY,cacheGet,cacheSet,cleanJson,protectView } from './cache'

// Orca 把派活、进度、worker_done、bot 任务写在这三个 SQLite 里；只 stat 它们当「该刷新了」的提示，不读内容。
// macOS 上 bot 的两个库平时没有 -wal，写入直接落在主文件，所以两种都看。
export const orcaDataFiles=(dir=process.platform==='darwin'?join(homedir(),'Library','Application Support','orca'):join(process.env.APPDATA??'','orca'))=>['orchestration.db-wal','bot-work.sqlite-wal','bot-items.sqlite-wal',...process.platform==='darwin'?['bot-work.sqlite','bot-items.sqlite']:[]].map(f=>join(dir,f))
const fileSignature=async(files:string[])=>(await Promise.all(files.map(f=>stat(f).then(s=>`${s.mtimeMs}/${s.size}`,()=>'')))).join('|')
// 状态栏「主会话 + 派出去的 在干」；只有一类时只写总数（总数总是对的），细分看悬停；卡住为 0 不写。
export function barText(main:number,working:number,stuck:number,mark:string,lang:Language){
  const total=workingTotal(main,working)
  return `${total}${mark} ${t('在干',lang)}${stuck?` · ${stuck}${mark} ${t('卡住',lang)}`:''}`
}
export type WorkerOptions={home?:string;files?:string[];watchMs?:number;debounceMs?:number;fallbackMs?:number;localMs?:number;burstMs?:number;activityMs?:number;saveMs?:number;recheckMs?:number}

export function createWorker(source:Source&Partial<HostsSource>,options:WorkerOptions={}){
  const {files=orcaDataFiles(),watchMs=1000,debounceMs=500,fallbackMs=3*60000,localMs=30000,burstMs=1000,activityMs=5000,saveMs=5*60000,recheckMs=10000}=options
  let sessions:ReturnType<typeof watchSessions>|undefined
  const timers=new Set<ReturnType<typeof setTimeout>>();let stopped=false
  const later=(fn:()=>void,ms:number)=>{const t=setTimeout(()=>{timers.delete(t);fn()},ms);t.unref?.();timers.add(t);return t}
  return {
    activate(orca:OrcaWorkerApi){
      stopped=false
      let lang=language();const tr=(key:Parameters<typeof t>[0])=>t(key,lang)
      let raw:BoardRow[]=[],snapshot:Snapshot=EMPTY,bar='',posted='',pending:{key:string;run:Promise<void>}|undefined,again:number|undefined,lastCoreAt=0
      // 后台的整轮从上一轮读完（失败也算）起隔满 recheckMs；behind：正在读时又来了变化，读完再排。
      let readAt=0,behind=false,recheck:ReturnType<typeof setTimeout>|undefined
      const unplan=()=>{if(recheck){clearTimeout(recheck);timers.delete(recheck);recheck=undefined}}
      const rested=()=>Date.now()>=readAt+recheckMs
      const plan=(ms=0)=>{unplan();recheck=later(()=>{recheck=undefined;if(rested())void refresh(2);else plan()},Math.max(ms,readAt+recheckMs-Date.now()))}
      // 手动刷新要求下一次读取不用缓存（如 bot 列表），由真正开始读的那一轮取走。
      let fresh=false
      // 每台主机（及全部模式）各存一份快照，换过去先显示它；读完时已不在看这台的结果直接丢掉。
      // 本机沿用原来的 key；全部主机的 key 是 ALL_SNAPSHOT_KEY，面板首屏先读它。
      const viewKey=()=>source.viewKey?.()??'',snapshotKey=(key:string)=>key?`${SNAPSHOT_KEY}:${key}`:SNAPSHOT_KEY
      const history=createHistory(orca.storage,message=>orca.log(message))
      // blank 表示当前主机还没有任何数据，允许先推快速列表。
      let blank=false,revision=0
      let saved={structure:'',full:'',at:0}
      // 官方状态事件比上一次 Orca 读取新时覆盖其状态，直到下一次读取更新。
      const overrides=new Map<string,{status:Status;at:number}>()
      // 事件也按终端和会话记着：它可能属于还没读到的新派活，或正在读的那一轮已换成同一会话的续派，读到后要用上。
      const sessionEvents=new Map<string,{state:string|undefined;at:number}>()
      const eventOf=(...keys:(string|undefined)[])=>keys.flatMap(k=>k&&sessionEvents.get(k)||[]).sort((a,b)=>b.at-a.at)[0]
      // 包括没显示的空闲会话，它一开始干就能马上列出来。
      let known:MainSession[]=[]
      const structureOf=(s:Snapshot)=>JSON.stringify([s.rows.map(r=>[r.id,r.status,r.outcome,r.completedAt,r.reportPath,r.title,r.takenOverBy,r.subagents?.map(s=>[s.id,s.status]),r.war?.id,r.lead,r.owner]),s.sessions?.map(s=>[s.host,s.id,s.title,s.status,s.asks]),s.behind?.map(b=>[b.host,b.offline,b.slow]),Object.keys(s.seen??{})])
      // 只是上次看到的行，历史里已经记了完成，就以完成为准。
      const unfinished=(rows:BoardRow[])=>rows.filter(r=>r.status!=='last-seen'||!history.finished(r))
      // behind 里的主机显示的是旧数据，不能拿来改历史。
      const remember=(s:Snapshot)=>history.remember(s.rows.filter(r=>!r.host||!s.behind?.some(b=>b.host===r.host)))
      const useLocale=(locale:string)=>{lang=language(locale);setLanguage(locale)}
      const restored=(async()=>{
        protectView(orca.storage,snapshotKey(viewKey()))
        // worker 问不到 Orca 的界面语言，只能记住面板上次报的，不然每次启动都先按系统语言来。
        const locale=await cacheGet<string>(orca.storage,LOCALE_KEY);if(locale)useLocale(locale)
        const stored=await cacheGet<Snapshot>(orca.storage,snapshotKey(viewKey()))??await cacheGet<Snapshot>(orca.storage,SNAPSHOT_KEY),cached=stored&&recall(stored)
        await remember({...cached,rows:cached?.rows.filter(r=>!running(r))??[],updatedAt:null})
        if(cached?.updatedAt){raw=unfinished(visibleRows(cached.rows,Date.now(),false));known=cached.sessions??[];snapshot={...cached,rows:raw,fromCache:true,enriching:true};saved={structure:structureOf(cached),full:JSON.stringify([cached.rows,cached.sessions,cached.seen]),at:Date.now()}}
      })()
      void source.prepare?.(orca).catch(()=>{})
      // 内容没变不推送、不改状态栏；面板里的时长由面板自己的分钟时钟重算。
      const publish=async(error?:string)=>{
        // 刚启动还没读到配对主机列表时，沿用缓存里的机器名，不然标题会露出环境 ID。
        const view=source.view?.(),host=view?.mode==='all'&&!view.names&&snapshot.host?.mode==='all'?snapshot.host:view
        snapshot=cleanJson({ ...snapshot,rows:publicRows(visibleRows(raw,Date.now(),false)),error,host,scope:viewKey()||undefined }) as Snapshot
        const sig=JSON.stringify({...snapshot,updatedAt:0,seen:undefined});if(sig!==posted){orca.panels.post('board.changed',snapshot);posted=sig}
        const c=counts(snapshot.rows),main=snapshot.sessions?.filter(mainWorking).length??0,behind=snapshot.behind?.filter(b=>b.slow?!isRecent(b.at):!b.offline||!longAway(b.at)).map(b=>b.name).join(tr('、')),partial=!!snapshot.warnings?.length||!!behind,ready=snapshot.updatedAt!==null
        const text=ready?barText(main,c.working,c.stuck,error||partial?'*':'',lang):`— ${tr('在干')}`
        const tooltip=(ready?tr('{} 个主会话在跑，派出去 {} 个').replace('{}',String(main)).replace('{}',String(c.working))+tr('；'):'')+(error?tr('读取失败，* 为上次数据'):behind?tr('* {} 现在没读到，未计入').replace('{}',behind):partial?tr('* 部分来源受限'):snapshot.fromCache?tr('缓存，正在刷新'):tr('点击打开 Crew'))+tr('；在干不含空闲和等待；普通活动 15 分钟、外派长命令及 Claude/Gemini 3 小时无动静')
        const barSig=JSON.stringify({text,tooltip});if(barSig!==bar){await orca.host.call('statusBar.update',{id:'working',text,tone:'accent',tooltip});bar=barSig}
      }
      // agent 每动一下就来一个事件，一次推送是整份看板：状态变了立刻推，扎堆时每 burstMs 最多一次；没变的攒 activityMs。
      let nudge:{timer:ReturnType<typeof setTimeout>;due:number}|undefined,nudged=0
      const dropNudge=()=>{if(nudge){clearTimeout(nudge.timer);timers.delete(nudge.timer);nudge=undefined}}
      const publishEvent=async(changed:boolean):Promise<void>=>{
        const now=Date.now(),due=changed?nudged+burstMs:now+activityMs
        if(nudge&&nudge.due<=due)return
        dropNudge()
        if(due<=now){nudged=now;return publish(snapshot.error)}
        nudge={due,timer:later(()=>{nudge=undefined;if(changed)nudged=Date.now();void publish(snapshot.error)},due-now)}
      }
      // 缓存只供首屏：状态/行变化立即写，只有 tokens、进度或配对主机的读取时刻变化时最多每 saveMs 写一次。
      const notes=(r:SourceResult)=>({warnings:r.warnings,limits:r.limits,behind:r.behind,seen:r.seen})
      const save=async()=>{
        void remember(snapshot)
        const full=JSON.stringify([snapshot.rows,snapshot.sessions,snapshot.seen]),structure=structureOf(snapshot),now=Date.now()
        if(structure===saved.structure&&(full===saved.full||now-saved.at<saveMs))return
        const state=saved
        // 没存进去的等着补写，之后即使变回上次存过的样子也要再交一次，不然补写的是过时的。
        const ok=await cacheSet(orca.storage,snapshotKey(viewKey()),snapshot);if(state===saved)saved=ok?{structure,full,at:now}:{structure:'',full:'',at:0}
      }
      function setRows(rows:BoardRow[],observedAt:number){
        for(const [id,o] of overrides)if(o.at<=observedAt)overrides.delete(id)
        raw=visibleRows(unfinished(rows).map(r=>{
          if(r.host||r.status==='done')return r
          const e=eventOf(r.paneKey,r.sessionId),o=overrides.get(r.id)??(e&&e.at>observedAt?{status:activeStatus(e.state,false,r.status==='waiting-coordinator'&&e.state==='done'),at:e.at}:undefined)
          return o?{...r,status:o.status,activityAt:undefined,at:o.at,since:o.at}:r
        }),observedAt)
      }
      function setSessions(sessions:MainSession[]|undefined,observedAt:number){
        for(const [id,event] of sessionEvents)if(event.at<=observedAt)sessionEvents.delete(id)
        if(!sessions)return
        known=sessions.map(s=>{
          const event=s.host?undefined:eventOf(s.paneKey,s.id)
          return event?{...s,status:event.state==='working'?'working':event.state==='done'?'idle':'waiting-person'}:s
        })
        return known.filter(s=>s.status!=='idle'||raw.some(r=>r.host===s.host&&r.owner===s.id&&running(r)))
      }
      // 同一台主机只跑一轮，期间再要刷新就排一轮；换了主机不等旧主机那轮读完。
      // level：2 完整读一轮，1 只重读本机会话，0 只拿已读到的重拼。
      const refresh=(level:0|1|2):Promise<void>=>{
        const at=viewKey(),epoch=revision
        if(pending?.key===at){if(level===2&&!fresh)behind=true;else again=Math.max(level,again??0);return pending.run}
        again=undefined
        // 有 bot 主机不可达时，1 也会整轮重读：刚读完的话只重拼。
        if(level===1&&!rested())level=0
        // 这一轮会读到之前的所有变化，排着的不用再跑。
        if(level===2){behind=false;unplan()}
        const began=Date.now();let full=level===2
        const wanted=()=>!stopped&&epoch===revision&&at===viewKey()
        const run:Promise<void>=(async()=>{
          await restored
          const manual=level===2&&fresh;if(manual)fresh=false
          try{
            const result=await source.load(orca,async first=>{
              // 只有完全没有快照时才先推 Orca 快速列表；已有快照时整轮完成再替换。
              if(stopped||epoch!==revision||at!==viewKey()||snapshot.updatedAt!==null&&!blank)return
              blank=false;setRows(first.rows,first.observedAt);snapshot={...snapshot,sessions:setSessions(first.sessions,first.observedAt),updatedAt:Date.now(),...notes(first),fromCache:false,enriching:true};await publish()
            },{core:level===2,...level===0&&{rebuild:true},fresh:manual,wanted,filled:()=>{if(wanted())void refresh(0)},late:async result=>{
              // 全部主机模式下慢主机晚到：只换远程部分，本机行和主会话保留文件事件之后的最新状态。
              if(stopped||epoch!==revision||at!==viewKey())return
              setRows([...raw.filter(r=>!r.host),...result.rows.filter(r=>r.host)],result.observedAt)
              snapshot={...snapshot,sessions:setSessions([...known.filter(s=>!s.host),...result.sessions?.filter(s=>s.host)??[]],0),...notes(result),updatedAt:Date.now()}
              await publish(snapshot.error);if(!stopped&&epoch===revision&&at===viewKey())await save()
            }})
            if(level===1&&result.observedAt>=began)full=true
            // 跟随的主机解除了配对，读取时已改回本机。
            if(!stopped&&epoch===revision&&at!==viewKey())return void switchHost()
            if(stopped||epoch!==revision)return
            blank=false
            if(level===2)lastCoreAt=Date.now()
            setRows(result.rows,result.observedAt);snapshot={...snapshot,sessions:setSessions(result.sessions,result.observedAt),updatedAt:Date.now(),...notes(result),fromCache:false,enriching:false}
            // 推送期间可能换了主机，这份结果不能存到新主机名下。
            await publish();if(!stopped&&epoch===revision&&at===viewKey())await save()
          }catch(e){if(!stopped&&epoch===revision&&at===viewKey()){snapshot={...snapshot,enriching:false};await publish(e instanceof Error?e.message:String(e))}}
        })().finally(()=>{
          if(full)readAt=Date.now()
          if(pending?.run!==run)return
          pending=undefined
          if(again!==undefined&&!stopped){const next=again as 0|1|2;again=undefined;void refresh(next)}
          if(behind&&!stopped){behind=false;plan()}
        })
        pending={key:at,run}
        return run
      }
      // 文件事件只补本机行，不能等慢主机，也不能为它重复查询全部主机。
      const changes=new Set<string>()
      let reading=false
      const changed=async(paths:string[]):Promise<void>=>{
        await restored
        if(stopped||viewKey()&&viewKey()!=='all')return
        if(!source.localRows)return refresh(1)
        for(const path of paths)changes.add(path)
        if(reading)return
        reading=true
        const hints=[...changes]
        changes.clear()
        try{
          const before=raw
          // 活动时间是上次读 Orca 时的，不能拿现在的时间去比，不然没卡的也会判成卡住。
          const base=before.filter(r=>!r.host&&!r.group&&!r.id.startsWith('dispatch:')&&!r.id.startsWith('subagent:')).map(r=>({...r,activityAt:undefined,subagents:undefined}))
          const rows=await source.localRows(orca,base,hints)
          if(stopped)return
          if(before!==raw){for(const path of hints)changes.add(path);return}
          const next=visibleRows([...before.filter(r=>r.host),...rows],Date.now())
          raw=next
          snapshot={...snapshot,updatedAt:Date.now()}
          await publish(snapshot.error)
          if(next===raw&&!stopped&&!snapshot.fromCache&&!snapshot.enriching)await save()
        }catch(e){orca.log('[crew] '+String(e))}
        finally{reading=false;if(changes.size)void changed([])}
      }
      if(options.home||source.localRows)sessions=watchSessions(options.home??homedir(),paths=>void changed(paths))
      // 本机会话每 localMs 兜底；Orca CLI 在数据文件变化或兜底间隔到了才跑。
      const refocus=(now:boolean)=>void source.refocus?.(orca,now).then(moved=>moved&&!stopped?switchHost():undefined).catch(e=>orca.log('[crew] '+String(e)))
      const tick=async()=>{sessions?.ensure();refocus(false);await refresh(rested()&&(watching===false||Date.now()-lastCoreAt>=fallbackMs)?2:1);if(!stopped)later(()=>void tick(),localMs)}
      let watching:boolean|undefined,lastSig=''
      const watch=async()=>{
        const sig=await fileSignature(files)
        if(stopped)return
        // 一个文件都 stat 不到就退回每轮都跑 CLI 的定时轮询。
        watching=sig.replace(/\|/g,'')!==''
        if(watching&&lastSig&&sig!==lastSig)plan(debounceMs)
        lastSig=sig;later(()=>void watch(),watchMs)
      }
      // 读取路径只返回已经发布的内存快照，即使缓存恢复/后台刷新尚未结束也不等待或启动查询。
      orca.panels.handle('board.locale',async (input)=>{
        await restored
        const {locale}=input as {locale:string},before=lang
        useLocale(locale);await publish(snapshot.error)
        // 警告等文字在读取时就写成了当时的语言，换了语言要重读。
        if(lang!==before){void cacheSet(orca.storage,LOCALE_KEY,locale);void refresh(2)}
        return {ok:true}
      })
      orca.panels.handle('board.get',()=>snapshot)
      // 手动刷新：完整读一轮（含 Orca CLI）。已有一轮在读时它可能早于点击，等它后面补的那轮读完再返回。
      orca.panels.handle('board.refresh',async()=>{await restored;sessions?.ensure();refocus(true);fresh=true;await refresh(2);if(pending)await pending.run;return {ok:true}})
      const findRow=async(id:string,host?:string)=>{await restored;return raw.find(r=>r.id===id&&r.host===host)??await history.find(id,host)}
      orca.panels.handle('board.open',async({id,host})=>{
        const row=await findRow(id,host);if(!row)return {ok:false,error:tr('任务已不在看板中')}
        try{const target=await source.open(orca,row);return {ok:true,target}}catch(e){return {ok:false,error:e instanceof Error?e.message:String(e)}}
      })
      // 有报告文件就在 Orca 编辑器里打开；否则把报告正文给面板展开。
      orca.panels.handle('board.report',async({id,host})=>{
        const row=await findRow(id,host);if(!row)return {error:tr('任务已不在看板中')}
        let error:string|undefined
        const path=!row.host&&(row.reportPath??(await history.find(id,host))?.reportPath)
        if(path&&source.openReport){
          if(!await stat(path).then(s=>s.isFile(),()=>false))error=tr('报告文件已移动或删除')
          else try{await source.openReport(orca,path);return {opened:true}}catch(e){error=tr('打开报告失败：')+(e instanceof Error?e.message:String(e))}
        }
        const summaryOnly=!raw.includes(row)&&row.report&&!row.reportPath
        return cleanJson({subject:row.report?.subject,body:summaryOnly?tr('历史只保留报告标题，正文请到 Orca 事项查看。'):row.report?.body,path:path||undefined,error})
      })
      orca.commands.register('board.open',()=>source.openPanel())
      // 换了要看的主机：旧主机的行立即撤下，换成新主机上次的快照（没有就清空），再读新主机。
      // updatedAt 取现在：面板只收比手上新的推送。
      const switchHost=async()=>{
        const key=viewKey(),before=raw,beforeSessions=snapshot.sessions;raw=[];known=[];overrides.clear();sessionEvents.clear();saved={structure:'',full:'',at:0}
        const epoch=++revision;pending=undefined;again=undefined
        // 旧主机攒着没推的不能在新主机名下推出去。
        dropNudge();nudged=0
        protectView(orca.storage,snapshotKey(key))
        // 内存里读过的比存盘的新。
        const live=source.current?.(),stored=live?undefined:await cacheGet<Snapshot>(orca.storage,snapshotKey(key))
        const cached:Snapshot|undefined=live?{rows:live.rows,sessions:live.sessions,...notes(live),updatedAt:Date.now()}:stored&&recall(stored)
        if(stopped||key!==viewKey()||revision!==epoch)return
        blank=!cached?.updatedAt
        if(cached?.updatedAt){raw=unfinished(visibleRows(cached.rows,Date.now(),false));if(!live)saved={structure:structureOf(cached),full:JSON.stringify([cached.rows,cached.sessions,cached.seen]),at:Date.now()}}
        // 首次切到全部主机还没有快照：手上的行本来就在范围内，先留着，不然要空白到本机冷扫描读完。
        else if(key==='all')raw=before
        snapshot={rows:raw,sessions:setSessions(cached?.sessions??(key==='all'?beforeSessions:undefined),0),warnings:cached?.warnings??[],limits:cached?.limits,behind:cached?.behind,seen:cached?.seen,fromCache:!blank,enriching:true,updatedAt:Date.now()}
        await publish();void refresh(2)
      }
      orca.panels.handle('board.host',async({mode})=>{await restored;if(source.setMode?.(mode))await switchHost();return {ok:true}})
      orca.events.on('workspace.changed',async e=>{
        await restored
        if(await source.follow?.(orca,e.context?.workspaceId).catch(err=>{orca.log(`[crew] workspace.changed failed: ${err instanceof Error?err.message:String(err)}`);return false}))await switchHost()
      })
      orca.events.on('agent.status.changed',async e=>{
        const state=ownState(e.state,e.mainAgent?.state)
        const row=raw.find(r=>!r.host&&r.status!=='done'&&((e.terminalId&&r.terminalId===e.terminalId)||(e.sessionId&&r.sessionId===e.sessionId)||(e.paneKey&&r.paneKey===e.paneKey)))
        if(viewKey()&&viewKey()!=='all')return
        for(const key of [e.paneKey,e.sessionId])if(key)sessionEvents.set(key,{state,at:e.receivedAt})
        if(!row){
          // 不是已知派活：主会话停下时只保留仍有派活的组；没见过的会话开始干，要重读才知道是不是 worker。
          const session=known.find(s=>!s.host&&((e.paneKey&&s.paneKey===e.paneKey)||(e.sessionId&&s.id===e.sessionId)))
          if(session){
            snapshot={...snapshot,sessions:setSessions(known,0)}
            const next=known.find(s=>!s.host&&s.id===session.id)
            // 刚读到的会话没写状态，就是在干。
            await publishEvent((next?.status??'working')!==(session.status??'working'))
          }
          else if(state!=='done')plan()
          return
        }
        const status=activeStatus(state,false,row.status==='waiting-coordinator'&&state==='done')
        raw=raw.map(r=>r===row?{...r,status,activityAt:undefined,at:e.receivedAt,since:e.receivedAt}:r)
        overrides.set(row.id,{status,at:e.receivedAt})
        await publishEvent(status!==row.status)
      })
      void restored.then(()=>{if(stopped)return;if(snapshot.updatedAt!==null)void publish();later(()=>void tick(),50);void watch()})
    },
    deactivate(){stopped=true;sessions?.close();for(const t of timers)clearTimeout(t);timers.clear()}
  }
}
const hosts=createHostsSource()
// 默认看全部主机（没有配对时就是本机）。
hosts.setMode('all')
const worker=createWorker(hosts)
export default worker.activate
export const deactivate=worker.deactivate
