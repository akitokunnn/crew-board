import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createHostsSource, remoteSource } from './hosts'
import { createWorker } from './worker'
import type { Source } from './data'
import type { cli } from './cli'
import { fixture } from './fixtures'
import type { BoardRow, Snapshot } from './protocol'

const refused = () => Object.assign(new Error('Could not connect to the remote Orca runtime.'), { code: 'remote_runtime_unavailable' })
// 超时被杀的命令没有错误码。
const timeout = () => Object.assign(new Error('Command failed'), { killed: true, code: null })
const localRow: BoardRow = { ...fixture.rows[2], id: 'local' }
type Fail = (cmd: string) => Error | undefined

// 一台真走 createSource 的配对主机：一个 bot、一条在干的派活、一个在跑的主会话。fail 决定每条命令怎么失败。
function studio(state: { fail: Fail; botsUnreachable?: string[]; child?: boolean }) {
  const calls: string[] = [], logs: string[] = [], storage = new Map<string, unknown>(), localOffline: (string[] | undefined)[] = []
  let active = 0
  const peak = { now: 0 }
  const readCli = (async (...args: string[]) => {
    if (args.at(-2) !== '--environment') return answer(args)
    peak.now = Math.max(peak.now, ++active)
    try { await new Promise(r => setTimeout(r, 1)); return await answer(args) } finally { active-- }
  }) as typeof cli
  const answer = async (args: string[]) => {
    if (args[0] === 'environment') return { environments: [{ id: 'env', name: '192.0.2.7' }] }
    if (args.at(-2) !== '--environment') return { machineName: 'Laptop' }
    const cmd = args.slice(0, -2).join(' ')
    calls.push(cmd)
    const error = state.fail(cmd)
    if (error) throw error
    if (cmd === 'host name') return { machineName: 'Studio' }
    if (cmd === 'bot list') return { bots: [{ id: 'b', name: 'Bot' }], unreachable: [] }
    if (cmd === 'agent list') return { agents: [{ orcaSessionId: 'home', state: 'working', title: 'Bot' }], truncated: false }
    if (cmd.startsWith('bot work')) return { items: [{ id: 'w', dispatchId: 'd', title: '远程任务', agent: 'codex', state: 'working', startedAt: Date.now() - 60000 }] }
    if (cmd.startsWith('bot item')) return { items: [] }
    if (cmd.startsWith('bot chats')) return { chats: [{ id: 'home', title: 'Home' }] }
    if (cmd.startsWith('worktree ps')) return !state.child ? { worktrees: [] } : { worktrees: [{ agents: [{ orcaSessionId: 'home', state: 'working', updatedAt: Date.now(), children: [{ id: 'c', kind: 'agent', state: 'working', membership: 'live', description: '子任务', firstObservedAt: 1000 }] }] }] }
    return {}
  }
  const local: Source = {
    load: async (_o, _c, options) => { localOffline.push(options?.offline); return { rows: [localRow], warnings: [], unreachable: state.botsUnreachable, observedAt: Date.now() } },
    open: async () => 'terminal', openPanel: async () => {}
  }
  const orca = { storage: { get: async (k: string) => storage.get(k) ?? null, set: async (k: string, v: unknown) => { storage.set(k, v) } }, host: { call: async () => ({ workspaces: [] }) }, log: (m: string) => logs.push(m) } as unknown as OrcaWorkerApi
  const source = createHostsSource((environment, read) => environment === 'local' ? local : remoteSource(environment, read), readCli, 'Laptop', 2000, 0)
  source.setMode('all')
  // 取走到现在为止跑过的命令。
  const taken = () => calls.splice(0)
  return { source, orca, taken, logs, storage, localOffline, peak }
}
async function later(ms: number, run: () => Promise<void>) {
  const now = Date.now
  Date.now = () => now() + ms
  try { await run() } finally { Date.now = now }
}
const CHILD = 'subagent:home:c'
const statuses = (rows: BoardRow[]) => rows.map(r => [r.id, r.status, r.seen])

