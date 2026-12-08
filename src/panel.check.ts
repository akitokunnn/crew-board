import { defineCheck } from 'orca/testing'
import { EMPTY } from './protocol'
import {fixture} from './fixtures'
const now=Date.now()
const {tokens:_,...stale}=fixture.rows[0]
// 实机那次的形状：外派已完成、它所在聊天之外的子代理还在跑，以及一个找不到父会话的子代理。
const MIN=60000,sub={id:'s',title:'场景切换系统代码审查',type:'general-purpose',model:'claude-opus-5-5',status:'working' as const,startedAt:now-14*MIN,tokens:88000,depth:1}
const {tokens:_t,report:_r,...chatBase}=fixture.rows[4],{progress:_p,...runBase}=fixture.rows[2]
const subagentRows=[
  {...chatBase,id:'session:chat',title:'场景配置流程',agent:'claude',model:'',effort:'',group:true,status:'done' as const,startedAt:now-60*MIN,completedAt:now-5*MIN,subagents:[sub]},
  {...runBase,id:'subagent:x',title:'找不到父会话的子代理',agent:'General purpose',model:'claude-opus-5-5',effort:'',note:'',tokens:12000,startedAt:now-3*MIN},
  {...fixture.rows[5],id:'dispatch:rpl',title:'rpl-barge_brief',agent:'dispatch·codex'}]
export default defineCheck({ empty:{requests:{'board.get':()=>({...EMPTY,updatedAt:now})}}, busy:{requests:{'board.get':()=>fixture}}, remote:{requests:{'board.get':()=>({...fixture,host:{mode:'follow',name:'Studio'}})}}, dispatch:{requests:{'board.get':()=>({updatedAt:now,rows:[{...fixture.rows[2],id:'dispatch-test',agent:'dispatch·codex',title:'后台测试',progress:'执行命令',tokens:1430000},{...stale,id:'dispatch-stale',agent:'dispatch·claude',title:'旧日志不能判完成',progress:'可能已中断'}]})}}, subagents:{requests:{'board.get':()=>({updatedAt:now,rows:subagentRows})}}, error:{requests:{'board.get':()=>({...EMPTY,error:'数据源暂时不可达'})}} })
