import { hostname } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { cli, cliOn, isNoReply, isUnreachable } from './cli'
import { CORE_KEY, cacheGet } from './cache'
import { ALL_SNAPSHOT_KEY } from './cache-key'
import { createSource, type LoadOptions, type Source, type SourceResult } from './data'
import { lastSeen, lastSeenSession, longAway, type HostMode, type HostView, type Snapshot } from './protocol'
import { t } from './i18n'
import { fillMissed, type Missed } from './missed'

const LOCAL = 'local'
const message = (e: unknown) => e instanceof Error ? e.message : String(e)
const unreachableBots = (names: string[] = []) => names.length ? [`${names.length}${t(' 个 bot 主机不可达，其数据未计入')}${t('：')}${names.join(t('、'))}`] : []
// 插件 worker 总在打开 Orca 窗口的这台电脑上跑；配对的远程 Orca 的工作区在 workspace.list 里记为 runtime:<环境 ID>。
// 本机、SSH 主机和没记主机的文件夹，派活数据都在本机 Orca 里。
export const hostOfWorkspace = (hostId?: string | null) => hostId?.startsWith('runtime:') ? decodeURIComponent(hostId.slice('runtime:'.length)) : LOCAL

/** viewKey：正在看的是哪台主机（本机跟随为空串，全部模式为 all，否则是环境 ID），用来分开存快照、丢弃换主机前的结果。 */
export type HostsSource = Source & { view(): HostView; viewKey(): string; setMode(mode: HostMode): boolean; follow(orca: OrcaWorkerApi, workspaceId?: string): Promise<boolean> }

// 远程主机只读 Orca CLI（含 worktree ps 的子任务），不读本机会话文件。
export const remoteSource = (environment: string, read: typeof cli) => createSource(read, Date.now, null, `${CORE_KEY}:${environment}`)

// 全部模式下本机读完后，最多再等远程主机这么久；没读完的先用它上一次的结果，读完再补推。
const GRACE = 500
// 全部模式下配对主机至少隔这么久才重读（手动刷新除外）：本机数据一变就会来一轮，不能每次都把别的电脑也查一遍。
const REMOTE_GAP = 25000
// 确认连不上后隔多久再探测，从上次探测开始算。封顶 30 秒：worker 每 30 秒来一轮，恢复后约一分钟内就能补上。
const RETRY = [10000, 20000, 30000]
// 离线很久的（如送修几天）放慢到一分钟一次。
const LONG_RETRY = 60000
// 有命令没等到回应的机器，连续一轮、两轮及以上之后隔多久再读；有一轮全部有回应就回到原来的节奏。
const SLOW_GAP = [60000, 120000]
// 一条都没回应、已经等空这么多条，这一轮剩下的不再发。
const GIVE_UP = 4