test('掉线：行和主会话留着但只当上次看到，整台只有一条提示，之后只探测、按间隔退避；恢复后自动补全', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined }, { source, orca, taken, logs, localOffline } = studio(state)
  const live = await source.load(orca)
  assert.deepEqual(statuses(live.rows), [['local', 'working', undefined], ['d', 'working', undefined]])
  assert.deepEqual(live.behind, [])
  const readAt = live.observedAt

  state.fail = refused; state.botsUnreachable = ['192.0.2.7']; taken()
  const down = await source.load(orca)
  assert.deepEqual(statuses(down.rows), [['local', 'working', undefined], ['d', 'last-seen', 'working']])
  assert.deepEqual(down.sessions?.map(s => [s.id, s.status]), [['home', 'last-seen']])
  assert.deepEqual(down.warnings, [], '本机 bot list 报的同一台机器也不再重复')
  assert.equal(down.behind?.length, 1)
  assert.equal(down.behind![0].name, 'Studio'); assert.equal(down.behind![0].offline, true)
  assert.ok(down.behind![0].at! <= readAt + 50)
  assert.ok(down.observedAt > Date.now() - 1000, '旧数据的时刻不能拖住本机')
  assert.equal(taken().filter(c => c === 'host name').length, 1)

  await source.load(orca)
  assert.deepEqual(taken(), [], '间隔没到，一条命令都不跑')
  assert.deepEqual(localOffline.at(-1), ['192.0.2.7'])
  await later(11000, async () => { await source.load(orca) })
  assert.deepEqual(taken(), ['host name'])
  await later(25000, async () => { await source.load(orca) })
  assert.deepEqual(taken(), [], '第二次失败后隔 20 秒')
  await later(60000, async () => { await source.load(orca) })
  await later(89000, async () => { await source.load(orca) })
  assert.deepEqual(taken(), ['host name'])
  assert.equal(logs.filter(l => l.includes('unreachable')).length, 1, '掉线只记一次日志')

  state.fail = () => undefined; state.botsUnreachable = undefined
  await later(91000, async () => {
    const back = await source.load(orca)
    assert.deepEqual(statuses(back.rows), [['local', 'working', undefined], ['d', 'working', undefined]])
    assert.deepEqual(back.behind, [])
    assert.deepEqual(back.sessions?.map(s => [s.id, s.status]), [['home', undefined]])
  })
  const back = taken()
  assert.equal(back[0], 'host name'); assert.ok(back.includes('agent list'))
  assert.equal(logs.filter(l => l.includes('reachable again')).length, 1)
})

test('读到一半掉线：剩下的命令不再各等一遍，这一轮的残缺结果不采用', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined }, { source, orca, taken } = studio(state)
  await source.load(orca)
  let down = false
  state.fail = cmd => { if (cmd.startsWith('bot work')) down = true; return down ? refused() : undefined }
  taken()
  const result = await source.load(orca, undefined, { fresh: true })
  assert.deepEqual(statuses(result.rows), [['local', 'working', undefined], ['d', 'last-seen', 'working']])
  assert.deepEqual(result.warnings, [])
  assert.equal(taken().some(c => c.startsWith('orchestration') || c.startsWith('bot chats')), false)
})

test('部分超时，或单条命令没连上但探测得通：机器只是忙，不算掉线', async () => {
  for (const error of [timeout, refused]) {
    const state: Parameters<typeof studio>[0] = { fail: () => undefined, child: true }, { source, orca, taken } = studio(state)
    await source.load(orca)
    state.fail = cmd => cmd === 'agent list' ? error() : undefined
    const busy = await source.load(orca)
    assert.deepEqual(busy.behind?.map(b => [b.name, b.offline, b.slow]), [['Studio', false, true]])
    assert.deepEqual(busy.warnings, [], '只合成一条提示')
    assert.deepEqual(statuses(busy.rows), [['local', 'working', undefined], ['d', 'working', undefined], [CHILD, 'working', undefined]])
    assert.deepEqual(busy.sessions?.map(s => [s.id, s.status]), [['home', 'last-seen']], '没读到的主会话留着，只当上次看到')
    taken(); await later(61000, async () => { await source.load(orca) })
    assert.ok(taken().some(c => c.startsWith('bot work')), '下一轮照常完整读')
  }
})

