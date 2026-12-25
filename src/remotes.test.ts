import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorker } from './worker'
import { createHostsSource } from './hosts'
import { createRemotes } from './remotes'
import type { cli } from './cli'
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
  const limits = ['Studio · Bot 较早完成的任务可能没有报告']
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

test('很慢的机器：单条放宽到更久、一条一条发，读得全；还吃力就保持这个节奏，轻松了才恢复并行', async () => {
  // 每条都要 25 秒：平时的 20 秒等不到，放宽后都等得到。
  let clock = 0, cost = 25000, active = 0, peak = 0
  const now = Date.now(), real = Date.now
  const run = (limit: number) => (async (...args: string[]) => {
    peak = Math.max(peak, ++active); await Promise.resolve(); active--
    clock += Math.min(cost, limit) / (args[0] === 'host' ? 1000 : 1)
    if (cost > limit) throw timeout()
    return {}
  }) as typeof cli
  const commands = ['bot list', 'agent list', 'worktree ps', 'bot work', 'bot item', 'worker-list']
  const remotes = createRemotes((_e, read) => ({ load: async () => { await Promise.all(commands.map(c => read(c))); return { rows: [remote()], warnings: [], observedAt: Date.now() } }, open: async () => 'terminal', openPanel: async () => {} }), run(20000), run(60000), () => 'Studio')
  const orca = { storage: { get: async () => null, set: async () => {} }, log: () => {} } as unknown as OrcaWorkerApi, read = () => { peak = 0; return remotes.read(orca, 'env', false, 0) }
  Date.now = () => now + clock
  try {
    await read()
    assert.equal(remotes.present('env').behind?.slow, true); assert.ok(peak > 1)
    clock = 61000; await read()
    assert.equal(peak, 1); assert.equal(remotes.present('env').behind, undefined); assert.equal(remotes.present('env').data?.rows[0].status, 'working')
    clock += 61000; await read(); assert.equal(peak, 1, '每条仍要 25 秒，不退回并行'); assert.equal(remotes.present('env').behind, undefined)
    cost = 100; clock += 61000; await read(); assert.equal(peak, 1)
    clock += 1000; await read(); assert.ok(peak > 1)
  } finally { Date.now = real }
})

test('解除配对：晚到的结果、旧绑定、旧历史都作废；之后列表读不到也不回到启动时的快照；重新配对从头读', async () => {
  const state = up(), gate = deferred(), room = studio(state, new Map([[ALL, snap(Date.now() - 1000, [remote()])]]), 20), { source, orca, taken } = room, late: BoardRow[][] = []
  const { worker, bars } = await board(room)
  try {
    assert.equal(await source.follow(orca, 'ws'), false)
    await worker.request('board.refresh'); await until(() => !!source.current()?.rows.some(r => r.host))
    state.wait = () => gate.promise
    await source.load(orca, undefined, { late: async r => { late.push(r.rows) }, fresh: true })
    state.unpaired = true
    await worker.request('board.refresh')
    assert.deepEqual((await worker.request('board.get')).host?.names, {}, '空列表也算读到了，不沿用旧名字')
    gate.resolve(); await new Promise(r => setTimeout(r, 60))
    assert.equal(late.flat().some(r => r.host), false); assert.equal((await worker.request('board.get')).rows.some(r => r.host), false)
    assert.equal(bars().at(-1), '1 在干')
    state.listFails = true
    assert.equal((await source.load(orca)).rows.some(r => r.host), false)
    source.setMode('follow'); taken()
    await source.follow(orca, 'ws')
    assert.equal(source.viewKey(), ''); assert.deepEqual(taken(), [])
    source.setMode('all'); state.listFails = state.unpaired = false; state.fail = refused
    assert.equal((await source.load(orca)).rows.some(r => r.host), false, '重新配对不用解除前的数据')
  } finally { gate.resolve(); await worker.deactivate() }
})

test('选中工作区时本机的配对列表读不到：恢复后点刷新能找到', async () => {
  const state: State = { ...up(), listFails: true }, { source, orca } = studio(state)
  source.setMode('follow')
  assert.equal(await source.follow(orca, 'ws'), false)
  state.listFails = false
  assert.equal(await source.refocus(orca, true), true); assert.equal(source.viewKey(), 'env')
})

