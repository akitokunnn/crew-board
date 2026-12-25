import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { later } from './studio'
import { createHostsSource, hostOfWorkspace } from './hosts'
import { createWorker } from './worker'
import type { Source } from './data'
import type { cli } from './cli'
import { fixture } from './fixtures'
import type { BoardRow, HostMode } from './protocol'

const row = (id: string): BoardRow => ({ ...fixture.rows[2], id })
// 只有 env-studio 上有 remote-only 这个工作区（插件的 workspace.list 不列配对服务器的工作区）。
const environments = (async (...args: string[]) => {
  if (args[0] === 'worktree') { if (args[3] !== 'id:remote-only' || args[5] !== 'env-studio') throw new Error('selector_not_found'); return {} }
  return { environments: [{ id: 'env-studio', name: 'Studio' }] }
}) as typeof cli
const workspaces = [{ id: 'local-ws', hostId: 'local' }, { id: 'ssh-ws', hostId: 'ssh:box' }, { id: 'bot-home', hostId: 'local' }, { id: 'bot-home', hostId: 'runtime:env-studio' }]
const logs: string[] = []
const orca = { storage: { get: async () => null, set: async () => {} }, host: { call: async () => ({ workspaces }) }, log: (m: string) => logs.push(m) } as unknown as OrcaWorkerApi

test('配对的远程 Orca 认作该主机，本机、SSH 和无主机都算本机', () => {
  assert.equal(hostOfWorkspace('runtime:env%2042'), 'env 42')
  assert.equal(hostOfWorkspace('local'), 'local')
  assert.equal(hostOfWorkspace('ssh:box'), 'local')
  assert.equal(hostOfWorkspace(null), 'local')
})

test('跟随选中的远程主机读它的数据，全部模式合并各主机且不可达只提示', async () => {
  const opened: string[] = [], made: string[] = []
  const make = (environment: string): Source => {
    made.push(environment)
    return {
      load: async () => { if (environment === 'gone') throw new Error('offline'); return { rows: [row(environment)], sessions: [{ id: 'chat', title: 'Bot · Home' }], warnings: environment === 'local' ? [] : ['慢'], observedAt: 1 } },
      open: async () => { opened.push(environment); return 'workspace' },
      openPanel: async () => {}
    }
  }
  const source = createHostsSource(make, environments, 'Laptop')
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Laptop' })
  assert.equal(await source.follow(orca, 'ssh-ws'), false)
  assert.equal(await source.follow(orca, 'unknown'), false)
  assert.equal(await source.follow(orca, 'bot-home'), true)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Studio' })
  assert.equal(logs.at(-1), '[crew] workspace.changed workspaceId=bot-home hostIds=local,runtime:env-studio source=environment env-studio (Studio) mode=follow')
  assert.equal(await source.follow(orca, 'local-ws'), true)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Laptop' })
  assert.equal(await source.follow(orca, 'remote-only'), true)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Studio' })
  assert.equal(logs.at(-1), '[crew] workspace.changed workspaceId=remote-only hostIds=(no match; paired host env-studio) source=environment env-studio (Studio) mode=follow')
  assert.equal(await source.follow(orca, 'remote-only'), false)
  assert.equal(await source.follow(orca, 'unknown'), false)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Studio' })
  const remote = await source.load(orca)
  assert.deepEqual(remote.rows.map(r => [r.id, r.host]), [['env-studio', 'env-studio']])
  assert.deepEqual(remote.sessions, [{ id: 'chat', title: 'Bot · Home', host: 'env-studio' }])
  assert.deepEqual(remote.warnings, ['Studio · 慢'])
  await source.open(orca, remote.rows[0])
  assert.deepEqual(opened, ['env-studio'])
  assert.equal(source.setMode('all'), true)
  assert.deepEqual(source.view(), { mode: 'all', names: { 'env-studio': 'Studio' }, local: 'Laptop' })
  const all = await createHostsSource(make, (async () => ({ environments: [{ id: 'env-studio', name: 'Studio' }, { id: 'gone', name: 'Old' }] })) as typeof cli, 'Laptop')
  all.setMode('all')
  const merged = await all.load(orca)
  assert.deepEqual(merged.rows.map(r => r.id), ['local', 'env-studio'])
  // 全部主机：各主机的主会话合在一起，远程的带主机；读不到的主机只提示，不拖住其他主机。
  assert.deepEqual(merged.sessions?.map(s => [s.id, s.host]), [['chat', undefined], ['chat', 'env-studio']])
  assert.ok(merged.warnings.some(w => w.startsWith('Old') && w.includes('offline')))
})

