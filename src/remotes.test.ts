import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorker } from './worker'
import { fixture } from './fixtures'
import { finishedItems, HISTORY_KEY } from './history'
import { updateHistory } from './history-store'
import * as panel from './panel'
import { counts, mainWorking, recall, visibleRows, type BoardRow, type Snapshot } from './protocol'
import { localRow, later, refused, statuses, studio, timeout } from './studio'

const HOUR = 3600000, ALL = 'board.snapshot.v1:all', OWN = 'board.snapshot.v1:env'
type State = Parameters<typeof studio>[0]
const up = (): State => ({ fail: () => undefined })
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { promise, resolve } }
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(ok(), '超时') }
// 先读到一次，再确认掉线；宽限期很短，所以等到状态真的出现。
async function dropped(state: State, { source, orca }: ReturnType<typeof studio>) {
  await source.load(orca); await until(() => !!source.current()?.rows.some(r => r.host && r.status === 'working'))
  state.fail = refused
  await source.load(orca, undefined, { fresh: true }); await until(() => !!source.current()?.behind?.[0]?.offline)
}
const remote = (more: Partial<BoardRow> = {}): BoardRow => ({ ...localRow, id: 'd', host: 'env', ...more })
const snap = (at: number, rows: BoardRow[], more: Partial<Snapshot> = {}): Snapshot => ({ updatedAt: at, rows, sessions: [], host: { mode: 'all', names: { env: 'Studio' } }, seen: { env: at }, ...more })
const json = <T>(x: T): T => JSON.parse(JSON.stringify(x))
async function board(room: ReturnType<typeof studio>) {
  const main = createWorker(room.source, { files: [], localMs: 60 * HOUR })
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'workspace.list': { workspaces: [], truncated: false } }, storage: json(Object.fromEntries(room.storage)) as never })
  const worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
  return { worker, bars: () => host.callsOf('statusBar.update').map(c => (c as { text: string }).text), stored: () => host.data().storage as Record<string, any> }
}

test('旧快照不能删掉或盖掉较新的完成记录：取读得较晚的那份，历史和已完成列表都保住', async () => {
  const now = Date.now(), done = remote({ status: 'done', completedAt: now - 1000, at: now - 1000 })
  const room = studio({ fail: refused }, new Map<string, unknown>([[ALL, snap(now - 60000, [remote()])], [OWN, { ...snap(now, [done]), scope: 'env', host: { mode: 'follow', name: 'Studio' } }], [HISTORY_KEY, [done]]]))
  const { worker, stored } = await board(room)
  try {
    assert.equal((await worker.request('board.get')).rows.some(r => r.status === 'last-seen'), false, '首屏也不把已完成的写回进行中')
    await worker.request('board.refresh')
    const shown = await worker.request('board.get')
    assert.deepEqual(statuses(shown.rows).filter(r => r[0] === 'd'), [['d', 'done', undefined]])
    assert.deepEqual(stored()[HISTORY_KEY].map((r: BoardRow) => r.id), ['d'])
  } finally { await worker.deactivate() }
  const old = remote({ status: 'last-seen', seen: 'working' })
  assert.deepEqual(updateHistory([done], [old], now).map(r => r.id), ['d'])
  assert.deepEqual(finishedItems([old], [done]).map(i => i.row.id), ['d'])
  assert.deepEqual(updateHistory([done], [remote()], now), [], '新读到又在干，才移出历史')
})

test('后台迟到的掉线：提示连不上时，同一份结果里不会还有在干', async () => {
  const state = up(), ps = deferred(), room = studio(state)
  await room.source.load(room.orca)
  state.wait = cmd => cmd.startsWith('worktree ps') ? ps.promise : undefined
  const pending = room.source.load(room.orca)
  await new Promise(r => setTimeout(r, 20))
  state.fail = refused; ps.resolve()
  for (const result of [await pending, await room.source.load(room.orca)]) {
    assert.equal(result.behind?.[0].offline, true); assert.deepEqual(result.warnings, [])
    assert.equal(counts(result.rows.filter(r => r.host)).working, 0); assert.equal(result.sessions?.filter(mainWorking).length, 0)
  }
})

