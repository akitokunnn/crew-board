import { hostname } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { cli, cliOn, isNoReply } from './cli'
import { CORE_KEY } from './cache'
import { createSource, type LoadOptions, type Source, type SourceResult } from './data'
import type { HostMode, HostView } from './protocol'
import { localQueue } from './queue'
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
// 配对列表很少变，和 bot 列表一样最多用这么久；手动刷新立即重读。
const PAIRED_FOR = 10 * 60000
// 焦点工作区没找到、又有主机没回应时，隔这么久再找一次。
const REFOCUS_GAP = 60000

// 很慢的机器单条命令等这么久；平时 20 秒（见 cli.ts）。
const PATIENT = 60000

export function createHostsSource(make = (environment: string, read: typeof cli): Source => environment === LOCAL ? createSource(undefined, undefined, undefined, undefined, localQueue) : remoteSource(environment, read), givenCli?: typeof cli, localName = hostname(), graceMs = GRACE, remoteGapMs = REMOTE_GAP): HostsSource {
  let focus=0
  const readCli = givenCli ?? cliOn()
  // names：最近一次读成功的配对列表；还没读到过就没有。
  let mode: HostMode = 'follow', current = LOCAL, names: Map<string, string> | undefined, localSource: Source | undefined, latest: SourceResult | undefined
  const remotes = createRemotes(make, readCli, givenCli ?? cliOn(undefined, PATIENT), e => e === LOCAL ? localName : names?.get(e)), { nameOf } = remotes
  const local = () => localSource ??= make(LOCAL, readCli)
  // 配对主机上的工作区 ID 不会变，查到一次就记住，焦点工作区开关终端时不再重复问。
  const remoteOf = new Map<string, string>()
  let asked = 0, listed = 0, listedAt = 0
  // 读成功才知道谁解除了配对：它的数据、记住的工作区一起作废。
  const environments = async () => {
    const turn = ++asked, { environments } = await localQueue(() => readCli<{ environments: { id: string; name: string }[] }>('environment', 'list'))
    if (turn < listed) return
    listed = turn; listedAt = Date.now()
    const paired = names = new Map(environments.map(e => [e.id, e.name]))
    remotes.keepOnly(paired)
    for (const [id, environment] of remoteOf) if (!paired.has(environment)) remoteOf.delete(id)
    if (!paired.has(current)) current = LOCAL
  }
  let lost: { workspaceId: string; at: number } | undefined
  const lookup = async (orca: OrcaWorkerApi, workspaceId: string) => {
    if (remoteOf.has(workspaceId)) return remoteOf.get(workspaceId)
    const request = focus
    // 列表没读到，或有主机没回应：不能断定哪都没有，之后再找。
    let silent = false
    await environments().catch(e => { silent = true; orca.log(`[crew] environment list failed: ${message(e)}`) })
    const found = await Promise.any([...names?.keys() ?? []].map(async environment => { await readCli('worktree', 'show', '--worktree', `id:${workspaceId}`, '--environment', environment).catch(e => { silent ||= isNoReply(e); throw e }); return environment })).catch(() => undefined)
    if (found) { remoteOf.set(workspaceId, found); remotes.answered(found) }
    if (request === focus) lost = !found && silent ? { workspaceId, at: Date.now() } : undefined
    return found
  }
  // 换主机后旧主机那轮可能还没读完：本机会话按游标增量读，不能并发，所以排队。
  let queue: Promise<unknown> = Promise.resolve()
  const readLocal = async (orca: OrcaWorkerApi, first?: (data: SourceResult) => Promise<void>, options?: LoadOptions) => {
    const run = queue.then(() => local().load(orca, first, { ...options, covered: mode === 'all' ? [...names?.values() ?? []] : undefined }))
    queue = run.catch(() => {})
    const [result] = await Promise.all([run, options?.rebuild ? undefined : localQueue(async () => remotes.learnLocal(LOCAL), true)])
    latest = result
  }
  const viewKey = () => mode === 'all' ? 'all' : current === LOCAL ? '' : current
  // 总按现在的配对列表和各主机记录合并，晚到的补推也一样。
  const merge = (warnings: string[] = []): SourceResult => {
    const own = mode === 'all' || current === LOCAL ? latest : undefined
    const parts = (mode === 'all' ? [...names?.keys() ?? []] : current === LOCAL ? [] : [current]).map(e => ({ environment: e, ...remotes.present(e) }))
    // 每台配对主机都单独读、单独提示；本机 bot list 对它们的说法可能还是旧的，不再重复。
    const covered = mode === 'all' ? new Set(names?.values()) : undefined
    const results = [own, ...parts.map(p => p.data)].filter(r => r !== undefined)
    return {
      rows: results.flatMap(r => r.rows), sessions: results.flatMap(r => r.sessions ?? []), limits: results.flatMap(r => r.limits ?? []),
      warnings: [...warnings, ...own?.warnings ?? [], ...parts.flatMap(p => p.pending ? [`${nameOf(p.environment)}${t(' 读取较慢，稍后补上')}`] : p.warnings), ...unreachableBots(own?.unreachable?.filter(name => !covered?.has(name)))],
      behind: parts.flatMap(p => p.behind ?? []), seen: Object.fromEntries(parts.flatMap(p => p.at === undefined ? [] : [[p.environment, p.at]])),
      // 本机的状态事件按这个时刻判断新旧，配对主机的不参与。
      observedAt: own?.observedAt ?? Date.now()
    }
  }
  // 慢主机读完时补推给最近一轮；手动刷新补的那次替掉它前面的，只推最后的结果。
  const late = new Map<string, { run: Promise<void>; key: string; push: () => Promise<void> | undefined }>()
  let said: string[] = []
  const load = async (orca: OrcaWorkerApi, onCore: ((data: SourceResult) => Promise<void>) | undefined, options: LoadOptions | undefined) => {
    const all = mode === 'all'
    // 本机补到了详情：只重拼本机的，别的主机和配对列表都不读。
    if (options?.rebuild) { if (all || current === LOCAL) await readLocal(orca, undefined, options); return merge(said) }
    const warnings: string[] = said = []
    // 跟随的主机可能已解除配对：手动刷新或它整轮拒绝时复核，确认了就改回本机。
    if ((all || current !== LOCAL) && (options?.fresh || all && Date.now() - listedAt >= PAIRED_FOR || (all ? [...names?.keys() ?? []] : [current]).some(remotes.refused))) await environments().catch(async () => { if (all) warnings.push(t('配对主机列表暂不可读')); names ??= await remotes.savedNames(orca) })
    const key = viewKey()
    const paired = all ? [...names!.keys()] : current === LOCAL ? [] : [current]
    await Promise.all(paired.map(e => remotes.seed(orca, e)))
    const done = new Set<string>(), runs = new Map(paired.map(e => [e, remotes.read(orca, e, !!options?.fresh, all ? remoteGapMs : 0, options?.wanted)]))
    for (const [e, run] of runs) void run.then(() => done.add(e))
    // 本机的快速列表先合上其他主机上一次的结果推出去。
    if (all || !paired.length) await readLocal(orca, onCore && (data => { latest = data; return onCore(merge(warnings)) }), options).catch(e => {
      if (!all) throw e
      latest = { rows: [], warnings: [`${nameOf(LOCAL)}${t(' 读取失败：')}${message(e)}`], observedAt: Date.now() }
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([Promise.all(runs.values()), new Promise(r => { timer = setTimeout(r, graceMs) })])
    clearTimeout(timer)
    for (const [e, run] of runs) if (!done.has(e)) {
      const before = late.get(e)?.run
      late.set(e, { run, key, push: () => options?.late?.(merge(warnings)) })
      if (before !== run) void run.then(() => { const last = late.get(e); if (last?.run !== run) return; late.delete(e); if (last.key === viewKey()) return last.push() }).catch(() => {})
    }
    return merge(warnings)
  }
  return {
    view: () => mode === 'all' ? { mode, names: names && Object.fromEntries([...names.keys()].map(e => [e, nameOf(e)])), local: nameOf(LOCAL) } : { mode, name: nameOf(current) },
    viewKey, load,
    setMode(next) { const changed = next !== mode; mode = next; return changed },
    current: () => (mode === 'all' ? latest && names : current === LOCAL ? latest : remotes.present(current).data) && merge(),
    // 选中 bot 就是打开它的 home 文件夹工作区，所以选 bot 和选工作区一样会走到这里。
    // 每次一行诊断日志（orca plugin logs），远程跟随不生效时看断在哪一步。
    async follow(orca, workspaceId) {
      const request=++focus, before=current
      const rows = workspaceId ? (await orca.host.call('workspace.list')).workspaces.filter(w => w.id === workspaceId) : []
      // 同一个 ID 可能本机和配对主机各列一行（twin），有配对主机那行就认它。
      const row = rows.find(w => w.hostId?.startsWith('runtime:')) ?? rows[0]
      if (request === focus) lost = undefined
      // 插件拿到的 workspace.list 实际只列本机工作区，配对服务器的不在里面：找不到时逐台问配对主机有没有这个工作区。
      const remote = row || !workspaceId ? undefined : await lookup(orca, workspaceId)
      const host = row ? hostOfWorkspace(row.hostId) : remote ?? current
      if (host !== LOCAL && host !== before && !remote) await environments().catch(e => orca.log(`[crew] environment list failed: ${message(e)}`))
      if(request!==focus)return false
      orca.log(`[crew] workspace.changed workspaceId=${workspaceId ?? '(none)'} hostIds=${rows.map(w => w.hostId ?? 'null').join(',') || `(no match${row || !workspaceId ? '' : `; paired host ${remote ?? 'none'}`})`} source=${host === LOCAL ? 'local' : `environment ${host} (${nameOf(host)})`} mode=${mode}`)
      current = host
      if (host === before) return false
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
    open: (orca, row) => (row.host ? remotes.sourceOf(row.host) : local()).open(orca, row),
    openReport: (orca, path) => local().openReport!(orca, path),
    openPanel: () => local().openPanel()
  }
}