test('换主机不等旧主机那轮读完，旧主机迟到的结果不覆盖新主机', async () => {
  let current = 'local', mode: HostMode = 'follow', releaseOld: () => void = () => {}
  const oldDone = new Promise<void>(r => { releaseOld = r })
  const source = {
    view: () => ({ mode, name: current }),
    viewKey: () => mode === 'all' ? 'all' : current === 'local' ? '' : current,
    setMode: (next: HostMode) => { const changed = next !== mode; mode = next; return changed },
    follow: async (_orca: OrcaWorkerApi, id?: string) => { const next = id === 'bot-home' ? 'Studio' : 'local'; const changed = next !== current; current = next; return changed },
    load: async () => { const host = current; if (host === 'local') await oldDone; return { rows: [row(host)], warnings: [], observedAt: Date.now() } },
    open: async () => 'terminal' as const, openPanel: async () => {}
  }
  const main = createWorker(source, { files: [] }), host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
  try {
    await new Promise(r => setTimeout(r, 80))
    await worker.emit('workspace.changed', { context: { workspaceId: 'bot-home', branch: '', displayName: 'Pico', terminals: [] } })
    let snapshot = await worker.request('board.get')
    assert.equal(snapshot.host?.name, 'Studio')
    for (let i = 0; i < 50 && snapshot.rows[0]?.id !== 'Studio'; i++) { await new Promise(r => setTimeout(r, 10)); snapshot = await worker.request('board.get') }
    assert.deepEqual(snapshot.rows.map(r => r.id), ['Studio'])
    releaseOld()
    await new Promise(r => setTimeout(r, 30))
    assert.deepEqual((await worker.request('board.get')).rows.map(r => r.id), ['Studio'])
    await worker.request('board.host', { mode: 'all' })
    assert.equal((await worker.request('board.get')).host?.mode, 'all')
  } finally { releaseOld(); await worker.deactivate() }
})

test('首次切到全部主机还没有快照：先留着手上的行，不空白等本机读完；读完换成合并结果', async () => {
  let mode: HostMode = 'follow', release: () => void = () => {}
  const blocked = new Promise<void>(r => { release = r })
  const source = {
    view: () => ({ mode, name: 'local' }),
    viewKey: () => mode === 'all' ? 'all' : '',
    setMode: (next: HostMode) => { const changed = next !== mode; mode = next; return changed },
    follow: async () => false,
    load: async () => { if (mode === 'all') { await blocked; return { rows: [row('merged')], warnings: [], observedAt: Date.now() } } return { rows: [row('local')], warnings: [], observedAt: Date.now() } },
    open: async () => 'terminal' as const, openPanel: async () => {}
  }
  const main = createWorker(source, { files: [] }), host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
  const until = async (id: string) => { for (let i = 0; i < 50 && (await worker.request('board.get')).rows[0]?.id !== id; i++) await new Promise(r => setTimeout(r, 10)); assert.deepEqual((await worker.request('board.get')).rows.map(r => r.id), [id]) }
  try {
    await until('local')
    await worker.request('board.host', { mode: 'all' })
    const switched = await worker.request('board.get')
    assert.deepEqual(switched.rows.map(r => r.id), ['local'])
    assert.equal(switched.enriching, true)
    release()
    await until('merged')
  } finally { release(); await worker.deactivate() }
})