test('探测超时不算连不上', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined }, { source, orca } = studio(state)
  await source.load(orca)
  state.fail = cmd => cmd === 'agent list' ? refused() : cmd === 'host name' ? timeout() : undefined
  assert.deepEqual((await source.load(orca)).behind?.map(b => b.offline), [false])
})

test('部分超时：没读到的那块沿用上次的并标明时刻，读到的照常更新；真正报错的单独警告', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined, child: true }, { source, orca } = studio(state)
  const at = (await source.load(orca)).observedAt
  state.fail = cmd => cmd.startsWith('bot work') || cmd.startsWith('worktree ps') ? timeout() : undefined
  const busy = await source.load(orca)
  assert.deepEqual(statuses(busy.rows), [['local', 'working', undefined], ['d', 'last-seen', 'working'], [CHILD, 'last-seen', 'working']])
  assert.deepEqual(busy.sessions?.map(s => [s.id, s.status]), [['home', undefined]], '主会话这轮读到了')
  assert.ok(Math.abs(busy.behind![0].at! - at) < 50); assert.deepEqual(busy.warnings, [])
  // 子任务恢复，派活改为对方明确报错：缺的那块不再沿用，警告单独写出来。
  state.fail = cmd => cmd.startsWith('bot work') ? new Error('No bot named b') : cmd === 'agent list' ? timeout() : undefined
  await later(5 * 60000, async () => {
    const next = await source.load(orca)
    assert.deepEqual(next.warnings, ['Studio · Bot 不可达，暂不计入该 bot'])
    assert.deepEqual(statuses(next.rows), [['local', 'working', undefined], [CHILD, 'working', undefined]])
    assert.ok(next.behind![0].at! >= at && next.behind![0].slow)
  })
})

test('连续超时：重读间隔拉长、命令一条一条发；一轮全部有回应就回到原来的节奏；手动刷新立即读', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined }, { source, orca, taken, peak, logs } = studio(state)
  await source.load(orca)
  assert.ok(peak.now > 1)
  state.fail = cmd => cmd === 'agent list' ? timeout() : undefined
  await source.load(orca); taken(); peak.now = 0
  await later(50000, async () => { await source.load(orca) })
  assert.deepEqual(taken(), [])
  await later(61000, async () => { await source.load(orca) })
  assert.ok(taken().length > 1); assert.equal(peak.now, 1)
  for (const seconds of [130, 150, 180]) await later(seconds * 1000, async () => { await source.load(orca) })
  assert.deepEqual(taken(), [], '第二轮起隔两分钟；中途跳过的不把时间往后推')
  await later(182000, async () => { await source.load(orca) })
  assert.ok(taken().length > 1)
  assert.equal(logs.filter(l => l.includes('slow')).length, 1)
  state.fail = () => undefined
  await later(183000, async () => {
    const back = await source.load(orca, undefined, { fresh: true })
    assert.deepEqual(back.behind, []); assert.ok(taken().length > 1)
    peak.now = 0; await source.load(orca)
    assert.ok(taken().length > 1); assert.ok(peak.now > 1)
  })
})

test('一轮全部超时：和连不上同样呈现，等空四条就不再发；恢复后补全，日志只各记一次', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined, child: true }, { source, orca, taken, logs } = studio(state)
  await source.load(orca); taken()
  state.fail = cmd => cmd === 'host name' ? undefined : timeout()
  const silent = await source.load(orca)
  assert.deepEqual(silent.behind?.map(b => [b.name, b.offline, b.slow]), [['Studio', true, undefined]])
  assert.deepEqual(silent.warnings, [])
  assert.deepEqual(statuses(silent.rows), [['local', 'working', undefined], ['d', 'last-seen', 'working'], [CHILD, 'last-seen', 'working']])
  taken()
  for (const minutes of [2, 5]) await later(minutes * 60000, async () => { assert.equal((await source.load(orca)).behind?.[0].offline, true) })
  assert.ok(taken().length <= 10)
  assert.equal(logs.length, 1)
  state.fail = () => undefined
  await later(8 * 60000, async () => {
    const back = await source.load(orca)
    assert.deepEqual(back.behind, []); assert.equal(back.rows.every(r => r.status === 'working'), true)
  })
  assert.equal(logs.filter(l => l.includes('reachable again')).length, 1)
})

