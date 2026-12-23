import { hostname } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { cli, cliOn } from './cli'
import { CORE_KEY } from './cache'
import { createSource, type LoadOptions, type Source, type SourceResult } from './data'
import type { HostMode, HostView } from './protocol'
import { t } from './i18n'

const LOCAL = 'local'
// 插件 worker 总在打开 Orca 窗口的这台电脑上跑；配对的远程 Orca 的工作区在 workspace.list 里记为 runtime:<环境 ID>。
// 本机、SSH 主机和没记主机的文件夹，派活数据都在本机 Orca 里。
export const hostOfWorkspace = (hostId?: string | null) => hostId?.startsWith('runtime:') ? decodeURIComponent(hostId.slice('runtime:'.length)) : LOCAL

/** viewKey：正在看的是哪台主机（本机跟随为空串，全部模式为 all，否则是环境 ID），用来分开存快照、丢弃换主机前的结果。 */
export type HostsSource = Source & { view(): HostView; viewKey(): string; setMode(mode: HostMode): boolean; follow(orca: OrcaWorkerApi, workspaceId?: string): Promise<boolean> }

// 远程主机只读 Orca CLI（含 worktree ps 的子任务），不读本机会话文件。
const remoteSource = (environment: string) => createSource(cliOn(environment), Date.now, null, `${CORE_KEY}:${environment}`)

// 全部模式下本机读完后，最多再等远程主机这么久；没读完的先用它上一次的结果，读完再补推。
const GRACE = 500
// 全部模式下配对主机至少隔这么久才重读（手动刷新除外）：本机数据一变就会来一轮，不能每次都把别的电脑也查一遍。
const REMOTE_GAP = 25000

