import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createHostsSource, hostOfWorkspace } from './hosts'
import { createWorker } from './worker'
import type { Source } from './data'
import type { cli } from './cli'
import { fixture } from './fixtures'
import type { BoardRow, HostMode } from './protocol'

const row = (id: string): BoardRow => ({ ...fixture.rows[2], id })
// 只有 env-42 上有 remote-only 这个工作区（插件的 workspace.list 不列配对服务器的工作区）。
const environments = (async (...args: string[]) => {
  if (args[0] === 'worktree') { if (args[3] !== 'id:remote-only' || args[5] !== 'env-42') throw new Error('selector_not_found'); return {} }
  return { environments: [{ id: 'env-42', name: 'Studio' }] }
}) as typeof cli
const workspaces = [{ id: 'local-ws', hostId: 'local' }, { id: 'ssh-ws', hostId: 'ssh:box' }, { id: 'bot-home', hostId: 'local' }, { id: 'bot-home', hostId: 'runtime:env-42' }]
const logs: string[] = []
const orca = { host: { call: async () => ({ workspaces }) }, log: (m: string) => logs.push(m) } as unknown as OrcaWorkerApi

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
      load: async () => { if (environment === 'gone') throw new Error('offline'); return { rows: [row(environment)], warnings: environment === 'local' ? [] : ['慢'], observedAt: 1 } },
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
  assert.equal(logs.at(-1), '[crew] workspace.changed workspaceId=bot-home hostIds=local,runtime:env-42 source=environment env-42 (Studio) mode=follow')
  assert.equal(await source.follow(orca, 'local-ws'), true)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Laptop' })
  assert.equal(await source.follow(orca, 'remote-only'), true)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Studio' })
  assert.equal(logs.at(-1), '[crew] workspace.changed workspaceId=remote-only hostIds=(no match; paired host env-42) source=environment env-42 (Studio) mode=follow')
  assert.equal(await source.follow(orca, 'remote-only'), false)
  assert.equal(await source.follow(orca, 'unknown'), false)
  assert.deepEqual(source.view(), { mode: 'follow', name: 'Studio' })
  const remote = await source.load(orca)
  assert.deepEqual(remote.rows.map(r => [r.id, r.host]), [['env-42', 'env-42']])
  assert.deepEqual(remote.warnings, ['Studio · 慢'])
  await source.open(orca, remote.rows[0])
  assert.deepEqual(opened, ['env-42'])
  assert.equal(source.setMode('all'), true)
  assert.deepEqual(source.view(), { mode: 'all', name: undefined })
  const all = await createHostsSource(make, (async () => ({ environments: [{ id: 'env-42', name: 'Studio' }, { id: 'gone', name: 'Old' }] })) as typeof cli, 'Laptop')
  all.setMode('all')
  const merged = await all.load(orca)
  assert.deepEqual(merged.rows.map(r => r.id), ['local', 'env-42'])
  assert.ok(merged.warnings.some(w => w.startsWith('Old') && w.includes('offline')))
})

test('换主机先清空旧行，旧主机迟到的结果不覆盖新主机', async () => {
  let current = 'local', mode: HostMode = 'follow', releaseOld: () => void = () => {}
  const oldDone = new Promise<void>(r => { releaseOld = r })
  const source = {
    view: () => ({ mode, name: current }),
    setMode: (next: HostMode) => { const changed = next !== mode; mode = next; return changed },
    follow: async (_orca: OrcaWorkerApi, id?: string) => { const next = id === 'bot-home' ? 'Studio' : 'local'; const changed = next !== current; current = next; return changed },
    load: async () => { const host = current; if (host === 'local') await oldDone; return { rows: [row(host)], warnings: [], observedAt: Date.now() } },
    open: async () => 'terminal' as const, openPanel: async () => {}
  }
  const main = createWorker(source, { files: [] }), host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({ default: main.activate, deactivate: main.deactivate }, { host })
  try {
    await new Promise(r => setTimeout(r, 80))
    await worker.emit('workspace.changed', { context: { workspaceId: 'bot-home', branch: '', displayName: '42', terminals: [] } })
    let snapshot = await worker.request('board.get')
    assert.equal(snapshot.host?.name, 'Studio')
    releaseOld()
    for (let i = 0; i < 50 && snapshot.rows[0]?.id !== 'Studio'; i++) { await new Promise(r => setTimeout(r, 10)); snapshot = await worker.request('board.get') }
    assert.deepEqual(snapshot.rows.map(r => r.id), ['Studio'])
    await worker.request('board.host', { mode: 'all' })
    assert.equal((await worker.request('board.get')).host?.mode, 'all')
  } finally { releaseOld(); await worker.deactivate() }
})
