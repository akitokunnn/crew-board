import { hostname } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { cli, cliOn, isNoReply } from './cli'
import { CORE_KEY } from './cache'
import { createSource, type LoadOptions, type Source, type SourceResult } from './data'
import type { HostMode, HostView } from './protocol'
import { createRemotes, message, unreachableBots } from './remotes'
import { t } from './i18n'

const LOCAL = 'local'
// 插件 worker 总在打开 Orca 窗口的这台电脑上跑；配对的远程 Orca 的工作区在 workspace.list 里记为 runtime:<环境 ID>。
// 本机、SSH 主机和没记主机的文件夹，派活数据都在本机 Orca 里。
export const hostOfWorkspace = (hostId?: string | null) => hostId?.startsWith('runtime:') ? decodeURIComponent(hostId.slice('runtime:'.length)) : LOCAL

/** viewKey：正在看的是哪台主机（本机跟随为空串，全部模式为 all，否则是环境 ID），用来分开存快照、丢弃换主机前的结果。
 * current：内存里已有的当前视图，切主机时先显示它；refocus：上次没找到的工作区可能在当时没回应的主机上，再找一次，换了主机返回 true。 */
export type HostsSource = Source & { view(): HostView; viewKey(): string; setMode(mode: HostMode): boolean; follow(orca: OrcaWorkerApi, workspaceId?: string): Promise<boolean>; current(): SourceResult | undefined; refocus(orca: OrcaWorkerApi, now: boolean): Promise<boolean> }

// 远程主机只读 Orca CLI（含 worktree ps 的子任务），不读本机会话文件。
export const remoteSource = (environment: string, read: typeof cli) => createSource(read, Date.now, null, `${CORE_KEY}:${environment}`)

// 全部模式下本机读完后，最多再等远程主机这么久；没读完的先用它上一次的结果，读完再补推。
const GRACE = 500
// 全部模式下配对主机至少隔这么久才重读（手动刷新除外）：本机数据一变就会来一轮，不能每次都把别的电脑也查一遍。
const REMOTE_GAP = 25000
// 焦点工作区没找到、又有主机没回应时，隔这么久再找一次。
const REFOCUS_GAP = 60000