test('每台主机各存快照：换过去立即显示它上次的行，不把远程的行存成本机快照', async () => {
  let current = 'local', release: () => void = () => {}, releaseRemote: () => void = () => {}
  const blocked = new Promise<void>(r => { release = r }), remoteBlocked = new Promise<void>(r => { releaseRemote = r })
  const source = {
    view: () => ({ mode: 'follow' as const, name: current }),
    viewKey: () => current === 'local' ? '' : current,
    setMode: () => false,
    follow: async (_orca: OrcaWorkerApi, id?: string) => { const next = id === 'bot-home' ? 'env-studio' : 'local'; const changed = next !== current; current = next; return changed },
    load: async () => { const host = current; await (host === 'local' ? blocked : remoteBlocked); return { rows: [row(`${host}-fresh`)], warnings: [], observedAt: Date.now() } },
    open: async () => 'terminal' as const, openPanel: async () => {}
  }
  const cached = (id: string) => JSON.parse(JSON.stringify({ rows: [row(id)], updatedAt: Date.now() - 60000 }))
  const host = mockHost({ results: { 'statusBar.update': { ok: true } }, storage: { 'board.snapshot.v1': cached('local-cached'), 'board.snapshot.v1:env-studio': cached('remote-cached') } })
  const main = createWorker(source, { files: [], saveMs: 0 })
  const worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
  const rowsNow = async () => (await worker.request('board.get')).rows.map(r => r.id)
  const until = async (ids: string[]) => { for (let i = 0; i < 50 && JSON.stringify(await rowsNow()) !== JSON.stringify(ids); i++) await new Promise(r => setTimeout(r, 10)); assert.deepEqual(await rowsNow(), ids) }
  try {
    await until(['local-cached'])
    await worker.emit('workspace.changed', { context: { workspaceId: 'bot-home', branch: '', displayName: 'Pico', terminals: [] } })
    const switched = await worker.request('board.get')
    assert.equal(switched.fromCache, true)
    assert.deepEqual(switched.rows.map(r => r.id), ['remote-cached'])
    releaseRemote()
    await until(['env-studio-fresh'])
    await worker.emit('workspace.changed', { context: { workspaceId: 'local-ws', branch: '', displayName: 'main', terminals: [] } })
    assert.deepEqual(await rowsNow(), ['local-cached'])
    const stored = host.data().storage
    assert.deepEqual((stored['board.snapshot.v1:env-studio'] as { rows: BoardRow[] }).rows.map(r => r.id), ['env-studio-fresh'])
    assert.deepEqual((stored['board.snapshot.v1'] as { rows: BoardRow[] }).rows.map(r => r.id), ['local-cached'])
    release()
    await until(['local-fresh'])
  } finally { release(); releaseRemote(); await worker.deactivate() }
})

test('同一台主机的读取排队，不同主机互不等待', async () => {
  const active = new Map<string, number>(), overlap: string[] = [], gates: (() => void)[] = []
  const make = (environment: string): Source => ({
    load: async () => {
      active.set(environment, (active.get(environment) ?? 0) + 1); if (active.get(environment)! > 1) overlap.push(environment)
      await new Promise<void>(r => gates.push(r))
      active.set(environment, active.get(environment)! - 1)
      return { rows: [row(environment)], warnings: [], observedAt: 1 }
    },
    open: async () => 'workspace', openPanel: async () => {}
  })
  const source = createHostsSource(make, environments, 'Laptop')
  const first = source.load(orca), second = source.load(orca)
  await new Promise(r => setTimeout(r, 10))
  assert.equal(gates.length, 1)
  await source.follow(orca, 'remote-only')
  const remote = source.load(orca)
  await new Promise(r => setTimeout(r, 10))
  assert.equal(gates.length, 2)
  gates[1](); assert.deepEqual((await remote).rows.map(r => r.id), ['env-studio'])
  gates[0](); await first
  await new Promise(r => setTimeout(r, 10)); gates[2](); await second
  assert.deepEqual(overlap, [])
})

