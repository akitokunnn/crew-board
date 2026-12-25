import { defineCheck } from 'orca/testing'
import { EMPTY } from './protocol'
import {fixture} from './fixtures'
const now=Date.now()
const {tokens:_,...stale}=fixture.rows[0]
// 实机那次的形状：外派已完成、它所在聊天之外的子代理还在跑，以及一个找不到父会话的子代理。
const MIN=60000,sub={id:'s',title:'接口代码审查',type:'general-purpose',model:'claude-opus-5-5',status:'working' as const,startedAt:now-14*MIN,tokens:88000,depth:1}
const {tokens:_t,report:_r,...chatBase}=fixture.rows[4],{progress:_p,...runBase}=fixture.rows[2]
const subagentRows=[
  {...chatBase,id:'session:chat',title:'文档整理',agent:'claude',model:'',effort:'',group:true,status:'done' as const,startedAt:now-60*MIN,completedAt:now-5*MIN,subagents:[sub]},
  {...runBase,id:'subagent:x',title:'找不到父会话的子代理',agent:'General purpose',model:'claude-opus-5-5',effort:'',note:'',tokens:12000,startedAt:now-3*MIN},
  {...fixture.rows[5],id:'dispatch:parser',title:'parser-fix_brief',agent:'dispatch·codex'}]
// 主会话分组：一个 bot 的两个聊天在跑（Home 没派活），另一个 bot 的聊天已停但派的活还在跑，再加一个没有主会话的外派。
const {progress:_q,...work}=fixture.rows[2]
const laneRows=[
  {...work,id:'l1',title:'迁移样例仓库',owner:'topic',bot:'Pico',chat:'Pico · 素材迁移',model:'gpt-6.2-sol',effort:'',tokens:412000,startedAt:now-26*MIN,progress:'已迁 38 GB，正在校验'},
  {...work,id:'l2',title:'清理用户缓存',owner:'topic',bot:'Pico',chat:'Pico · 素材迁移',model:'gpt-6.2-sol',effort:'',tokens:96000,startedAt:now-9*MIN},
  {...fixture.rows[0],id:'l3',title:'核对迁移风险',owner:'topic',bot:'Pico',chat:'Pico · 素材迁移',startedAt:now-40*MIN},
  {...work,id:'l4',title:'复核后收尾，合进 develop',owner:'quiet',bot:'Atlas',chat:'Atlas · 测试代码隔离',agent:'codex',model:'gpt-6.2-sol',effort:'',tokens:233000,startedAt:now-52*MIN},
  {...work,id:'dispatch:l5',title:'parser-fix_brief',agent:'dispatch·codex',model:'',effort:'',tokens:58000,startedAt:now-4*MIN},
  fixture.rows[4]]
const laneSessions=[{id:'topic',title:'Pico · 素材迁移',bot:'Pico'},{id:'home',title:'Pico · Home',bot:'Pico'},{id:'mine',title:'设计画板布局'}]
const room={owner:'lead',bot:'Nova',chat:'Nova · 主轴',war:{id:'demo',name:'星港演示第一批 · 全流程联调与回归检查（含合成、演出与音效）'}}
const rooms={updatedAt:now,host:{mode:'all' as const,local:'Studio-01',names:{env:'Build-02'}},sessions:[laneSessions[0]],rows:[
  {...work,...room,title:'流程与演出',tokens:1430000,startedAt:now-8*MIN,progress:'正在核对镜头顺序'},
  {...fixture.rows[3],...room,title:'合成检查',startedAt:now-3*MIN},
  laneRows[0],{...laneRows[3],host:'env'},fixture.rows[4]]}
const idle={updatedAt:now,sessions:[{...laneSessions[0],status:'idle' as const}],rows:[
  {...laneRows[0],status:'idle' as const,since:now-18*MIN,subagents:[sub,{...sub,id:'s2',title:'核对示例',status:'idle' as const}]},
  {...laneRows[1],status:'waiting-person' as const},laneRows[4]]}
// 一台配对机器刚连不上，另一台离线了几天；已完成有数量上限。
const seen={status:'last-seen' as const,seen:'working' as const,host:'env'}
const offline={updatedAt:now,host:{mode:'all' as const,local:'Studio-01',names:{env:'Build-02',away:'Build-03'}},limits:['Pico 一天内完成超过 100 条，更早的可能没列全'],
  behind:[{host:'env',name:'Build-02',at:now-12*MIN,offline:true},{host:'away',name:'Build-03',at:now-4*24*60*MIN,offline:true}],
  sessions:[laneSessions[0],{id:'quiet',title:'Atlas · 测试代码隔离',bot:'Atlas',host:'env',status:'last-seen' as const}],rows:[laneRows[0],{...laneRows[3],...seen,subagents:[{...sub,status:'last-seen' as const}]},fixture.rows[4]]}