export function createHostsSource(make = (environment: string, read: typeof cli): Source => environment === LOCAL ? createSource() : remoteSource(environment, read), readCli: typeof cli = cliOn(), localName = hostname(), graceMs = GRACE, remoteGapMs = REMOTE_GAP): HostsSource {
  let focus=0
  const remotes = createRemotes(make, readCli, remoteGapMs, e => e === LOCAL ? localName : names.get(e))
  let mode: HostMode = 'follow', current = LOCAL, names = new Map<string, string>(), localSource: Source | undefined, latest: SourceResult | undefined
  const local = () => localSource ??= make(LOCAL, readCli)
  const environments = async () => {
    const { environments } = await readCli<{ environments: { id: string; name: string }[] }>('environment', 'list')
    names = new Map(environments.map(e => [e.id, e.name]))
    for (const e of environments) void remotes.learn(e.id)
    return environments.map(e => e.id)
  }
  const { nameOf } = remotes
  // 配对主机上的工作区 ID 不会变，查到一次就记住，焦点工作区开关终端时不再重复问。
  const remoteOf = new Map<string, string>()
  let lost: { workspaceId: string; at: number } | undefined
  const lookup = async (orca: OrcaWorkerApi, workspaceId: string) => {
    if (remoteOf.has(workspaceId)) return remoteOf.get(workspaceId)
    const request = focus, list = await environments().catch(e => { orca.log(`[crew] environment list failed: ${message(e)}`); return [...names.keys()] })
    let silent = false
    const found = await Promise.any(list.map(async environment => { await readCli('worktree', 'show', '--worktree', `id:${workspaceId}`, '--environment', environment).catch(e => { silent ||= isNoReply(e); throw e }); return environment })).catch(() => undefined)
    if (found) { remoteOf.set(workspaceId, found); if (remotes.offline(found)) remotes.answered(found) }
    if (request === focus) lost = !found && silent ? { workspaceId, at: Date.now() } : undefined
    return found
  }
  // 换主机后旧主机那轮可能还没读完：本机会话按游标增量读，不能并发，所以排队。
  let queue: Promise<unknown> = Promise.resolve()
  const readLocal = (orca: OrcaWorkerApi, first?: (data: SourceResult) => Promise<void>, options?: LoadOptions) => {
    const run = queue.then(() => local().load(orca, first, { ...options, covered: mode === 'all' ? [...names.values()] : undefined }))
    queue = run.catch(() => {})
    return Promise.all([run, remotes.learn(LOCAL, true)]).then(([result]) => { latest = result })
  }
  const merge = (list: string[], warnings: string[]): SourceResult => {
    const own = list.includes(LOCAL) ? latest : undefined, parts = list.filter(e => e !== LOCAL).map(e => ({ environment: e, ...remotes.present(e) }))
    // 每台配对主机都单独读、单独提示；本机 bot list 对它们的说法可能还是旧的，不再重复。
    const covered = mode === 'all' ? new Set(names.values()) : undefined
    const results = [own, ...parts.map(p => p.data)].filter(r => r !== undefined)
    return {
      rows: results.flatMap(r => r.rows), sessions: results.flatMap(r => r.sessions ?? []), limits: results.flatMap(r => r.limits ?? []),
      warnings: [...warnings, ...own?.warnings ?? [], ...parts.flatMap(p => p.warnings), ...unreachableBots(own?.unreachable?.filter(name => !covered?.has(name)))],
      behind: parts.flatMap(p => p.behind ?? []), seen: Object.fromEntries(parts.flatMap(p => p.seen === undefined ? [] : [[p.environment, p.seen]])),
      // 没核实的旧数据不参与：本机的状态事件按这个时刻判断新旧。
      observedAt: Math.min(Date.now(), own?.observedAt ?? Infinity, ...parts.map(p => p.live && p.data ? p.data.observedAt : Infinity))
    }
  }
  // lateOf：慢主机读完时补推给哪一轮；每轮都换成自己的，切过模式后旧一轮的补推会被 worker 丢掉。
  const lateOf = new Map<string, () => Promise<void> | undefined>(), hooked = new WeakSet<Promise<void>>()
  const readAll = async (orca: OrcaWorkerApi, onCore: ((data: SourceResult) => Promise<void>) | undefined, options: LoadOptions | undefined) => {
    const warnings: string[] = []
    // 只有列表读成功了才知道谁解除了配对；读不到时沿用已知的主机。
    const paired = await environments().catch(async () => { warnings.push(t('配对主机列表暂不可读')); return names.size ? [...names.keys()] : remotes.known(orca) }), list = [LOCAL, ...paired]
    await Promise.all(paired.map(e => remotes.seed(orca, e)))
    const done = new Set<string>(), runs = new Map(paired.map(e => [e, remotes.read(orca, e, true, undefined, options)]))
    for (const [e, run] of runs) void run.then(() => done.add(e))
    // 本机的快速列表先合上其他主机上一次的结果推出去。
    await readLocal(orca, onCore && (data => { latest = data; return onCore(merge(list, warnings)) }), options)
      .catch(e => { latest = { rows: [], warnings: [`${nameOf(LOCAL)}${t(' 读取失败：')}${message(e)}`], observedAt: Date.now() } })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([Promise.all(runs.values()), new Promise(r => { timer = setTimeout(r, graceMs) })])
    clearTimeout(timer)
    const slow = paired.filter(e => !done.has(e))
    for (const environment of slow) {
      // 慢主机读完后只补推一次；那时已不在全部模式就不推。
      const run = runs.get(environment)!
      lateOf.set(environment, () => options?.late?.(merge(list, warnings)))
      if (hooked.has(run)) continue
      hooked.add(run)
      void run.then(() => { if (mode === 'all') return lateOf.get(environment)?.() }).catch(() => {})
    }
    // 有上一次结果就不提示：配对主机每轮都要几秒，提示会一直挂着。
    return merge(list, warnings.concat(slow.filter(e => { const p = remotes.present(e); return !p.data && !p.behind }).map(e => `${nameOf(e)}${t(' 读取较慢，稍后补上')}`)))
  }
  const source: HostsSource = {
    view: () => mode === 'all' ? { mode, names: Object.fromEntries([...names.keys()].map(e => [e, nameOf(e)])), local: nameOf(LOCAL) } : { mode, name: nameOf(current) },
    viewKey: () => mode === 'all' ? 'all' : current === LOCAL ? '' : current,
    setMode(next) { const changed = next !== mode; mode = next; return changed },
    current() {
      if (mode === 'all') return latest && names.size ? merge([LOCAL, ...names.keys()], []) : undefined
      return current === LOCAL ? latest && merge([LOCAL], []) : remotes.present(current).data && merge([current], [])
    },
    // 选中 bot 就是打开它的 home 文件夹工作区，所以选 bot 和选工作区一样会走到这里。
    // 每次一行诊断日志（orca plugin logs），远程跟随不生效时看断在哪一步。
    async follow(orca, workspaceId) {
      const request=++focus
      const rows = workspaceId ? (await orca.host.call('workspace.list')).workspaces.filter(w => w.id === workspaceId) : []
      // 同一个 ID 可能本机和配对主机各列一行（twin），有配对主机那行就认它。
      const row = rows.find(w => w.hostId?.startsWith('runtime:')) ?? rows[0]
      if (request === focus) lost = undefined
      // 插件拿到的 workspace.list 实际只列本机工作区，配对服务器的不在里面：找不到时逐台问配对主机有没有这个工作区。
      const remote = row || !workspaceId ? undefined : await lookup(orca, workspaceId)
      const host = row ? hostOfWorkspace(row.hostId) : remote ?? current
      if (host !== LOCAL && host !== current && !remote) await environments().catch(e => orca.log(`[crew] environment list failed: ${message(e)}`))
      if(request!==focus)return false
      orca.log(`[crew] workspace.changed workspaceId=${workspaceId ?? '(none)'} hostIds=${rows.map(w => w.hostId ?? 'null').join(',') || `(no match${row || !workspaceId ? '' : `; paired host ${remote ?? 'none'}`})`} source=${host === LOCAL ? 'local' : `environment ${host} (${nameOf(host)})`} mode=${mode}`)
      if (host === current) return false
      current = host
      return mode === 'follow'
    },
    async refocus(orca, now) {
      const target = lost, request = focus
      if (!target || mode !== 'follow' || !now && Date.now() - target.at < REFOCUS_GAP) return false
      target.at = Date.now()
      const found = await lookup(orca, target.workspaceId)
      if (!found || request !== focus || mode !== 'follow' || found === current) return false
      orca.log(`[crew] workspaceId=${target.workspaceId} found on environment ${found} (${nameOf(found)})`)
      current = found
      return true
    },
    localRows: (orca,rows,hints) => local().localRows?.(orca,rows,hints) ?? Promise.resolve(rows),
    prepare: orca => local().prepare?.(orca) ?? Promise.resolve(),
    async load(orca, onCore, options) {
      // 先认出上次就连不上的主机，它们先探测，不和整套命令一起发。
      await Promise.all((await remotes.known(orca)).map(e => remotes.seed(orca, e)))
      if (mode === 'all') return readAll(orca, onCore, options)
      const environment = current
      if (environment === LOCAL) await readLocal(orca, onCore, options)
      else { await remotes.seed(orca, environment); await remotes.read(orca, environment, false, onCore, options) }
      return merge([environment], [])
    },
    open: (orca, row) => (row.host ? remotes.sourceOf(row.host) : local()).open(orca, row),
    openReport: (orca, path) => local().openReport!(orca, path),
    openPanel: () => local().openPanel()
  }
  return source
}