test('较晚返回的旧焦点查询不能把主机切回去',async()=>{
  const source=createHostsSource(undefined,environments)
  let finish!:()=>void
  const slow={...orca,host:{call:()=>new Promise(resolve=>{finish=()=>resolve({workspaces})})}} as unknown as OrcaWorkerApi
  const old=source.follow(slow,'bot-home')
  await source.follow(orca,'local-ws');finish();await old
  assert.equal(source.viewKey(),'')
})
test('远程的行标注主机，避免跳转到本机',async()=>{
  const source=createHostsSource(()=>({open:async()=>'terminal',openPanel:async()=>{},load:async(_o,first)=>{
    const result={rows:[row('id')],warnings:[],observedAt:1};await first?.(result);return result
  }}),environments)
  await source.follow(orca,'bot-home')
  assert.equal((await source.load(orca)).rows[0].host,'env-studio')
})

test('全主机模式列举主机失败不能悄悄显示本机为全部',async()=>{
  const source=createHostsSource(()=>({load:async()=>({rows:[],warnings:[],observedAt:1}),open:async()=>'terminal',openPanel:async()=>{}}),async()=>{throw new Error('offline')})
  source.setMode('all')
  assert.ok((await source.load(orca)).warnings.length>0)
})

test('全部主机：慢主机不拖住本机结果，先用它上一次的数据，读完补推一次；正在读时不叠加新一轮', async () => {
  let slowReads = 0, slowValue = 'old', release: () => void = () => {}
  const make = (environment: string): Source => ({
    load: async () => {
      if (environment === 'slow') { slowReads++; if (slowReads > 1) await new Promise<void>(r => { release = r }) }
      return { rows: [row(`${environment}-${environment === 'slow' ? slowValue : 'now'}`)], sessions: [{ id: `${environment}-chat`, title: environment }], warnings: [], observedAt: Date.now() }
    },
    open: async () => 'workspace', openPanel: async () => {}
  })
  const source = createHostsSource(make, (async () => ({ environments: [{ id: 'slow', name: 'Slow' }] })) as typeof cli, 'Laptop', 30, 0)
  source.setMode('all')
  assert.deepEqual((await source.load(orca)).rows.map(r => r.id), ['local-now', 'slow-old'])
  slowValue = 'new'
  const late: string[][] = [], options = { late: async (r: { rows: BoardRow[] }) => { late.push(r.rows.map(x => x.id)) } }
  const started = Date.now(), first = await source.load(orca, undefined, options)
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual(first.rows.map(r => r.id), ['local-now', 'slow-old'])
  assert.deepEqual(first.warnings, [])
  assert.deepEqual(first.sessions?.map(s => [s.id, s.host]), [['local-chat', undefined], ['slow-chat', 'slow']])
  await source.load(orca, undefined, options)
  assert.equal(slowReads, 2)
  release(); await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(late, [['local-now', 'slow-new']])
})

test('全部主机：配对主机隔一段时间才重读，期间用上次结果；手动刷新立即重读', async () => {
  const reads: string[] = []
  const make = (environment: string): Source => ({
    load: async () => { reads.push(environment); return { rows: [row(environment)], warnings: [], observedAt: Date.now() } },
    open: async () => 'workspace', openPanel: async () => {}
  })
  const source = createHostsSource(make, environments, 'Laptop', 30, 60000), count = (id: string) => reads.filter(r => r === id).length
  source.setMode('all')
  await source.load(orca)
  assert.deepEqual((await source.load(orca)).rows.map(r => r.id), ['local', 'env-studio'])
  assert.deepEqual([count('local'), count('env-studio')], [2, 1])
  await source.load(orca, undefined, { fresh: true })
  assert.deepEqual([count('local'), count('env-studio')], [3, 2])
})

test('全部主机：慢主机一次都没读到时才提示稍后补上，读完提示消失', async () => {
  let release: () => void = () => {}
  const make = (environment: string): Source => ({
    load: async () => {
      if (environment === 'slow') await new Promise<void>(r => { release = r })
      return { rows: [row(environment)], warnings: [], observedAt: Date.now() }
    },
    open: async () => 'workspace', openPanel: async () => {}
  })
  const source = createHostsSource(make, (async () => ({ environments: [{ id: 'slow', name: 'Slow' }] })) as typeof cli, 'Laptop', 30, 0)
  source.setMode('all')
  const late: string[][] = []
  const first = await source.load(orca, undefined, { late: async r => { late.push(r.warnings) } })
  assert.deepEqual(first.warnings, ['Slow 读取较慢，稍后补上'])
  release(); await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(late, [[]])
})

