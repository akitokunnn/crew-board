import { EMPTY, type BoardRow, type Snapshot } from './protocol'
const now=Date.now()
// 完成样例属于今天，午夜运行测试时也保留十分钟的用时。
const finished=Math.max(new Date().setHours(0,0,0,0),now-20*60000)
const base: BoardRow={id:'demo',title:'任务',agent:'codex',model:'gpt-6.2-sol',effort:'high',speed:'',chatId:'home',chat:'Bot · Home',workspace:'main',branch:'main',workspaceId:'workspace',status:'working',note:'正在验证',startedAt:now-60000,at:now-60000,progressAt:now-60000,tokens:123456}
export const fixture: Snapshot={updatedAt:now-1000,rows:[
  {...base,id:'stuck',title:'Refactor parser',chatId:'parser',chat:'Bot · Parser',status:'stuck',at:now-22*60000,note:'拆分 tokenizer'},
  {...base,id:'wait',title:'设计独立评审',agent:'claude',model:'opus-5.5',status:'waiting-person',at:now-3*60000,note:'在问你：配置文件放在哪个目录？'},
  {...base,id:'work',title:'Integration check',note:'全量构建中，无冲突',progress:'全量构建中，无冲突'},
  {...base,id:'work2',title:'独立 review',agent:'claude',model:'opus-5.5',effort:'xhigh',note:'审 develop 提交'},
  {...base,id:'done',title:'Parser 设计稿',agent:'claude',model:'opus-5.5',status:'done',startedAt:finished-10*60000,at:finished,completedAt:finished,note:'设计稿已交',report:{subject:'设计稿已交',body:'这里是测试报告正文。'}},
  {...base,id:'done2',title:'CI 补齐',effort:'',speed:'fast',status:'done',startedAt:finished-100000,at:finished,completedAt:finished,note:'CI 配置补齐完成'},
  {...base,id:'coord',title:'等协调者的任务',status:'waiting-coordinator',note:'本轮结束，在等协调 AI',progress:'等待协调者确认报告'}
]}