test('跟随模式：选中的工作区在当时连不上的机器上，恢复后点刷新或过一分钟自动找到', async () => {
  for (const now of [true, false]) {
    const state: State = { fail: refused }, { source, orca, taken } = studio(state)
    await source.load(orca)
    source.setMode('follow')
    assert.equal(await source.follow(orca, 'ws'), false)
    state.fail = () => undefined; taken()
    assert.equal(await source.refocus(orca, false), false, '没到间隔不重找'); assert.deepEqual(taken(), [])
    if (now) assert.equal(await source.refocus(orca, true), true)
    else await later(61000, async () => { assert.equal(await source.refocus(orca, false), true) })
    assert.equal(source.viewKey(), 'env')
    assert.equal((await source.load(orca)).rows[0].status, 'working', '不再等它的退避间隔')
    assert.equal(await source.refocus(orca, true), false, '找到就不再找')
  }
  // 期间改选了别的工作区，旧的查找结果作废。
  const state: State = { fail: refused }, gate = deferred(), { source, orca } = studio(state)
  source.setMode('follow')
  await source.follow(orca, 'ws')
  state.fail = () => undefined; state.wait = () => gate.promise
  const search = source.refocus(orca, true)
  await source.follow({ ...orca, host: { call: async () => ({ workspaces: [{ id: 'local-ws', hostId: 'local' }] }) } } as unknown as OrcaWorkerApi, 'local-ws')
  gate.resolve()
  assert.equal(await search, false); assert.equal(source.viewKey(), '')
})

test('读取时刻按机器单独存：内容没变也更新，从没读到过的重启后仍是没读到过', async () => {
  const state = up(), room = studio(state), { worker, stored } = await board(room)
  try {
    await worker.request('board.refresh')
    const first = stored()[ALL].seen.env
    await later(4 * HOUR, async () => { await worker.request('board.refresh') })
    assert.ok(stored()[ALL].seen.env >= first + 4 * HOUR - 1000)
  } finally { await worker.deactivate() }
  const never = studio({ fail: refused }), other = await board(never)
  try {
    await other.worker.request('board.refresh')
    assert.deepEqual(other.stored()[ALL].seen, {})
    const reboot = studio({ fail: refused }, new Map(Object.entries(other.stored())))
    assert.deepEqual((await reboot.source.load(reboot.orca)).behind?.map(b => b.at), [undefined])
  } finally { await other.worker.deactivate() }
  // 旧格式没有单独的时刻：有它的行才认快照时间。
  const legacy = (rows: BoardRow[]) => { const { seen: _, ...rest } = snap(Date.now(), rows); return recall(rest).behind?.length }
  assert.deepEqual([legacy([remote()]), legacy([])], [1, 0])
})

test('首屏、切主机、面板直读快照：旧的在干一帧都不出现，超过三小时的不出现', async () => {
  for (const [age, shown] of [[60000, 1], [4 * HOUR, 0]] as const) {
    const at = Date.now() - age, saved = snap(at, [remote()], { sessions: [{ id: 'home', title: 'Home', host: 'env' }] })
    const gate = deferred(), room = studio({ fail: () => undefined, wait: () => gate.promise }, new Map<string, unknown>([[ALL, saved], [OWN, { ...saved, scope: 'env', host: { mode: 'follow', name: 'Studio' } }]]), 20)
    const { worker, bars } = await board(room)
    try {
      await until(() => bars().length > 0)
      const first = await worker.request('board.get')
      assert.deepEqual(first.rows.filter(r => r.host).map(r => r.status), Array(shown).fill('last-seen'))
      assert.ok(bars().every(text => !text.includes('+')), bars().join())
      await worker.request('board.refresh')
      assert.equal((await worker.request('board.get')).rows.filter(r => r.host && r.status === 'working').length, 0)
    } finally { gate.resolve(); await worker.deactivate() }
    const own = recall({ ...saved, scope: 'env', host: { mode: 'follow', name: 'Studio' } })
    assert.equal(own.rows.length, shown); assert.deepEqual(own.behind, [{ host: 'env', name: 'Studio', at, offline: false }])
  }
  // 面板比 worker 先画时直接读存盘的快照。
  const view = await mount(panel, { host: mockHost({ requests: { 'board.get': () => ({ rows: [], updatedAt: null }) }, storage: json({ [ALL]: snap(Date.now() - 60000, [remote({ title: '远程任务' })]) }) as never }), locale: 'zh-CN' })
  try {
    await new Promise(r => setTimeout(r, 20))
    assert.ok(view.find({ text: '远程任务' })); assert.equal(view.findAll({ type: 'Badge' }).length, 0)
  } finally { await view.unmount() }
})

