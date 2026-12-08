import { defineCheck } from 'orca/testing'
import { EMPTY } from './protocol'
import {fixture} from './fixtures'
const now=Date.now()
const {tokens:_,...stale}=fixture.rows[0]
export default defineCheck({ empty:{requests:{'board.get':()=>({...EMPTY,updatedAt:now})}}, busy:{requests:{'board.get':()=>fixture}}, remote:{requests:{'board.get':()=>({...fixture,host:{mode:'follow',name:'Studio'}})}}, dispatch:{requests:{'board.get':()=>({updatedAt:now,rows:[{...fixture.rows[2],id:'dispatch-test',agent:'dispatch·codex',title:'后台测试',progress:'执行命令',tokens:1430000},{...stale,id:'dispatch-stale',agent:'dispatch·claude',title:'旧日志不能判完成',progress:'可能已中断'}]})}}, error:{requests:{'board.get':()=>({...EMPTY,error:'数据源暂时不可达'})}} })