test('全部主机：慢主机读完时补推给最新一轮，来回切过模式也不丢', async () => {
  let reads = 0, release: () => void = () => {}
  const make = (environment: string): Source => ({
    load: async () => {
      if (environment === 'slow' && ++reads > 1) await new Promise<void>(r => { release = r })
      return { rows: [row(environment === 'local' ? 'local' : reads > 1 ? 'slow-new' : 'slow-old')], warnings: [], observedAt: Date.now() }
    },
    open: async () => 'workspace', openPanel: async () => {}
  })
  const source = createHostsSource(make, (async () => ({ environments: [{ id: 'slow', name: 'Slow' }] })) as typeof cli, 'Laptop', 30, 0)
  source.setMode('all')
  await source.load(orca)
  const old: string[][] = [], fresh: string[][] = []
  await source.load(orca, undefined, { late: async r => { old.push(r.rows.map(x => x.id)) } })
  // 期间切走再切回：worker 换了一轮，旧一轮的补推会被它丢掉，必须交给新一轮。
  source.setMode('follow'); source.setMode('all')
  await source.load(orca, undefined, { late: async r => { fresh.push(r.rows.map(x => x.id)) } })
  release(); await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(fresh, [['local', 'slow-new']])
  assert.deepEqual(old, [])
})

test('机器统一显示 Orca 报的设备名，不显示配对时存的 IP；拿不到才退回原名', async () => {
  const asked: string[][] = []
  const readCli = (async (...args: string[]) => {
    asked.push(args)
    if (args[0] === 'host' && args[1] === 'name') {
      if (args[3] === 'env-studio') return { machineName: 'Build-02', platform: 'win32' }
      if (args[3] === 'dead') throw new Error('offline')
      return { machineName: 'Studio-01', platform: 'win32' }
    }
    if (args[0] === 'worktree') { if (args[3] !== 'id:remote-only' || args[5] !== 'env-studio') throw new Error('selector_not_found'); return {} }
    return { environments: [{ id: 'env-studio', name: '192.0.2.7' }, { id: 'dead', name: '192.0.2.9' }] }
  }) as typeof cli
  const make = (environment: string): Source => ({
    load: async () => ({ rows: [row(environment)], warnings: environment === 'local' ? [] : ['慢'], observedAt: 1 }),
    open: async () => 'workspace', openPanel: async () => {}
  })
  const source = createHostsSource(make, readCli, 'os-hostname')
  await source.load(orca)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Studio-01' })
  await source.follow(orca, 'remote-only')
  const remote = await source.load(orca)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Build-02' })
  assert.deepEqual(remote.warnings, ['Build-02 · 慢'])
  source.setMode('all')
  const all = await source.load(orca)
  assert.deepEqual(source.view(), { mode: 'all', names: { 'env-studio': 'Build-02', dead: '192.0.2.9' }, local: 'Studio-01' })
  assert.ok(all.warnings.includes('192.0.2.9 · 慢'))
  // 设备名查到一次就记住，不每轮刷新都问。
  await source.load(orca)
  assert.equal(asked.filter(a => a[0] === 'host' && a[3] === 'env-studio').length, 1)
  assert.equal(asked.filter(a => a[0] === 'host' && a.length === 2).length, 1)
})

