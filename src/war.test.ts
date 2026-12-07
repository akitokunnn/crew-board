import { test, assert } from 'orca/testing'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDispatchReader } from './dispatch'
import { counts, visibleRows, type BoardRow } from './protocol'
import { TITLE_LIMIT, inputTitle, warGroups, warOf } from './war'
import { fixture } from './fixtures'

const now=Date.now(),MIN=60000,WAR='War: 20261207-1133-greet 问候函数',war={id:'20261207-1133-greet',name:'问候函数'}
test('war 标记只认固定格式的整行：容许 BOM 与 Markdown 包装，正文中间的示例和格式不对的不算',()=>{
  assert.deepEqual(warOf(`${WAR}\n# 任务书`),war)
  assert.deepEqual(warOf(`\uFEFF${WAR}\r\n# 任务书`),war)
  assert.deepEqual(warOf(`开局了：\n\n**\`${WAR}\`**\n`),war)
  assert.equal(warOf('write war.md with one line, `War: 20260314-0930-checkout-retry Checkout retry`.'),undefined)
  assert.equal(warOf('War: greet 问候函数'),undefined)
  assert.equal(warOf('War: 20261207-1133-Greet 问候函数'),undefined)
  assert.equal(warOf('War: 20261207-1133-greet'),undefined)
})
test('没起名的 Codex 会话按首条输入取标题：Orca 派活只看 TASK 之后，第一个标题行，带 war 标记时加 war 名，过长截断',()=>{
  assert.equal(inputTitle(`${WAR}\n\n# 实现 greet\n## 步骤`),'问候函数 · 实现 greet')
  assert.equal(inputTitle(`﻿${WAR}\r\n开个作战室\r\n细节`),'问候函数 · 开个作战室')
  assert.equal(inputTitle('\n  开个作战室：结账重试\n细节'),'开个作战室：结账重试')
  assert.equal(inputTitle('You are working inside Orca.\n# 不算这里\n=== TASK ===\n任务：修 run_codex.py\n'),'任务：修 run_codex.py')
  const long=inputTitle('# '+'x'.repeat(80))!;assert.equal(long.length,TITLE_LIMIT);assert.ok(long.endsWith('…'))
  assert.equal(inputTitle('  \n'),undefined)
})
test('War Room 分组：领头排第一，成员都完成才算结束，只有领头时也算进行中',()=>{
  const base:BoardRow={...fixture.rows[2],war}
  const lead={...base,id:'lead',lead:true,group:true},member={...base,id:'m',status:'done' as const},other={...fixture.rows[3],id:'x'}
  assert.deepEqual(warGroups([member,other,lead]).map(g=>[g.war.name,g.rows.map(r=>r.id),g.active]),[['问候函数',['lead','m'],false]])
  assert.equal(warGroups([lead])[0].active,true)
  assert.equal(warGroups([lead,{...member,status:'working'}])[0].active,true)
})

