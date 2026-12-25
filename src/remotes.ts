import { isNoReply, isUnreachable, type cli } from './cli'
import type { OrcaWorkerApi } from 'orca/worker'
import { SNAPSHOT_KEY, cacheGet } from './cache'
import { ALL_SNAPSHOT_KEY } from './cache-key'
import type { Source, SourceResult } from './data'
import { isRecent, lastSeen, lastSeenSession, longAway, namesIn, readTime, recallRows, recallSessions, type Behind, type Snapshot } from './protocol'
import { t } from './i18n'

export const message = (e: unknown) => e instanceof Error ? e.message : String(e)
export const unreachableBots = (names: string[] = []) => names.length ? [`${names.length}${t(' 个 bot 主机不可达，其数据未计入')}${t('：')}${names.join(t('、'))}`] : []

// 确认连不上后隔多久再探测。封顶 30 秒：worker 每 30 秒来一轮，恢复后约一分钟内就能补上。
const RETRY = [10000, 20000, 30000]
// 很久没读到的（如送修几天）放慢到一分钟一次。
const LONG_RETRY = 60000
// 很慢的机器，连续一轮、两轮及以上没读全之后的间隔。
const SLOW_GAP = [60000, 120000]
// 很慢的机器读全了，但还有命令要这么久：并行发多半又会超时，继续一条一条来。
const STRAINED = 10000
// 只管标题和报告的命令：没等到回应就用已有的，不算这一轮没读全。谁在干、谁在等不靠它们。
const optional = (args: string[]) => args[0] === 'bot' && (args[1] === 'chats' || args[1] === 'item')
const step = (gaps: number[], n: number) => n ? gaps[Math.min(n, gaps.length) - 1] : 0

/**
 * 一台配对主机的全部状态，只有 round 结束时才改。data 是最近一次完整读到的原样数据，at 是读完它的时刻；
 * 一轮里有命令没等到回应就整份不用。从没完整读到过时 data 可以是读到的一部分，at 没有。
 * unread：这次启动后还没读到，或最近一轮没读成；slow：最近一轮有命令没等到回应。
 */
type Host = {
  state: 'unread' | 'ok' | 'slow' | 'offline'; data?: SourceResult; at?: number; warnings: string[]
  /** data 是这次启动后读全的，之后也没断过：最近几分钟内可以当现在的。存盘恢复的、掉过线的，再读全之前只当上次看到。 */
  current?: boolean
  /** 上次关掉时就连不上：先探测，有回应再读全套。 */
  suspect?: boolean
  /** 退避从这个时刻算。slowRounds 不为 0 时命令一条一条发，单条等得更久。 */
  tried: number; misses: number; slowRounds: number
  /** 最近一次来读的还要不要它的数据：不要了就不再补详情。 */
  wanted?: () => boolean
  /** 最近一轮什么都没读到，而且是被明确拒绝，不是没回应：可能已解除配对。 */
  refused?: boolean
}
/** 一轮读取里命令的下场。迟到的回调只写自己那一轮，不碰 Host。 */
type Round = { ok: number; failed: number; lost: number; skipped?: boolean; slowest: number; down?: unknown; probe?: Promise<unknown> }