test('启动时看全部主机：先显示它上次的快照；还没读到配对列表时机器名沿用缓存', async () => {
  let release: () => void = () => {}
  const blocked = new Promise<void>(r => { release = r })
  const source = {
    view: () => ({ mode: 'all' as const, local: 'Laptop' }), viewKey: () => 'all', setMode: () => false, follow: async () => false,
    load: async () => { await blocked; return { rows: [], warnings: [], observedAt: Date.now() } },
    open: async () => 'terminal' as const, openPanel: async () => {}
  }
  const cached = (id: string, host?: object) => JSON.parse(JSON.stringify({ rows: [row(id)], updatedAt: Date.now() - 60000, host }))
  const names = { 'env-studio': 'Studio' }
  for (const [storage, id, shown] of [
    [{ 'board.snapshot.v1': cached('local-cached'), 'board.snapshot.v1:all': cached('all-cached', { mode: 'all', names, local: 'Laptop' }) }, 'all-cached', names],
    [{ 'board.snapshot.v1': cached('local-cached', { mode: 'follow', name: 'Laptop' }) }, 'local-cached', undefined]
  ] as const) {
    const main = createWorker(source, { files: [] })
    const worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host: mockHost({ results: { 'statusBar.update': { ok: true } }, storage }) })
    try {
      await new Promise(r => setTimeout(r, 40))
      const snapshot = await worker.request('board.get')
      assert.deepEqual(snapshot.rows.map(r => r.id), [id])
      assert.deepEqual(snapshot.host?.names, shown)
      assert.equal(snapshot.host?.mode, 'all')
    } finally { await worker.deactivate() }
  }
  release()
})
test('配对列表十分钟内只读一次；手动刷新立即重读；读失败的下一轮再读', async () => {
  let lists = 0, fails = true
  const read = (async (...args: string[]) => {
    if (args[0] !== 'environment') return {}
    lists++; if (fails) throw new Error('busy')
    return { environments: [] }
  }) as typeof cli
  const source = createHostsSource(() => ({ load: async () => ({ rows: [], warnings: [], observedAt: Date.now() }), open: async () => 'terminal', openPanel: async () => {} }), read, 'Laptop')
  const orca = { storage: { get: async () => null, set: async () => {} }, log: () => {} } as unknown as OrcaWorkerApi
  source.setMode('all')
  await source.load(orca); fails = false; await source.load(orca); assert.equal(lists, 2)
  await source.load(orca); await source.load(orca, undefined, { core: false }); assert.equal(lists, 2)
  await source.load(orca, undefined, { fresh: true }); assert.equal(lists, 3)
  await later(10 * 60000 + 1, async () => { await source.load(orca) }); assert.equal(lists, 4)
})
test('补到详情后的重拼只动本机：不读配对列表，也不读配对主机', async () => {
  const calls: string[] = [], loads: unknown[] = []
  const read = (async (...args: string[]) => { calls.push(args.join(' ')); return args[0] === 'environment' ? { environments: [{ id: 'env', name: 'Studio' }] } : {} }) as typeof cli
  const source = createHostsSource(environment => ({ load: async (_o, _c, options) => { loads.push([environment, !!options?.rebuild]); return { rows: [row(environment)], warnings: [], observedAt: Date.now() } }, open: async () => 'terminal', openPanel: async () => {} }), read, 'Laptop', 500, 0)
  const orca = { storage: { get: async () => null, set: async () => {} }, log: () => {} } as unknown as OrcaWorkerApi
  source.setMode('all'); await source.load(orca, undefined, { fresh: true }); calls.length = loads.length = 0
  const result = await source.load(orca, undefined, { core: false, rebuild: true })
  assert.deepEqual([calls, loads], [[], [['local', true]]]); assert.deepEqual(result.rows.map(r => r.id), ['local', 'env'])
})
test('配对主机正在补的详情，按最近一次来读的还要不要决定停不停', async () => {
  let asked: (() => boolean) | undefined, here = true
  const source = createHostsSource(environment => ({ load: async (_o, _c, options) => { if (environment === 'env') asked ??= options?.wanted; return { rows: [], warnings: [], observedAt: Date.now() } }, open: async () => 'terminal', openPanel: async () => {} }),
    (async (...args: string[]) => args[0] === 'environment' ? { environments: [{ id: 'env', name: 'Studio' }] } : { machineName: 'x' }) as typeof cli, 'Laptop')
  const orca = { storage: { get: async () => null, set: async () => {} }, log: () => {} } as unknown as OrcaWorkerApi
  source.setMode('all'); await source.load(orca, undefined, { wanted: () => false }); assert.equal(asked!(), false)
  await source.load(orca, undefined, { wanted: () => here }); assert.equal(asked!(), true)
  here = false; assert.equal(asked!(), false)
})