export function createHostsSource(make = (environment: string) => environment === LOCAL ? createSource() : remoteSource(environment), readCli: typeof cli = cliOn(), localName = hostname(), graceMs = GRACE, remoteGapMs = REMOTE_GAP): HostsSource {
  let focus=0
  const sources = new Map<string, Source>()
  const sourceOf = (environment: string) => { let source = sources.get(environment); if (!source) sources.set(environment, source = make(environment)); return source }
  let mode: HostMode = 'follow', current = LOCAL, names = new Map<string, string>()
  // 远程主机的警告只在内容变化时记日志，避免每 30 秒重复。
  const warned = new Map<string, string>()
  const environments = async () => {
    const { environments } = await readCli<{ environments: { id: string; name: string }[] }>('environment', 'list')
    names = new Map(environments.map(e => [e.id, e.name]))
    for (const e of environments) void learn(e.id)
    return environments.map(e => e.id)
  }
  // 显示用 Orca 报的设备名（orca host name）：配对时存的环境名常是 IP。本机远程一样问，查到就记住；查不到退回原名。
  const machines = new Map<string, string>(), asking = new Map<string, Promise<void>>()
  const learn = (environment: string) => {
    if (machines.has(environment)) return Promise.resolve()
    let run = asking.get(environment)
    if (!run) asking.set(environment, run = readCli<{ machineName?: string }>('host', 'name', ...(environment === LOCAL ? [] : ['--environment', environment]))
      .then(r => { if (r?.machineName) machines.set(environment, r.machineName) }, () => {})
      .finally(() => asking.delete(environment)))
    return run
  }
  const nameOf = (environment: string) => machines.get(environment) ?? (environment === LOCAL ? localName : names.get(environment) ?? environment)
  // 配对主机上的工作区 ID 不会变，查到一次就记住，焦点工作区开关终端时不再重复问。
  const remoteOf = new Map<string, string>()
  const lookup = async (orca: OrcaWorkerApi, workspaceId: string) => {
    if (remoteOf.has(workspaceId)) return remoteOf.get(workspaceId)
    const list = await environments().catch(e => { orca.log(`[crew] environment list failed: ${e instanceof Error ? e.message : String(e)}`); return [] })
    const found = await Promise.any(list.map(async environment => { await readCli('worktree', 'show', '--worktree', `id:${workspaceId}`, '--environment', environment); return environment })).catch(() => undefined)
    if (found) remoteOf.set(workspaceId, found)
    return found
  }
  // 换主机后旧主机那轮可能还没读完：同一台主机的读取排队（本机会话按游标增量读，不能并发），不同主机互不等待。
  const queues = new Map<string, Promise<unknown>>()
  const queued = <T>(environment: string, read: () => Promise<T>) => {
    const run = (queues.get(environment) ?? Promise.resolve()).then(read, read)
    queues.set(environment, run.catch(() => {}))
    return run
  }
  // 读一台主机：远程的行和主会话打上主机标记，警告前面加主机名。
  const readOne = async (orca: OrcaWorkerApi, environment: string, first?: (data: SourceResult) => Promise<void>, options?: LoadOptions): Promise<SourceResult> => {
    const tag = <T>(row: T) => ({ ...row, host: environment })
    const tagged = (data: SourceResult): SourceResult => environment === LOCAL ? data : { ...data, rows: data.rows.map(tag), sessions: data.sessions?.map(tag) }
    try {
      const [result] = await Promise.all([queued(environment, () => sourceOf(environment).load(orca, first && (data => first(tagged(data))), environment === LOCAL ? options : options?.fresh ? { fresh: true } : undefined)), learn(environment)])
      if (environment === LOCAL) return result
      const said = result.warnings.join(' | ')
      if (said !== warned.get(environment)) { warned.set(environment, said); if (said) orca.log(`[crew] environment ${environment} (${nameOf(environment)}) warnings: ${said}`) }
      return { ...tagged(result), warnings: result.warnings.map(w => `${nameOf(environment)} · ${w}`) }
    } catch (e) {
      if (environment !== LOCAL) orca.log(`[crew] environment ${environment} (${nameOf(environment)}) read failed: ${e instanceof Error ? e.message : String(e)}`)
      throw e
    }
  }
  // 全部模式：每台主机最近一次结果；远程正在读的那一轮（慢主机不叠加新一轮）。
  // lateOf：慢主机读完时补推给哪一轮；每轮都换成自己的，切过模式后旧一轮的补推会被 worker 丢掉。
  const readAt = new Map<string, number>(), latest = new Map<string, SourceResult>(), inflight = new Map<string, Promise<SourceResult>>(), lateOf = new Map<string, () => Promise<void> | undefined>()
  const merge = (list: string[], warnings: string[]): SourceResult => {
    const results = list.map(e => latest.get(e)).filter(r => r !== undefined)
    return { rows: results.flatMap(r => r.rows), sessions: results.flatMap(r => r.sessions ?? []), warnings: warnings.concat(results.flatMap(r => r.warnings)), observedAt: Math.min(Date.now(), ...results.map(r => r.observedAt)) }
  }
  const readAll = async (orca: OrcaWorkerApi, onCore: ((data: SourceResult) => Promise<void>) | undefined, options: LoadOptions | undefined) => {
    const warnings: string[] = []
    const list = [LOCAL, ...await environments().catch(() => { warnings.push(t('配对主机列表暂不可读')); return [...names.keys()] })]
    const settle = (environment: string) => {
      const running = environment === LOCAL ? undefined : inflight.get(environment)
      if (running) return running
      const last = environment === LOCAL || options?.fresh ? undefined : latest.get(environment)
      if (last && Date.now() - readAt.get(environment)! < remoteGapMs) return Promise.resolve(last)
      // 本机的快速列表先合上其他主机上一次的结果推出去。
      const first = environment === LOCAL && onCore ? (data: SourceResult) => { latest.set(LOCAL, data); return onCore(merge(list, warnings)) } : undefined
      const run = readOne(orca, environment, first, options)
        .catch(e => ({ rows: [], warnings: [`${nameOf(environment)}${t(' 不可达：')}${e instanceof Error ? e.message : String(e)}`], observedAt: Date.now() }))
        .then(result => { latest.set(environment, result); readAt.set(environment, Date.now()); return result })
        .finally(() => { if (inflight.get(environment) === run) inflight.delete(environment) })
      if (environment !== LOCAL) inflight.set(environment, run)
      return run
    }
    const done = new Set<string>(), runs = list.map(environment => settle(environment).then(() => { done.add(environment) }))
    await runs[0]
    await Promise.race([Promise.all(runs), new Promise(r => setTimeout(r, graceMs))])
    const slow = list.filter(e => !done.has(e))
    for (const environment of slow) {
      // 慢主机读完后只补推一次；那时已不在全部模式就不推。
      const hooked = lateOf.has(environment)
      lateOf.set(environment, () => options?.late?.(merge(list, warnings)))
      if (hooked) continue
      void settle(environment).then(() => { const late = lateOf.get(environment); lateOf.delete(environment); if (mode === 'all') return late?.() }).catch(() => {})
    }
    // 有上一次结果就不提示：配对主机每轮都要几秒，提示会一直挂着。
    return merge(list, warnings.concat(slow.filter(e => !latest.has(e)).map(e => `${nameOf(e)}${t(' 读取较慢，稍后补上')}`)))
  }
  return {
    view: () => mode === 'all' ? { mode, names: Object.fromEntries([...names.keys()].map(e => [e, nameOf(e)])), local: nameOf(LOCAL) } : { mode, name: nameOf(current) },
    viewKey: () => mode === 'all' ? 'all' : current === LOCAL ? '' : current,
    setMode(next) { const changed = next !== mode; mode = next; return changed },
    // 选中 bot 就是打开它的 home 文件夹工作区，所以选 bot 和选工作区一样会走到这里。
    // 每次一行诊断日志（orca plugin logs），远程跟随不生效时看断在哪一步。
    async follow(orca, workspaceId) {
      const request=++focus
      const rows = workspaceId ? (await orca.host.call('workspace.list')).workspaces.filter(w => w.id === workspaceId) : []
      // 同一个 ID 可能本机和配对主机各列一行（twin），有配对主机那行就认它。
      const row = rows.find(w => w.hostId?.startsWith('runtime:')) ?? rows[0]
      // 插件拿到的 workspace.list 实际只列本机工作区，配对服务器的不在里面：找不到时逐台问配对主机有没有这个工作区。
      const remote = row || !workspaceId ? undefined : await lookup(orca, workspaceId)
      const host = row ? hostOfWorkspace(row.hostId) : remote ?? current
      if (host !== LOCAL && host !== current && !remote) await environments().catch(e => orca.log(`[crew] environment list failed: ${e instanceof Error ? e.message : String(e)}`))
      if(request!==focus)return false
      orca.log(`[crew] workspace.changed workspaceId=${workspaceId ?? '(none)'} hostIds=${rows.map(w => w.hostId ?? 'null').join(',') || `(no match${row || !workspaceId ? '' : `; paired host ${remote ?? 'none'}`})`} source=${host === LOCAL ? 'local' : `environment ${host} (${nameOf(host)})`} mode=${mode}`)
      if (host === current) return false
      current = host
      return mode === 'follow'
    },
    localRows: (orca,rows,hints) => sourceOf(LOCAL).localRows?.(orca,rows,hints) ?? Promise.resolve(rows),
    prepare: orca => sourceOf(LOCAL).prepare?.(orca) ?? Promise.resolve(),
    load: (orca, onCore, options) => mode === 'all' ? readAll(orca, onCore, options) : readOne(orca, current, onCore, options),
    open: (orca, row) => sourceOf(row.host ?? LOCAL).open(orca, row),
    openReport: (orca, path) => sourceOf(LOCAL).openReport!(orca, path),
    openPanel: () => sourceOf(LOCAL).openPanel()
  }
}