test('点刷新时一轮正常读取还没完：结束后补读一次，只推最后的结果', async () => {
  const state = up(), room = studio(state, undefined, 20), { source, orca, taken } = room, gate = deferred(), late: number[] = []
  await source.load(orca); await until(() => !!source.current()?.rows.some(r => r.host)); taken()
  state.wait = cmd => cmd.startsWith('bot work') ? gate.promise : undefined
  const options = { late: async () => { late.push(1) } }
  await source.load(orca, undefined, options)
  for (let i = 0; i < 2; i++) await source.load(orca, undefined, { ...options, fresh: true })
  gate.resolve(); await until(() => late.length > 0); await new Promise(r => setTimeout(r, 50))
  assert.equal(taken().filter(c => c.startsWith('bot work')).length, 2); assert.equal(late.length, 1)
})

test('没有行也要存下连不上，重启先探测；较旧快照的连不上不压过较新的正常', async () => {
  const gate = deferred(), room = studio({ fail: refused, wait: () => gate.promise }, undefined, 20), { worker, stored } = await board(room)
  try {
    await worker.request('board.refresh'); gate.resolve()
    await until(() => stored()[ALL]?.behind?.[0]?.offline === true)
    const reboot = studio({ fail: refused }, new Map(Object.entries(stored())))
    await reboot.source.load(reboot.orca)
    assert.deepEqual(reboot.taken(), ['host name'])
  } finally { gate.resolve(); await worker.deactivate() }
  const now = Date.now(), older = snap(now - 10000, [remote()], { behind: [{ host: 'env', name: 'Studio', at: now - 10000, offline: true }] })
  const newer = snap(now, [remote({ id: 'new' })], { scope: 'env', host: { mode: 'follow', name: 'Studio' }, behind: [] })
  const next = studio({ fail: cmd => cmd === 'host name' ? timeout() : undefined }, new Map([[ALL, older], [OWN, newer]]))
  assert.deepEqual((await next.source.load(next.orca)).behind, [])
})

test('机器名读不到时，间隔没到不反复问', async () => {
  const { source, orca, taken } = studio({ fail: cmd => cmd === 'host name' || cmd === 'agent list' ? timeout() : undefined })
  await source.load(orca); taken()
  for (let i = 0; i < 3; i++) await source.load(orca)
  assert.deepEqual(taken(), [])
})

test('只有跟随时的快照：重启后机器名和数量上限说明都在', async () => {
  const limits = ['Studio · Bot 较早完成的任务可能没有报告']
  const { source, orca } = studio({ fail: refused }, new Map([[OWN, snap(Date.now(), [remote()], { scope: 'env', host: { mode: 'follow', name: 'Studio' }, limits })]]))
  const result = await source.load(orca)
  assert.deepEqual([result.behind?.[0].name, result.limits], ['Studio', limits])
})

test('几台新机器都慢：先到的一台不会消掉另一台的提示', async () => {
  const gates: Record<string, ReturnType<typeof deferred>> = { b: deferred(), c: deferred() }, late: string[][] = []
  const source = createHostsSource(environment => ({ load: async () => { await gates[environment]?.promise; return { rows: [], warnings: [], observedAt: Date.now() } }, open: async () => 'terminal', openPanel: async () => {} }), (async (...args: string[]) => args[0] === 'environment' ? { environments: [{ id: 'b', name: 'B' }, { id: 'c', name: 'C' }] } : {}) as typeof cli, 'Laptop', 20, 0)
  source.setMode('all')
  const orca = { storage: { get: async () => null, set: async () => {} }, log: () => {} } as unknown as OrcaWorkerApi, options = { late: async (r: { warnings: string[] }) => { late.push(r.warnings) } }
  assert.deepEqual((await source.load(orca, undefined, options)).warnings, ['B 读取较慢，稍后补上', 'C 读取较慢，稍后补上'])
  gates.b.resolve(); await until(() => late.length === 1); assert.deepEqual(late[0], ['C 读取较慢，稍后补上'])
  gates.c.resolve(); await until(() => late.length === 2); assert.deepEqual(late[1], [])
})

test('跟随很慢的主机：刷新不等它整轮读完', async () => {
  const gate = deferred(), room = studio({ fail: () => undefined, wait: cmd => cmd.startsWith('worktree show') ? undefined : gate.promise }, undefined, 20), { source, orca } = room
  source.setMode('follow'); await source.follow(orca, 'ws')
  const late: BoardRow[][] = [], started = Date.now()
  await source.load(orca, undefined, { fresh: true, late: async r => { late.push(r.rows) } })
  assert.ok(Date.now() - started < 1000)
  gate.resolve(); await until(() => late.length > 0); assert.deepEqual(late[0].map(r => r.status), ['working'])
})