test('手动刷新不等退避间隔，立即重试', async () => {
  const state: Parameters<typeof studio>[0] = { fail: refused }, { source, orca, taken } = studio(state)
  await source.load(orca)
  taken()
  await source.load(orca, undefined, { fresh: true })
  assert.deepEqual(taken(), ['host name'])
  state.fail = () => undefined
  assert.deepEqual(statuses((await source.load(orca, undefined, { fresh: true })).rows), [['local', 'working', undefined], ['d', 'working', undefined]])
})

test('启动时就连不上：用上次快照里它的行、机器名和读到的时刻；从没读到过就只说连不上', async () => {
  const state: Parameters<typeof studio>[0] = { fail: refused }
  const at = Date.now() - 600000
  const saved: Snapshot = { updatedAt: at, host: { mode: 'all', names: { env: 'Studio' } }, rows: [{ ...localRow, id: 'old-local' }, { ...localRow, id: 'd', host: 'env' }], sessions: [{ id: 'home', title: 'Bot · Home', host: 'env' }] }
  const first = studio(state)
  first.storage.set('board.snapshot.v1:all', saved)
  const down = await first.source.load(first.orca)
  assert.deepEqual(statuses(down.rows), [['local', 'working', undefined], ['d', 'last-seen', 'working']])
  assert.deepEqual(down.sessions?.map(s => [s.id, s.status]), [['home', 'last-seen']])
  assert.deepEqual(down.behind, [{ host: 'env', name: 'Studio', at, offline: true }])
  // 再重启一次：快照是掉线期间存的，时刻仍是真正读到的那次。
  const again = studio(state)
  again.storage.set('board.snapshot.v1:all', { ...saved, updatedAt: Date.now(), rows: down.rows, sessions: down.sessions, behind: down.behind })
  const second = await again.source.load(again.orca)
  assert.deepEqual(second.behind?.map(b => b.at), [at])
  assert.deepEqual(statuses(second.rows)[1], ['d', 'last-seen', 'working'])
  const empty = studio(state), none = await empty.source.load(empty.orca)
  assert.deepEqual(none.behind, [{ host: 'env', name: '192.0.2.7', at: undefined, offline: true }])
  assert.deepEqual(none.warnings, [])
})

test('连续离线好几天：3 小时后撤下旧的进行中行和主会话，已完成的留着；一分钟探测一次，日志不重复；恢复后照常补全', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined }, { source, orca, taken, logs } = studio(state), HOUR = 3600000
  await source.load(orca)
  state.fail = refused
  await source.load(orca)
  await later(2.9 * HOUR, async () => { assert.deepEqual(statuses((await source.load(orca)).rows).at(-1), ['d', 'last-seen', 'working']) })
  for (const days of [0.13, 1, 4]) await later(days * 24 * HOUR, async () => {
    const away = await source.load(orca)
    assert.deepEqual(away.rows.map(r => r.id), ['local']); assert.deepEqual(away.sessions, [])
    assert.deepEqual(away.warnings, []); assert.equal(away.behind?.[0].offline, true)
  })
  taken()
  await later(4 * 24 * HOUR + 50000, async () => { await source.load(orca) })
  assert.deepEqual(taken(), [])
  await later(4 * 24 * HOUR + 61000, async () => { await source.load(orca) })
  assert.deepEqual(taken(), ['host name'])
  assert.equal(logs.length, 1)
  // 探测只等到超时：还没真正回应，不算恢复。
  state.fail = timeout
  await later(5 * 24 * HOUR, async () => { assert.equal((await source.load(orca)).behind?.length, 1) })
  assert.deepEqual(taken(), ['host name'])
  state.fail = () => undefined
  await later(6 * 24 * HOUR, async () => {
    const back = await source.load(orca)
    assert.deepEqual(statuses(back.rows).at(-1), ['d', 'working', undefined]); assert.deepEqual(back.behind, [])
  })
})