/** patientCli 和 readCli 一样，只是单条超时更长。 */
export function createRemotes(make: (environment: string, read: typeof cli) => Source, readCli: typeof cli, patientCli: typeof cli, pairedName: (environment: string) => string | undefined) {
  const hosts = new Map<string, Host>(), rounds = new Map<string, Round>(), sources = new Map<string, Source>()
  const host = (environment: string) => { let h = hosts.get(environment); if (!h) hosts.set(environment, h = { state: 'unread', warnings: [], tried: 0, misses: 0, slowRounds: 0 }); return h }

  // 显示用 Orca 报的设备名（orca host name）：配对时存的环境名常是 IP。查到就记住；查不到用上次快照里的，再退回原名。
  const machines = new Map<string, string>(), savedNames = new Map<string, string>()
  const ask = async (environment: string, read: typeof cli, ...on: string[]) => { const r = await read<{ machineName?: string }>('host', 'name', ...on); if (r?.machineName) machines.set(environment, r.machineName) }
  const nameOf = (environment: string) => machines.get(environment) ?? savedNames.get(environment) ?? pairedName(environment) ?? environment
  // 有回应时给 undefined，否则给原因。旧版 Orca 没有 host name，也算有回应；探测自己出错不算。
  const probe = (environment: string) => ask(environment, patientCli, '--environment', environment).then(() => undefined, (e: unknown) => (e as { code?: unknown })?.code === 'method_not_found' ? undefined : e ?? new Error())

  const lanes = new Map<string, Promise<unknown>>()
  // 单条命令连不上可能只是机器忙，再探测一次也连不上才算整台掉线。有一条没等到回应，这一轮就不会用了，剩下的不再发；可有可无的只是同类不再发。
  const reader = (environment: string): typeof cli => <T>(...args: string[]) => {
    // 点击跳转不是采集：直接发，不排队、不跳过，也不算进这一轮。
    if (args[0] === 'terminal') return readCli<T>(...args, '--environment', environment)
    const r = rounds.get(environment), slow = !!hosts.get(environment)?.slowRounds
    const run = async () => {
      // 没发出去的按连不上报：data.ts 不会把它当成问过一次。
      if (r?.down || r?.lost || r?.skipped && optional(args)) throw Object.assign(new Error('skipped'), { code: 'remote_runtime_unavailable' })
      const started = Date.now()
      try {
        const result = await (slow ? patientCli : readCli)<T>(...args, '--environment', environment)
        if (r) { r.ok++; r.slowest = Math.max(r.slowest, Date.now() - started) }
        return result
      } catch (e) {
        if (r && isUnreachable(e) && isUnreachable(await (r.probe ??= probe(environment)))) r.down = e
        if (r && !r.down) !isNoReply(e) ? r.failed++ : optional(args) ? r.skipped = true : r.lost++
        throw e
      }
    }
    // 忙的机器一条一条问。
    if (!slow) return run()
    const next = (lanes.get(environment) ?? Promise.resolve()).then(run, run)
    lanes.set(environment, next.catch(() => {}))
    return next
  }
  const sourceOf = (environment: string) => { let source = sources.get(environment); if (!source) sources.set(environment, source = make(environment, reader(environment))); return source }

  // 重启后先接着用存盘的数据：全部主机和单独跟随各有一份快照，用这台主机读得较晚的那份；是不是连不上看较晚存的那份。
  let all: Promise<Snapshot | undefined> | undefined
  const stored = (orca: OrcaWorkerApi) => all ??= cacheGet<Snapshot>(orca.storage, ALL_SNAPSHOT_KEY)
  const seeding = new Map<string, Promise<void>>()
  const seed = (orca: OrcaWorkerApi, environment: string) => {
    let run = seeding.get(environment)
    if (!run) seeding.set(environment, run = (async () => {
      const both = [await stored(orca), await cacheGet<Snapshot>(orca.storage, `${SNAPSHOT_KEY}:${environment}`)].filter(s => s !== undefined).sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))
      const h = host(environment), mine = (x: { host?: string }) => x.host === environment
      h.suspect = both.at(-1)?.behind?.some(b => mine(b) && b.offline)
      for (const s of both) {
        const at = readTime(s, environment), name = namesIn(s)[environment]
        if (name) savedNames.set(environment, name)
        if (at === undefined || at < (h.at ?? 0)) continue
        h.at = at
        h.data = { rows: s.rows.filter(mine), sessions: s.sessions?.filter(mine), limits: s.limits?.filter(l => l.startsWith(`${name} · `)), warnings: [], observedAt: at }
      }
    })())
    return run
  }

  const warned = new Map<string, string>()
  const round = async (orca: OrcaWorkerApi, environment: string, fresh: boolean, gap: number) => {
    const h = host(environment), was = h.state, slow = h.slowRounds, started = Date.now()
    if (!fresh && started - h.tried < Math.max(step(SLOW_GAP, slow), was === 'offline' ? longAway(h.at) ? LONG_RETRY : step(RETRY, h.misses) : gap)) return
    const log = (text: string) => orca.log(`[crew] environment ${environment} (${nameOf(environment)}) ${text}`)
    const offline = (error: unknown) => {
      Object.assign(h, { state: 'offline', current: false, suspect: false, warnings: [], tried: started, misses: h.misses + 1, slowRounds: 0, refused: !isNoReply(error) })
      warned.delete(environment)
      if (was !== 'offline') log(`unreachable: ${message(error)}`)
    }
    if (was === 'offline' || h.suspect) {
      const failure = await probe(environment)
      if (failure) return offline(failure)
    }
    const r: Round = { ok: 0, failed: 0, lost: 0, slowest: 0 }
    rounds.set(environment, r)
    let result: SourceResult | undefined, error: unknown
    try { result = await sourceOf(environment).load(orca, undefined, { fresh, wanted: () => h.wanted?.() !== false }) } catch (e) { error = e }
    // 什么都没等到：只是慢还是整台没回应，再问一次才知道。
    if (!r.down && !r.ok && r.lost) r.down = await (r.probe ??= probe(environment))
    if (r.down) return offline(r.down)
    if (!r.lost && !machines.has(environment)) await ask(environment, patientCli, '--environment', environment).catch(() => {})

    const prefix = (text: string) => `${nameOf(environment)} · ${text}`, tag = <T>(row: T) => ({ ...row, host: environment })
    const warnings = result ? [...result.warnings, ...!r.lost && result.kept || [], ...unreachableBots(result.unreachable)] : isNoReply(error) ? [] : [`${t('读取失败')}${t('：')}${message(error)}`]
    Object.assign(h, { warnings: warnings.map(prefix), tried: r.lost ? started : Date.now(), slowRounds: r.lost ? slow + 1 : r.skipped || slow && r.slowest > STRAINED ? 1 : 0 })
    const said = warnings.join(' | ')
    if (said !== (warned.get(environment) ?? '')) { warned.set(environment, said); if (said) log(`warnings: ${said}`) }
    if (!!h.slowRounds !== !!slow) log(h.slowRounds ? 'slow: a command got no reply' : 'answers normally again')
    // 对方每条都报错，等于什么都没读到：已经算连不上的，读到东西才算恢复。
    h.refused = !r.lost && (!result || !r.ok && r.failed > 0)
    if (h.refused) { if (was !== 'offline') h.state = 'unread'; return }
    h.state = r.lost ? 'slow' : 'ok'
    if (result && (!r.lost || h.at === undefined)) h.data = { ...result, rows: result.rows.map(tag), sessions: result.sessions?.map(tag), limits: result.limits?.map(prefix) }
    if (r.lost) return
    Object.assign(h, { at: Date.now(), current: true, suspect: false, misses: 0 })
    if (was === 'offline') log('reachable again')
  }

  const inflight = new Map<string, { run: Promise<void>; again?: Promise<void> }>()
  return {
    sourceOf, nameOf, seed,
    learnLocal: (environment: string) => machines.has(environment) ? undefined : ask(environment, readCli).catch(() => {}),
    savedNames: async (orca: OrcaWorkerApi) => new Map(Object.entries(namesIn(await stored(orca) ?? { rows: [], updatedAt: null }))),
    /** 解除配对的整份丢掉；它还在跑的那轮只会写到丢掉的记录里。之后重新配对也从头读，不用旧快照。 */
    keepOnly(paired: Map<string, string>) {
      for (const environment of new Set([...hosts.keys(), ...seeding.keys()])) if (!paired.has(environment)) {
        for (const map of [hosts, rounds, sources, lanes, inflight, machines, savedNames]) map.delete(environment)
        seeding.set(environment, Promise.resolve())
      }
    },
    refused: (environment: string) => !!hosts.get(environment)?.refused,
    /** 刚从别处得知它有回应：下一轮不等退避。 */
    answered(environment: string) { host(environment).tried = 0 },
    /** 同一台主机只跑一轮。手动刷新时已有一轮在跑，结束后补一次，多次点击合成一次。 */
    read(orca: OrcaWorkerApi, environment: string, fresh: boolean, gap: number, wanted?: () => boolean): Promise<void> {
      host(environment).wanted = wanted
      const start = (fresh: boolean) => {
        const run: Promise<void> = round(orca, environment, fresh, gap).finally(() => { if (inflight.get(environment)?.run === run) inflight.delete(environment) })
        inflight.set(environment, { run })
        return run
      }
      const running = inflight.get(environment)
      if (!running) return start(fresh)
      return fresh ? running.again ??= running.run.then(() => start(true)) : running.again ?? running.run
    },
    /** 面板要的都从记录推出来。pending：还在读，又什么都没有可显示。 */
    present(environment: string): { data?: SourceResult; warnings: string[]; behind?: Behind; at?: number; pending: boolean } {
      const h = host(environment), { state, at, data } = h, slow = state === 'slow'
      const live = h.current && state !== 'unread' && isRecent(at)
      const shown = live || !data ? data : at !== undefined ? { ...data, rows: recallRows(data.rows, () => at), sessions: recallSessions(data.sessions, () => at) }
        // 只读到一部分，状态拿不准，不算在干。
        : slow ? { ...data, rows: data.rows.map(lastSeen), sessions: data.sessions?.map(lastSeenSession) } : undefined
      const behind = live && !slow || state === 'unread' && at === undefined ? undefined : { host: environment, name: nameOf(environment), at, offline: state === 'offline', ...slow && { slow } }
      return { data: shown, warnings: h.warnings, behind, at, pending: !shown && !behind && inflight.has(environment) }
    }
  }
}