test('重启后还没读全、或掉线后还没读全：有命令超时时旧行仍是上次看到，不碰更新的完成记录', async () => {
  const now = Date.now(), done = remote({ status: 'done', completedAt: now - 1000, at: now - 1000 })
  const late: State['fail'] = cmd => cmd === 'agent list' ? timeout() : undefined
  const room = studio({ fail: late }, new Map<string, unknown>([[ALL, snap(now - 10000, [remote(), remote({ id: 'e' })])], [HISTORY_KEY, [done]]])), { worker, stored, bars } = await board(room)
  try {
    await worker.request('board.refresh')
    assert.deepEqual(statuses((await worker.request('board.get')).rows).filter(r => r[0] !== 'local'), [['e', 'last-seen', 'working']])
    assert.equal(bars().at(-1)?.startsWith('1'), true); assert.deepEqual(stored()[HISTORY_KEY].map((r: BoardRow) => r.id), ['d'])
  } finally { await worker.deactivate() }
  const state = up(), { source, orca } = studio(state), row = async () => statuses((await source.load(orca, undefined, { fresh: true })).rows)[1][1]
  assert.equal(await row(), 'working')
  state.fail = late; assert.equal(await row(), 'working', '没断过，几分钟内照现在的')
  state.fail = refused; assert.equal(await row(), 'last-seen')
  state.fail = late; assert.equal(await row(), 'last-seen', '有回应但没读全，不算恢复')
  state.fail = () => undefined; assert.equal(await row(), 'working')
})

test('沿用的旧数据照常显示，但不删也不加完成记录', async () => {
  const row = remote(), done = remote({ status: 'done', completedAt: Date.now() - 1000 })
  for (const [rows, history] of [[[row], [done]], [[done], []]]) for (const behind of [true, false]) {
    const main = createWorker({ load: async () => ({ rows, warnings: [], behind: behind ? [{ host: 'env', name: 'Studio', at: Date.now(), offline: false, slow: true }] : [], observedAt: Date.now() }), open: async () => 'terminal', openPanel: async () => {} }, { files: [], localMs: HOUR })
    const host = mockHost({ results: { 'statusBar.update': { ok: true } }, storage: json({ [HISTORY_KEY]: history }) as never }), worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
    try {
      await worker.request('board.refresh'); await new Promise(r => setTimeout(r, 20))
      assert.deepEqual((await worker.request('board.get')).rows.map(r => r.status), rows.map(r => r.status))
      const kept = (host.data().storage as Record<string, BoardRow[]>)[HISTORY_KEY].length
      assert.equal(kept, behind ? history.length : 1 - history.length)
    } finally { await worker.deactivate() }
  }
})

test('只有标题或事项列表超时：状态照常更新，标题用已有的，事项用上次的；work 或 agent 超时仍整份留着', async () => {
  const item = { number: 1, title: '事项', status: 'in_progress', updatedAt: Date.now(), chat: { id: 'home', kind: 'home', title: 'Home' }, links: [{ kind: 'dispatch', ref: 'd', report: { subject: '交付' } }] }
  const state: State = { ...up(), items: [item] }, { source, orca, taken } = studio(state)
  const read = async () => { const r = await source.load(orca, undefined, { fresh: true }), row = r.rows.find(x => x.host); return { row: [row?.status, row?.owner, row?.report?.subject], sessions: r.sessions?.map(s => [s.id, s.title, s.status]), warnings: r.warnings, behind: r.behind?.length } }
  assert.deepEqual((await read()).row, ['working', 'home', '交付'])
  state.work = 'completed'; state.agents = [{ orcaSessionId: 'new', state: 'waiting', title: '新会话' }]
  state.fail = cmd => cmd.startsWith('bot work') ? timeout() : undefined
  assert.deepEqual((await read()).row[0], 'working')
  state.fail = cmd => cmd.startsWith('bot chats') ? timeout() : undefined
  assert.deepEqual(await read(), { row: ['done', 'home', '交付'], sessions: [['new', '新会话', 'waiting-person']], warnings: [], behind: 0 })
  state.fail = cmd => cmd.startsWith('bot item') ? timeout() : undefined; taken()
  assert.deepEqual(await read(), { row: ['done', 'home', '交付'], sessions: [['new', '新会话', 'waiting-person']], warnings: ['Studio · Bot 的列表暂不可读，沿用上次的'], behind: 0 })
  assert.equal(taken().some(c => c.startsWith('bot chats')), false, '这一轮不再等标题')
  // 整份没读到时只有一条提示。
  state.fail = cmd => cmd.startsWith('bot item') || cmd === 'agent list' ? timeout() : undefined
  const lost = await read(); assert.deepEqual([lost.warnings, lost.behind], [[], 1])
  // 从没读到过事项：派活照列，说明报告可能缺。
  const cold = studio({ fail: cmd => cmd.startsWith('bot item') ? timeout() : undefined }), first = await cold.source.load(cold.orca)
  assert.deepEqual([first.rows.find(r => r.host)?.status, first.warnings, first.behind], ['working', ['Studio · Bot 报告关联暂不可读'], []])
})