const claude=(session:string,type:string,at:number,content:unknown,cwd='C:/work')=>JSON.stringify({type,sessionId:session,cwd,timestamp:new Date(at).toISOString(),message:{role:type,content}})
const codex=(at:number,type:string,payload:object)=>JSON.stringify({timestamp:new Date(at).toISOString(),type,payload})
const orcaMarker=(session:string,dispatch:string,task:string)=>`You are working inside Orca. Your task ID is: task_1 Your Orca session ID is: orca_session_id:${session} --dispatch-id ${dispatch}\n=== TASK ===\n${task}`
async function warHome(){
  const home=await mkdtemp(join(process.cwd(),'.orca','war-fixture-')),projects=join(home,'.claude','projects','work'),day=join(home,'.codex','sessions','2026','12','07'),tasks=join(home,'tasks','greet')
  await mkdir(projects,{recursive:true});await mkdir(day,{recursive:true});await mkdir(tasks,{recursive:true})
  // 领头：主人的聊天，回复里宣布开 war，并用启动器派了一个执行方（任务书带标记）和一个 stdin 任务书。
  const brief=join(tasks,'impl_brief.md');await writeFile(brief,`\uFEFF${WAR}\n# 实现 greet\n`)
  await writeFile(join(projects,'lead.jsonl'),[claude('lead','user',now-30*MIN,'开个 war room'),claude('lead','assistant',now-29*MIN,[{type:'text',text:`开局：\n\n\`${WAR}\``}]),
    claude('lead','assistant',now-28*MIN,[{type:'tool_use',name:'Bash',id:'b1',input:{command:`python run_codex.py --task "${brief}"`}}]),
    claude('lead','assistant',now-27*MIN,[{type:'tool_use',name:'Bash',id:'b2',input:{command:`python run_claude.py --task - --name review --out-dir "${tasks}" --workdir C:/work`}}])].join('\n')+'\n')
  // 启动器经 stdin 起的 Claude：没有任务书文件，日志给出 session_id，会话第一条消息带标记。
  await writeFile(join(tasks,'review_claude.log'),JSON.stringify({type:'result',is_error:false,result:'ok',session_id:'review'}))
  await writeFile(join(projects,'review.jsonl'),claude('review','user',now-26*MIN,`${WAR}\n审查实现`)+'\n')
  // Orca 起的 Claude leader 与 Codex 测试线：派活消息里带标记。
  await writeFile(join(projects,'leader.jsonl'),claude('leader','user',now-25*MIN,orcaMarker('orca-l','ctx_leader',`${WAR}\n# 后端块`))+'\n')
  await writeFile(join(day,'rollout-tester.jsonl'),[codex(now-24*MIN,'session_meta',{id:'tester',cwd:'C:/work'}),codex(now-24*MIN,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:'# AGENTS.md instructions'}]}),
    codex(now-24*MIN,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:orcaMarker('orca-t','ctx_tester',`${WAR}\n# 测试线`)}]})].join('\n')+'\n')
  // 普通聊天：第一次回复之后才贴进来的 war 行不算，派活消息里没有标记的也不算。
  await writeFile(join(projects,'chat.jsonl'),[claude('chat','user',now-20*MIN,'看看这个'),claude('chat','assistant',now-19*MIN,[{type:'text',text:'好'}]),claude('chat','user',now-18*MIN,WAR)].join('\n')+'\n')
  await writeFile(join(projects,'plain.jsonl'),claude('plain','user',now-15*MIN,orcaMarker('orca-p','ctx_plain','# 普通派活'))+'\n')
  return home
}
test('带标记的 agent 归到 War Room：领头、启动器执行方（任务书或会话首条消息）、Orca 的 Claude 与 Codex；没标记的不归组',async()=>{
  const home=await warHome()
  try{
    const orca=(id:string,sessionId:string,agent:string):BoardRow=>({...fixture.rows[2],id,sessionId,agent,startedAt:now-25*MIN,at:now-25*MIN,progressAt:now-25*MIN})
    const rows=visibleRows(await createDispatchReader(home).load(now,[],[orca('ctx_leader','orca-l','claude'),orca('ctx_tester','orca-t','codex'),orca('ctx_plain','orca-p','claude')]),now)
    const inWar=rows.filter(r=>r.war?.id===war.id)
    assert.deepEqual(inWar.map(r=>r.id).sort(),['ctx_leader','ctx_tester',rows.find(r=>r.title==='impl_brief')!.id,rows.find(r=>r.title==='review')!.id,'session:lead'].sort())
    const lead=rows.find(r=>r.id==='session:lead')!
    assert.equal(lead.lead,true);assert.equal(lead.group,true);assert.equal(lead.status,'working');assert.equal(lead.war?.name,'问候函数')
    assert.equal(rows.find(r=>r.id==='ctx_plain')!.war,undefined);assert.equal(rows.some(r=>r.id==='session:chat'),false)
    // 领头会话本身不计入在干。
    assert.equal(counts(inWar).working,counts(inWar.filter(r=>!r.lead)).working)
    const [group]=warGroups(rows);assert.equal(group.rows[0].id,'session:lead');assert.equal(group.active,true)
  }finally{await rm(home,{recursive:true,force:true})}
})
test('直接用 Codex 开的 war 领头没有起名时，标题取首条用户输入，不取 AGENTS.md 等注入内容',async()=>{
  const home=await mkdtemp(join(process.cwd(),'.orca','codex-lead-fixture-')),day=join(home,'.codex','sessions','2026','12','07')
  try{
    await mkdir(day,{recursive:true})
    const user=(text:string)=>codex(now-10*MIN,'event_msg',{type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text}]}})
    await writeFile(join(day,'rollout-codexlead.jsonl'),[codex(now-10*MIN,'session_meta',{id:'codexlead',cwd:'C:/work'}),
      codex(now-10*MIN,'response_item',{type:'message',role:'user',content:[{type:'input_text',text:'# AGENTS.md instructions'}]}),
      user('开个作战室：结账重试\n要求……'),codex(now-9*MIN,'response_item',{type:'message',role:'assistant',content:[{type:'output_text',text:`开局：\n${WAR}`}]}),
      user('# 第二条输入不算')].join('\n')+'\n')
    const lead=(await createDispatchReader(home).load(now,[])).find(r=>r.id==='session:codexlead')!
    assert.equal(lead.lead,true);assert.equal(lead.title,'开个作战室：结账重试');assert.equal(lead.chat,'开个作战室：结账重试')
  }finally{await rm(home,{recursive:true,force:true})}
})