export function createHostsSource(make = (environment: string, read: typeof cli): Source => environment === LOCAL ? createSource() : remoteSource(environment, read), readCli: typeof cli = cliOn(), localName = hostname(), graceMs = GRACE, remoteGapMs = REMOTE_GAP): HostsSource {
  let focus=0
  const sources = new Map<string, Source>()
  const sourceOf = (environment: string) => { let source = sources.get(environment); if (!source) sources.set(environment, source = make(environment, reader(environment))); return source }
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
  const ask = (environment: string) => {
    let run = asking.get(environment)
    if (!run) asking.set(environment, run = readCli<{ machineName?: string }>('host', 'name', ...(environment === LOCAL ? [] : ['--environment', environment]))
      .then(r => { if (r?.machineName) machines.set(environment, r.machineName) })
      .finally(() => asking.delete(environment)))
    return run
  }
  const learn = (environment: string) => machines.has(environment) || offline.has(environment) ? Promise.resolve() : ask(environment).catch(() => {})
  // 已确认连不上的配对主机。单条命令连不上可能只是机器忙，再用 host name 探测一次也连不上才算；探测超时不算。
  // 已经算连不上的，要等探测有回应才算恢复。
  const offline = new Map<string, { tried: number; misses: number; error: unknown }>(), probing = new Map<string, Promise<void>>()
  const probe = (environment: string) => {
    let run = probing.get(environment)
    if (!run) {
      const tried = Date.now()
      probing.set(environment, run = ask(environment)
        .catch(error => { if (isUnreachable(error) || offline.has(environment) && error?.killed) return { tried, misses: (offline.get(environment)?.misses ?? 0) + 1, error } })
        .then(miss => { if (miss) offline.set(environment, miss); else offline.delete(environment) })
        .finally(() => probing.delete(environment)))
    }
    return run
  }
  // 配对主机的 CLI：一轮读到一半确认连不上，剩下的命令立即失败，不再各等一遍。
  const reader = (environment: string): typeof cli => async <T>(...args: string[]) => {
    const run = async () => {
      const down = offline.get(environment), count = replies.get(environment)
      if (down) throw down.error
      if (count && !count.ok && count.lost >= GIVE_UP) throw count.error
      try {
        const result = await readCli<T>(...args, '--environment', environment)
        if (count) count.ok++
        return result
      } catch (e) {
        if (isUnreachable(e)) await probe(environment)
        if (count && !offline.has(environment)) { if (isNoReply(e)) { count.lost++; count.error = e } else count.ok++ }
        throw e
      }
    }
    // 忙的机器一条一条问；点击跳转不排队。
    return slow.has(environment) && args[0] !== 'terminal' ? queued(`${environment} commands`, run) : run()
  }
  // replies：这一轮有回应、没回应的命令数。slow：连续几轮有命令没等到回应。
  const replies = new Map<string, { ok: number; lost: number; error?: unknown }>(), slow = new Map<string, number>()
  // 上次快照里的机器名：启动时就连不上的机器问不到设备名，配对时存的又常是 IP。
  const savedNames = new Map<string, string>()
  const nameOf = (environment: string) => machines.get(environment) ?? savedNames.get(environment) ?? (environment === LOCAL ? localName : names.get(environment) ?? environment)
  // 配对主机上的工作区 ID 不会变，查到一次就记住，焦点工作区开关终端时不再重复问。
  const remoteOf = new Map<string, string>()
  const lookup = async (orca: OrcaWorkerApi, workspaceId: string) => {
    if (remoteOf.has(workspaceId)) return remoteOf.get(workspaceId)
    const list = await environments().catch(e => { orca.log(`[crew] environment list failed: ${e instanceof Error ? e.message : String(e)}`); return [] })
    const found = await Promise.any(list.filter(e => !offline.has(e)).map(async environment => { await readCli('worktree', 'show', '--worktree', `id:${workspaceId}`, '--environment', environment); return environment })).catch(() => undefined)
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
    const prefix = (text: string) => `${nameOf(environment)} · ${text}`
    const tagged = (data: SourceResult): SourceResult => environment === LOCAL ? data : { ...data, rows: data.rows.map(tag), sessions: data.sessions?.map(tag) }
    const quick = first && (async (data: SourceResult) => { if (!offline.has(environment)) await first(tagged(data)) })
    try {
      const [result] = await Promise.all([queued(environment, () => sourceOf(environment).load(orca, quick, environment === LOCAL ? { ...options, offline: [...offline.keys()].map(e => names.get(e) ?? e) } : options?.fresh ? { fresh: true } : undefined)), learn(environment)])
      if (environment === LOCAL || offline.has(environment)) return result
      if (!replies.get(environment)?.ok && replies.get(environment)?.lost) return result
      const warnings = [...result.warnings, ...unreachableBots(result.unreachable)], said = warnings.join(' | ')
      if (said !== warned.get(environment)) { warned.set(environment, said); if (said) orca.log(`[crew] environment ${environment} (${nameOf(environment)}) warnings: ${said}`) }
      return { ...tagged(result), warnings: warnings.map(prefix), limits: result.limits?.map(prefix), unreachable: undefined }
    } catch (e) {
      if (environment !== LOCAL && !offline.has(environment) && !isNoReply(e)) orca.log(`[crew] environment ${environment} (${nameOf(environment)}) read failed: ${e instanceof Error ? e.message : String(e)}`)
      throw e
    }
  }
  // 全部模式：每台主机最近一次结果；远程正在读的那一轮（慢主机不叠加新一轮）。
  // lateOf：慢主机读完时补推给哪一轮；每轮都换成自己的，切过模式后旧一轮的补推会被 worker 丢掉。
  // unread：latest 里还不是这次启动后读到的数据，或最近一轮没读成；和 offline 的一样，行都只当「上次看到」。
  const readAt = new Map<string, number>(), latest = new Map<string, SourceResult>(), unread = new Set<string>(), inflight = new Map<string, Promise<unknown>>(), lateOf = new Map<string, () => Promise<void> | undefined>()
  const merge = (list: string[], warnings: string[]): SourceResult => {
    const results = list.map(e => latest.get(e)).filter(r => r !== undefined), old = list.filter(e => offline.has(e) || unread.has(e))
    // 本机的 bot list 也会报这台机器不可达，已经单独提示的不再说一遍。
    const bots = results.flatMap(r => r.unreachable ?? []).filter(name => !old.some(e => offline.has(e) && names.get(e) === name))
    const gone = new Set(list.filter(e => (old.includes(e) || missed.get(e)?.has('all')) && longAway(seenAt.get(e))))
    return {
      rows: results.flatMap(r => r.rows).filter(r => r.status !== 'last-seen' || !gone.has(r.host!)).map(r => r.subagents && gone.has(r.host!) ? { ...r, subagents: r.subagents.filter(s => s.status === 'done') } : r),
      sessions: results.flatMap(r => r.sessions ?? []).filter(s => !gone.has(s.host!)),
      warnings: [...warnings, ...results.flatMap(r => r.warnings), ...unreachableBots(bots)], limits: results.flatMap(r => r.limits ?? []),
      behind: list.filter(e => old.includes(e) || missed.get(e)?.size).map(e => {
        if (old.includes(e)) return { host: e, name: nameOf(e), at: seenAt.get(e), offline: offline.has(e) }
        const times = [...missed.get(e)!.values()]
        return { host: e, name: nameOf(e), at: times.includes(undefined) ? undefined : Math.min(...times as number[]), offline: false, slow: true }
      }),
      // 旧数据的时刻不参与：本机的状态事件按这个时刻判断新旧。
      observedAt: Math.min(Date.now(), ...list.filter(e => !old.includes(e)).map(e => latest.get(e)?.observedAt ?? Infinity))
    }
  }
  // missed：最近一轮没读到的部分，和它们上次读到的时刻。
  const seenAt = new Map<string, number>(), missed = new Map<string, Missed>()
  const miss = (environment: string, parts: string[] = []) => {
    const before = missed.get(environment)
    const now: Missed = new Map(parts.map(part => [part, before?.has(part) ? before.get(part) : seenAt.get(environment)]))
    missed.set(environment, now)
    return now
  }
  const keep = (environment: string, warnings: string[] = []) => {
    const last = latest.get(environment)
    latest.set(environment, { rows: last?.rows.map(lastSeen) ?? [], sessions: last?.sessions?.map(lastSeenSession), warnings, observedAt: Date.now() })
  }
  // 重启后还没读到配对主机时，先接着用上次快照里它的行。
  let seeding: Promise<void> | undefined
  const seed = (orca: OrcaWorkerApi) => seeding ??= (async () => {
    const saved = await cacheGet<Snapshot>(orca.storage, ALL_SNAPSHOT_KEY)
    for (const [environment, name] of Object.entries(saved?.host?.names ?? {})) {
      savedNames.set(environment, name)
      const mine = (x: { host?: string }) => x.host === environment, old = saved!.behind?.find(b => mine(b) && !b.slow), at = old ? old.at : saved!.updatedAt
      if (typeof at !== 'number') continue
      seenAt.set(environment, at); unread.add(environment)
      latest.set(environment, { rows: saved!.rows.filter(mine), sessions: saved!.sessions?.filter(mine), warnings: [], observedAt: at })
      keep(environment)
    }
  })()
  // 读一台配对主机，结果放进 latest。已确认连不上的先探测，还连不上就不跑整套命令，上次的行留着。
  const readRemote = async (orca: OrcaWorkerApi, environment: string, first?: (data: SourceResult) => Promise<void>, options?: LoadOptions) => {
    const down = offline.get(environment), rounds = slow.get(environment) ?? 0, who = `[crew] environment ${environment} (${nameOf(environment)})`
    const since = down?.tried ?? readAt.get(environment) ?? 0
    const wait = Math.max(rounds ? SLOW_GAP[Math.min(rounds, SLOW_GAP.length) - 1] : 0, down ? longAway(seenAt.get(environment)) ? LONG_RETRY : RETRY[Math.min(down.misses, RETRY.length) - 1] : 0)
    if (!options?.fresh && Date.now() - since < wait) return
    if (down) await probe(environment)
    if (!offline.has(environment)) {
      const count: { ok: number; lost: number; error?: unknown } = { ok: 0, lost: 0 }
      replies.set(environment, count)
      const result = await readOne(orca, environment, first, options).catch(e => { if (!offline.has(environment) && !isNoReply(e)) throw e }).finally(() => readAt.set(environment, Date.now()))
      const gone = offline.has(environment)
      // 一条回应都没有，和连不上一样处理。
      if (!gone && !count.ok && count.lost) offline.set(environment, { tried: Date.now(), misses: (down?.misses ?? 0) + 1, error: count.error })
      if (count.lost && !gone) slow.set(environment, rounds + 1); else slow.delete(environment)
      if (!offline.has(environment)) {
        if (down) orca.log(`${who} reachable again`)
        if (!!count.lost !== !!rounds) orca.log(`${who} ${count.lost ? `slow: ${count.lost} commands got no reply` : 'answers normally again'}`)
        if (result) {
          latest.set(environment, fillMissed(result, latest.get(environment), miss(environment, result.missed)))
          seenAt.set(environment, result.observedAt); unread.delete(environment)
        } else { miss(environment, ['all']); keep(environment) }
        return
      }
      if (!down) orca.log(`${who} unreachable: ${message(offline.get(environment)?.error)}`)
      warned.delete(environment)
    // 本来只是不回话，现在真连不上了：回到便宜探测的短间隔。
    } else if (isUnreachable(offline.get(environment)?.error)) slow.delete(environment)
    keep(environment)
  }
  const readAll = async (orca: OrcaWorkerApi, onCore: ((data: SourceResult) => Promise<void>) | undefined, options: LoadOptions | undefined) => {
    const warnings: string[] = []
    const list = [LOCAL, ...await environments().catch(() => { warnings.push(t('配对主机列表暂不可读')); return [...names.keys()] })]
    const settle = (environment: string): Promise<unknown> => {
      const running = environment === LOCAL ? undefined : inflight.get(environment)
      if (running) return running
      const last = environment === LOCAL || options?.fresh || offline.has(environment) ? undefined : readAt.get(environment)
      if (last !== undefined && Date.now() - last < remoteGapMs) return Promise.resolve()
      // 本机的快速列表先合上其他主机上一次的结果推出去。
      const first = environment === LOCAL && onCore ? (data: SourceResult) => { latest.set(LOCAL, data); return onCore(merge(list, warnings)) } : undefined
      const run = (environment === LOCAL ? readOne(orca, environment, first, options).then(result => { latest.set(LOCAL, result) }) : readRemote(orca, environment, undefined, options))
        .catch(e => {
          const warnings = [`${nameOf(environment)}${t(' 读取失败：')}${message(e)}`]
          if (environment === LOCAL) { latest.set(LOCAL, { rows: [], warnings, observedAt: Date.now() }); return }
          if (seenAt.has(environment)) unread.add(environment)
          keep(environment, warnings)
        })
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
    async load(orca, onCore, options) {
      await seed(orca)
      if (mode === 'all') return readAll(orca, onCore, options)
      const environment = current
      if (environment === LOCAL) latest.set(LOCAL, await readOne(orca, LOCAL, onCore, options))
      else await readRemote(orca, environment, onCore, options)
      return merge([environment], [])
    },
    open: (orca, row) => sourceOf(row.host ?? LOCAL).open(orca, row),
    openReport: (orca, path) => sourceOf(LOCAL).openReport!(orca, path),
    openPanel: () => sourceOf(LOCAL).openPanel()
  }
}