test('采集超时或掉线后，点击跳转照样直接发命令', async () => {
  const state: State = { ...up(), terminal: 't1' }, { source, orca, taken } = studio(state)
  const row = (await source.load(orca)).rows.find(r => r.host)!
  assert.equal(row.terminalHandle, 't1')
  for (const fail of [timeout, refused]) {
    state.fail = cmd => cmd.startsWith('terminal') ? undefined : fail(); await source.load(orca, undefined, { fresh: true }); taken()
    assert.equal(await source.open(orca, row), 'worker'); assert.deepEqual(taken(), ['terminal switch --terminal t1'])
  }
})

test('跟随的机器解除配对：点刷新，或它整轮拒绝后的下一轮，改回本机并显示本机的行；列表读不到时不动', async () => {
  for (const manual of [true, false]) {
    const state = up(), room = studio(state), { source, orca } = room, { worker, stored } = await board(room)
    try {
      const select = (workspaceId: string) => worker.emit('workspace.changed', { context: { workspaceId, branch: '', displayName: '', terminals: [] } })
      await worker.request('board.refresh'); await select('ws'); await worker.request('board.host', { mode: 'follow' }); await worker.request('board.refresh')
      assert.deepEqual((await worker.request('board.get')).rows.map(r => r.host), ['env'])
      state.unpaired = state.listFails = true; state.fail = () => new Error('Unknown Orca server')
      await worker.request('board.refresh'); assert.equal(source.viewKey(), 'env')
      state.listFails = false
      if (!manual) { await source.load(orca); assert.equal(source.viewKey(), ''); continue }
      await worker.request('board.refresh'); assert.equal(source.viewKey(), '')
      for (let i = 0; i < 100 && (await worker.request('board.get')).rows[0]?.id !== 'local'; i++) await new Promise(r => setTimeout(r, 10))
      const shown = await worker.request('board.get')
      assert.deepEqual([shown.rows.map(r => r.id), shown.behind, shown.warnings], [['local'], [], []]); assert.ok(stored()['board.snapshot.v1'])
    } finally { await worker.deactivate() }
  }
})

test('恢复快照时不带旧警告：首屏顶部和状态栏都没有，读完才显示现在的', async () => {
  const saved = snap(Date.now(), [{ ...localRow }], { host: { mode: 'all', names: {} }, seen: {}, warnings: ['Bot 完成任务最多检查最新 100 条'] })
  assert.equal(recall(saved).warnings, undefined)
  const gate = deferred(), main = createWorker({ viewKey: () => 'all', load: async () => { await gate.promise; return { rows: [localRow], warnings: ['现在的'], observedAt: Date.now() } }, open: async () => 'terminal', openPanel: async () => {} }, { files: [], localMs: HOUR })
  const host = mockHost({ results: { 'statusBar.update': { ok: true } }, storage: json({ [ALL]: saved }) as never }), worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
  const bar = () => (host.callsOf('statusBar.update').at(-1) as { text: string } | undefined)?.text
  try {
    await until(() => !!bar()); assert.equal(bar(), '1 在干'); assert.equal((await worker.request('board.get')).warnings, undefined)
    gate.resolve(); await until(() => bar() === '1* 在干'); assert.deepEqual((await worker.request('board.get')).warnings, ['现在的'])
  } finally { gate.resolve(); await worker.deactivate() }
})