test('配对列表暂时读不到：已知机器的旧数据和提示都留着；列表读成功才确认解除配对', async () => {
  const state: State = { fail: refused, listFails: true }, { source, orca } = studio(state, new Map([[ALL, snap(Date.now() - 1000, [remote()])]]))
  const result = await source.load(orca)
  assert.deepEqual(statuses(result.rows)[1], ['d', 'last-seen', 'working']); assert.equal(result.behind?.length, 1)
  assert.deepEqual(result.warnings, ['配对主机列表暂不可读'])
})

test('探测自己出错不算恢复：旧行留着，不接着发整套命令', async () => {
  const state = up(), { source, orca, taken, logs } = studio(state)
  await source.load(orca); state.fail = refused; await source.load(orca); taken()
  state.fail = () => new SyntaxError('Unexpected end of JSON input')
  const result = await source.load(orca, undefined, { fresh: true })
  assert.deepEqual(taken(), ['host name']); assert.equal(result.behind?.[0].offline, true)
  assert.deepEqual(statuses(result.rows)[1], ['d', 'last-seen', 'working'])
  assert.equal(logs.some(l => l.includes('reachable again')), false)
  // 探测通了但整轮什么都没读到，同样不算。
  state.fail = cmd => cmd === 'host name' ? undefined : new Error('坏了')
  assert.equal((await source.load(orca, undefined, { fresh: true })).behind?.[0].offline, true)
})

test('探测通了、整套还没读完：提示和三小时撤下都保持，读完才换成新数据', async () => {
  const state = up(), room = studio(state, undefined, 20), { source, orca } = room
  await dropped(state, room)
  for (const [hours, shown] of [[1, 1], [4, 0]]) await later(hours * HOUR, async () => {
    const gate = deferred(), late: Snapshot['rows'][] = []
    state.fail = () => undefined; state.wait = cmd => cmd === 'agent list' ? gate.promise : undefined
    const during = await source.load(orca, undefined, { fresh: true, late: async r => { late.push(r.rows) } })
    assert.equal(during.behind?.[0].offline, true); assert.equal(during.rows.filter(r => r.host).length, shown)
    if (hours === 1) { state.fail = refused; gate.resolve(); await until(() => late.length > 0); state.wait = undefined; return }
    gate.resolve(); await until(() => late.length > 0)
    assert.deepEqual(statuses(late[0])[1], ['d', 'working', undefined])
  })
})

test('War Room 撤下没结束的成员后不算完成，进历史也不算；见到它结束才算', async () => {
  const war = { id: '20261010-1234-sample', name: '样例' }, at = Date.now() - 2 * HOUR
  const ended = remote({ id: 'e1', status: 'done', completedAt: at, at, war }), open = remote({ war })
  const { source, orca } = studio({ fail: refused }, new Map([[ALL, snap(at, [open, ended])]]))
  await later(1.5 * HOUR, async () => {
    const rows = (await source.load(orca)).rows.filter(r => r.host)
    assert.deepEqual(rows.map(r => [r.id, r.unsettled]), [['e1', ['d']]])
    assert.equal(finishedItems(rows, []).length, 0)
    const history = updateHistory([], rows, Date.now())
    assert.equal(finishedItems([], history).length, 0)
    assert.equal(finishedItems([{ ...open, status: 'done', completedAt: Date.now() }], history).length, 1)
    const view = await mount(panel, { host: mockHost({ requests: { 'board.get': () => ({ updatedAt: Date.now(), rows: visibleRows(rows, Date.now()) }) } }), locale: 'zh-CN' })
    try { assert.ok(view.findAll({ type: 'Progress' }).some(p => JSON.stringify(p).includes('1 / 2'))) } finally { await view.unmount() }
  })
})

