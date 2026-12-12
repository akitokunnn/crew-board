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
  {...work,id:'l1',title:'迁移 UE 5.5.4 源码版',owner:'topic',chat:'42 · D 盘换盘',model:'gpt-6.2-sol',effort:'',tokens:412000,startedAt:now-26*MIN,progress:'已迁 38 GB，正在校验'},
  {...work,id:'l2',title:'清理用户缓存',owner:'topic',chat:'42 · D 盘换盘',model:'gpt-6.2-sol',effort:'',tokens:96000,startedAt:now-9*MIN},
  {...fixture.rows[0],id:'l3',title:'核对迁移风险',owner:'topic',chat:'42 · D 盘换盘',startedAt:now-40*MIN},
  {...work,id:'l4',title:'复核后收尾，合进 develop',owner:'quiet',chat:'Merumeria · 测试代码隔离',agent:'codex',model:'gpt-6.2-sol',effort:'',tokens:233000,startedAt:now-52*MIN},
  {...work,id:'dispatch:l5',title:'parser-fix_brief',agent:'dispatch·codex',model:'',effort:'',tokens:58000,startedAt:now-4*MIN},
  fixture.rows[4]]
const laneSessions=[{id:'topic',title:'42 · D 盘换盘'},{id:'home',title:'42 · Home'},{id:'mine',title:'Crew 0.3.0 四个新功能'}]
const room={owner:'lead',chat:'Tiga · 主轴',war:{id:'demo',name:'迪迦最终章第一批 · 全流程联调与回归检查（含合成、演出与音效）'}}
const rooms={updatedAt:now,host:{mode:'all' as const,local:'Resonai01',names:{env:'Akito-4090'}},sessions:[laneSessions[0]],rows:[
  {...work,...room,title:'流程与演出',tokens:1430000,startedAt:now-8*MIN,progress:'正在核对镜头顺序'},
  {...fixture.rows[3],...room,title:'合成检查',startedAt:now-3*MIN},
  laneRows[0],{...laneRows[3],host:'env'},fixture.rows[4]]}
export default defineCheck({ rooms:{requests:{'board.get':()=>rooms}}, roomsFolded:{requests:{'board.get':()=>rooms},persisted:{plugin:{'board.collapsed':['machine:env']}}}, lanes:{requests:{'board.get':()=>({updatedAt:now,rows:laneRows,sessions:laneSessions})}}, lanesAll:{requests:{'board.get':()=>({updatedAt:now,rows:laneRows.map(r=>r.owner==='quiet'?{...r,host:'env'}:r),sessions:[...laneSessions,{id:'remote-home',title:'37 · Home',host:'env'}],host:{mode:'all',names:{env:'Akito-4090'}}})}}, empty:{requests:{'board.get':()=>({...EMPTY,updatedAt:now})}}, busy:{requests:{'board.get':()=>fixture}}, remote:{requests:{'board.get':()=>({...fixture,host:{mode:'follow',name:'Studio'}})}}, dispatch:{requests:{'board.get':()=>({updatedAt:now,rows:[{...fixture.rows[2],id:'dispatch-test',agent:'dispatch·codex',title:'后台测试',progress:'执行命令',tokens:1430000},{...stale,id:'dispatch-stale',agent:'dispatch·claude',title:'旧日志不能判完成',progress:'可能已中断'}]})}}, subagents:{requests:{'board.get':()=>({updatedAt:now,rows:subagentRows})}}, error:{requests:{'board.get':()=>({...EMPTY,error:'数据源暂时不可达'})}} })
