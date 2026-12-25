import { assert, test } from 'orca/testing'
import { fillMissed } from './missed'
import { fixture } from './fixtures'
import type { SourceResult } from './data'
import type { BoardRow } from './protocol'

const now = Date.now(), row = (id: string, more: Partial<BoardRow> = {}): BoardRow => ({ ...fixture.rows[2], id, bot: 'A', ...more })
const result = (rows: BoardRow[], sessions: SourceResult['sessions'] = []): SourceResult => ({ rows, sessions, warnings: [], observedAt: now })
const missed = (...parts: string[]) => new Map(parts.map(p => [p, now - 60000]))

test('只补没读到的那个 bot；上次是别的 bot 或已读到的行不受影响', () => {
  const last = result([row('a'), row('b', { bot: 'B' }), row('done', { status: 'done', completedAt: now })])
  assert.deepEqual(fillMissed(result([]), last, missed('work:A')).rows.map(r => [r.id, r.status]), [['a', 'last-seen'], ['done', 'done']])
  assert.deepEqual(fillMissed(result([]), last, missed('bots')).rows, [])
  assert.deepEqual(fillMissed(result([]), last, new Map([['work:A', now - 4 * 3600000]])).rows.map(r => r.id), ['done'], '太久以前的撤下，已完成的留着')
})
test('会话状态没读到：之前在等你或空闲的不改写成在干', () => {
  const last = result([row('w', { status: 'waiting-person' }), row('i', { status: 'idle' }), row('r')])
  const rows = fillMissed(result([row('w'), row('i'), row('r')]), last, missed('agents')).rows
  assert.deepEqual(rows.map(r => [r.status, r.seen]), [['last-seen', 'waiting-person'], ['last-seen', 'idle'], ['working', undefined]])
  // 连着两轮没读到，仍记得最早看到的状态。
  assert.equal(fillMissed(result([row('w')]), result(rows), missed('agents')).rows[0].seen, 'waiting-person')
})
test('报告关联没读到：归属和已完成的报告沿用上次的', () => {
  const report = { subject: '交付' }, last = result([row('a', { owner: 'home', chat: 'A · Home', chatId: 'h' }), row('d', { status: 'done', completedAt: 5, report })])
  const rows = fillMissed(result([row('a', { chat: '', chatId: '' }), row('d', { status: 'done', completedAt: 9, report: undefined })]), last, missed('item:A')).rows
  assert.deepEqual([rows[0].owner, rows[0].chat, rows[0].status], ['home', 'A · Home', 'working'])
  assert.deepEqual([rows[1].report, rows[1].completedAt], [report, 5])
})
test('派活没读到时，它的 worker 会话不冒充主会话；单独读到的子代理不重复', () => {
  const sub = { id: 's', title: '审查', type: '', model: '', status: 'working' as const, startedAt: 1, depth: 1 }
  const last = result([row('a', { sessionId: 'worker', subagents: [sub] })], [{ id: 'home', title: 'Home' }])
  const next = fillMissed(result([row('subagent:worker:s', { bot: undefined })], [{ id: 'home', title: 'Home' }, { id: 'worker', title: 'x' }]), last, missed('work:A'))
  assert.deepEqual(next.sessions?.map(s => s.id), ['home'])
  assert.deepEqual(next.rows.map(r => [r.id, r.subagents?.length]), [['subagent:worker:s', undefined], ['a', 0]])
})