test('点刷新时旧探测还在跑：结束后补一次，不并发', async () => {
  const state = up(), room = studio(state, undefined, 20), { source, orca, taken } = room, late: BoardRow[][] = []
  await dropped(state, room); taken()
  await later(35000, async () => {
    const gate = deferred(), options = { late: async (r: { rows: BoardRow[] }) => { late.push(r.rows) } }
    let probes = 0
    // 第一次探测是点击前发的，注定失败；机器这时已经恢复。
    state.wait = cmd => cmd === 'host name' ? gate.promise : undefined
    state.fail = cmd => cmd === 'host name' && ++probes === 1 ? refused() : undefined
    await source.load(orca, undefined, options)
    for (let i = 0; i < 2; i++) await source.load(orca, undefined, { ...options, fresh: true })
    assert.deepEqual(taken(), ['host name'], '旧探测没结束前不再发')
    gate.resolve()
    await until(() => late.at(-1)?.some(r => r.host && r.status === 'working') === true)
    assert.equal(taken().filter(c => c === 'host name').length, 1, '连点两次也只补一次')
  })
})

test('一轮只探测一次；上次关掉时就连不上的，重启先探测，不发整套命令', async () => {
  const state = up(), { source, orca, taken } = studio(state), agent = deferred()
  await source.load(orca); taken()
  state.fail = refused; state.wait = cmd => cmd === 'agent list' ? agent.promise : undefined
  const pending = source.load(orca)
  await new Promise(r => setTimeout(r, 30)); agent.resolve(); await pending
  assert.equal(taken().filter(c => c === 'host name').length, 1)
  const at = Date.now() - 96 * HOUR
  const reboot = studio({ fail: refused }, new Map([[ALL, snap(at, [], { behind: [{ host: 'env', name: 'Studio', at, offline: true }] })]]))
  const result = await reboot.source.load(reboot.orca)
  assert.deepEqual(reboot.taken(), ['host name']); assert.deepEqual(result.behind?.map(b => [b.at, b.offline]), [[at, true]])
})

test('刚恢复时本机旧的不可达说法不再冒出来；掉线时保留它的数量上限说明', async () => {
  const state: State = { ...up(), truncated: true }, { source, orca } = studio(state)
  const limits = ['Studio · Bot 历史报告关联限最新 100 条']
  assert.deepEqual((await source.load(orca)).limits, limits)
  state.fail = refused; state.botsUnreachable = ['192.0.2.7']
  assert.deepEqual((await source.load(orca)).limits, limits)
  state.fail = () => undefined
  const back = await source.load(orca, undefined, { fresh: true })
  assert.deepEqual([back.warnings, back.behind], [[], []])
  // 不在配对列表里的主机照常警告。
  state.botsUnreachable = ['other']
  assert.deepEqual((await source.load(orca)).warnings, ['1 个 bot 主机不可达，其数据未计入：other'])
})

test('很慢的机器后来整个连不上：提示换成连不上，恢复后两种都清掉', async () => {
  const state = up(), { source, orca } = studio(state)
  await source.load(orca)
  state.fail = cmd => cmd === 'agent list' ? timeout() : undefined
  assert.equal((await source.load(orca)).behind?.[0].slow, true)
  state.fail = refused
  assert.deepEqual((await source.load(orca, undefined, { fresh: true })).behind?.map(b => [b.offline, b.slow]), [[true, undefined]])
  state.fail = () => undefined
  assert.deepEqual((await source.load(orca, undefined, { fresh: true })).behind, [])
})