test('离线几天后重启：旧行不再冒出来；它已完成的派活保留，只去掉没结束的子代理', async () => {
  const { source, orca, storage } = studio({ fail: refused }), at = Date.now() - 4 * 24 * 3600000
  const sub = { id: 's', title: '审查', type: '', model: '', status: 'working' as const, startedAt: at, depth: 1 }
  storage.set('board.snapshot.v1:all', { updatedAt: Date.now(), host: { mode: 'all', names: { env: 'Studio' } }, behind: [{ host: 'env', name: 'Studio', at, offline: true }],
    rows: [{ ...localRow, id: 'd', host: 'env' }, { ...fixture.rows[4], host: 'env', subagents: [sub, { ...sub, id: 's2', status: 'done' }] }] })
  const result = await source.load(orca)
  assert.deepEqual(result.rows.map(r => [r.id, r.status, r.subagents?.map(s => s.id)]), [['local', 'working', undefined], ['done', 'done', ['s2']]])
  assert.deepEqual(result.behind, [{ host: 'env', name: 'Studio', at, offline: true }])
})

test('本机读取失败不把本机的行当成上次看到', async () => {
  const source = createHostsSource(() => ({ load: async () => { throw new Error('坏了') }, open: async () => 'terminal', openPanel: async () => {} }), (async () => ({ environments: [] })) as typeof cli, 'Laptop')
  source.setMode('all')
  const result = await source.load({ log: () => {} } as unknown as OrcaWorkerApi)
  assert.deepEqual(result.rows, []); assert.deepEqual(result.warnings, ['Laptop 读取失败：坏了']); assert.deepEqual(result.behind, [])
  assert.ok(result.observedAt > Date.now() - 1000)
})

test('跟随连不上的主机：同样只提示一条、行留着，不报读取失败', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined }, { source, orca } = studio(state)
  source.setMode('follow')
  await source.follow({ ...orca, host: { call: async () => ({ workspaces: [{ id: 'ws', hostId: 'runtime:env' }] }) } } as unknown as OrcaWorkerApi, 'ws')
  await source.load(orca)
  state.fail = refused
  const down = await source.load(orca)
  assert.deepEqual(statuses(down.rows), [['d', 'last-seen', 'working']])
  assert.equal(down.behind?.[0].offline, true); assert.deepEqual(down.warnings, [])
})

test('状态栏不计掉线机器的旧数据，悬停写明是哪台；恢复后重新计入', async () => {
  const state: Parameters<typeof studio>[0] = { fail: () => undefined }, { source } = studio(state)
  const main = createWorker(source, { files: [], localMs: 60000 }), host = mockHost({ results: { 'statusBar.update': { ok: true }, 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
  const bar = () => host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string } | undefined
  try {
    for (let i = 0; i < 200 && bar()?.text !== '1 + 2 在干'; i++) await new Promise(r => setTimeout(r, 10))
    assert.equal(bar()?.text, '1 + 2 在干')
    state.fail = refused
    await worker.request('board.refresh')
    assert.equal(bar()?.text, '1* 在干'); assert.ok(bar()?.tooltip.includes('Studio 现在没读到，未计入'))
    const shown = await worker.request('board.get')
    assert.deepEqual(statuses(shown.rows).filter(r => r[0] === 'd'), [['d', 'last-seen', 'working']])
    assert.deepEqual(shown.warnings, []); assert.equal(shown.behind?.length, 1)
    await later(4 * 24 * 3600000, async () => { await worker.request('board.refresh') })
    assert.equal(bar()?.text, '1 在干', '离线很久就不再一直带 *')
    state.fail = () => undefined
    await worker.request('board.refresh')
    assert.equal(bar()?.text, '1 + 2 在干')
  } finally { await worker.deactivate() }
})