// 一眼看懂：收起的聊天里有人在等你、另一台机器卡住、几条空闲夹在在干的中间，标题和任务名都长到 300px 放不下。
const chat=(owner:string,name:string,bot='Pico')=>({owner,bot,chat:`${bot} · ${name}`,agent:'claude',model:'claude-opus-5-6',effort:'medium'})
const glance={updatedAt:now,host:{mode:'all' as const,local:'Studio-01',names:{env:'Build-02'}},
  sessions:[{id:'g-map',title:'Pico · 地图编辑器',bot:'Pico'},{id:'g-sound',title:'Pico · 音效与配乐的整理和替换',bot:'Pico',status:'idle' as const},{id:'g-home',title:'Atlas · Home',bot:'Atlas',status:'waiting-person' as const}],rows:[
    {...work,...chat('g-map','地图编辑器'),id:'g1',title:'撤销与重做：连续拖动只算一步，松手才记',tokens:42270000,startedAt:now-135*MIN,progress:'撤销栈已改完，正在补连续拖动的检查'},
    {...work,...chat('g-map','地图编辑器'),id:'g2',title:'图层面板：拖动排序',status:'idle' as const,tokens:18110000,startedAt:now-95*MIN,since:now-4*MIN,progress:'排序已做完，在等素材组的图标'},
    {...work,...chat('g-map','地图编辑器'),id:'g3',title:'网格吸附的手感',status:'idle' as const,tokens:32230000,startedAt:now-3900*MIN,since:now-3720*MIN},
    {...work,...chat('g-map','地图编辑器'),id:'g4',title:'Export benchmark on large maps',agent:'codex',model:'gpt-6.2-sol',tokens:7130000,startedAt:now-15*MIN},
    {...work,...chat('g-sound','音效与配乐的整理和替换'),id:'g5',title:'脚步声换新',tokens:9500000,startedAt:now-50*MIN},
    {...work,...chat('g-sound','音效与配乐的整理和替换'),id:'g6',title:'选一版主题曲',status:'waiting-person' as const,tokens:2100000,startedAt:now-40*MIN,since:now-6*MIN,progress:'两版都放好了，等你选'},
    {...work,...chat('g-build','安装包','Nova'),id:'g7',title:'安装包测试',host:'env',status:'stuck' as const,tokens:520000,startedAt:now-64*MIN,progress:'等设备重启'}]}
export default defineCheck({ glance:{requests:{'board.get':()=>glance}}, glanceFolded:{requests:{'board.get':()=>glance},persisted:{plugin:{'board.collapsed':['|g-sound','bot:env|Nova']}}}, offline:{requests:{'board.get':()=>offline}}, idle:{requests:{'board.get':()=>idle}}, rooms:{requests:{'board.get':()=>rooms}}, roomsFolded:{requests:{'board.get':()=>rooms},persisted:{plugin:{'board.collapsed':['machine:env']}}}, lanes:{requests:{'board.get':()=>({updatedAt:now,rows:laneRows,sessions:laneSessions})}}, lanesAll:{requests:{'board.get':()=>({updatedAt:now,rows:laneRows.map(r=>r.owner==='quiet'?{...r,host:'env'}:r),sessions:[...laneSessions,{id:'remote-home',title:'Luna · Home',bot:'Luna',host:'env'}],host:{mode:'all',names:{env:'Build-02'}}})}}, empty:{requests:{'board.get':()=>({...EMPTY,updatedAt:now})}}, busy:{requests:{'board.get':()=>fixture}}, remote:{requests:{'board.get':()=>({...fixture,host:{mode:'follow',name:'Studio'}})}}, dispatch:{requests:{'board.get':()=>({updatedAt:now,rows:[{...fixture.rows[2],id:'dispatch-test',agent:'dispatch·codex',title:'后台测试',progress:'执行命令',tokens:1430000},{...stale,id:'dispatch-stale',agent:'dispatch·claude',title:'旧日志不能判完成',progress:'可能已中断'}]})}}, subagents:{requests:{'board.get':()=>({updatedAt:now,rows:subagentRows})}}, error:{requests:{'board.get':()=>({...EMPTY,error:'数据源暂时不可达'})}} })
