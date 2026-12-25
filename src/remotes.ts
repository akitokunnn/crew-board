import { isNoReply, isUnreachable, type cli } from './cli'
import type { OrcaWorkerApi } from 'orca/worker'
import { SNAPSHOT_KEY, cacheGet } from './cache'
import { ALL_SNAPSHOT_KEY } from './cache-key'
import type { LoadOptions, Source, SourceResult } from './data'
import { fillMissed, type Missed } from './missed'
import { longAway, readTime, recallRows, recallSessions, type Behind, type Snapshot } from './protocol'
import { t } from './i18n'

export const message = (e: unknown) => e instanceof Error ? e.message : String(e)
export const unreachableBots = (names: string[] = []) => names.length ? [`${names.length}${t(' 个 bot 主机不可达，其数据未计入')}${t('：')}${names.join(t('、'))}`] : []

// 确认连不上后隔多久再探测，从上次探测开始算。封顶 30 秒：worker 每 30 秒来一轮，恢复后约一分钟内就能补上。
const RETRY = [10000, 20000, 30000]
// 很久没读到的（如送修几天）放慢到一分钟一次。
const LONG_RETRY = 60000
// 有命令没等到回应的机器，连续一轮、两轮及以上之后隔多久再读；有一轮全部有回应就回到原来的节奏。
const SLOW_GAP = [60000, 120000]
// 一条都没回应、已经等空这么多条，这一轮剩下的不再发。
const GIVE_UP = 4
const step = (gaps: number[], n: number) => n ? gaps[Math.min(n, gaps.length) - 1] : 0

/**
 * 一台配对主机的全部状态，只有 round 结束时才改。data 是最近读到的原样数据，at 是读到它的时刻；
 * 面板要的行、会话和提示都由 present 从这里推出来，不另存一份。
 * unread：这次启动后还没读到，或最近一轮没读成；slow：最近一轮只读到一部分，缺的记在 missed。
 */
type Host = {
  state: 'unread' | 'ok' | 'slow' | 'offline'; data?: SourceResult; at?: number; missed: Missed; warnings: string[]
  /** 上次关掉时就连不上：先探测，有回应再读全套。 */
  suspect?: boolean
  tried: number; misses: number; slowRounds: number; error?: unknown
}
/** 一轮读取里命令的下场。迟到的回调只写自己那一轮，不碰 Host。 */
type Round = { ok: number; failed: number; lost: number; error?: unknown; down?: unknown; probe?: Promise<unknown> }

export function createRemotes(make: (environment: string, read: typeof cli) => Source, readCli: typeof cli, gapMs: number, pairedName: (environment: string) => string | undefined) {
  const hosts = new Map<string, Host>(), rounds = new Map<string, Round>()
  const host = (environment: string) => { let h = hosts.get(environment); if (!h) hosts.set(environment, h = { state: 'unread', missed: new Map(), warnings: [], tried: 0, misses: 0, slowRounds: 0 }); return h }

  // 显示用 Orca 报的设备名（orca host name）：配对时存的环境名常是 IP。查到就记住；查不到用上次快照里的，再退回原名。
  const machines = new Map<string, string>(), savedNames = new Map<string, string>(), asking = new Map<string, Promise<void>>()
  const ask = (environment: string, local = false) => {
    let run = asking.get(environment)
    if (!run) asking.set(environment, run = readCli<{ machineName?: string }>('host', 'name', ...(local ? [] : ['--environment', environment]))
      .then(r => { if (r?.machineName) machines.set(environment, r.machineName) })
      .finally(() => asking.delete(environment)))
    return run
  }
  const learn = (environment: string, local = false) => {
    const h = hosts.get(environment)
    return machines.has(environment) || h?.state === 'offline' || h?.suspect ? Promise.resolve() : ask(environment, local).catch(() => {})
  }
  const nameOf = (environment: string) => machines.get(environment) ?? savedNames.get(environment) ?? pairedName(environment) ?? environment

  // 有回应时给 undefined，否则给原因。旧版 Orca 没有 host name，也算有回应；探测自己出错不算。
  const probe = (environment: string) => ask(environment).then(() => undefined, (e: unknown) => (e as { code?: unknown })?.code === 'method_not_found' ? undefined : e ?? new Error())

  const lanes = new Map<string, Promise<unknown>>()
  const inTurn = <T>(environment: string, run: () => Promise<T>) => {
    const next = (lanes.get(environment) ?? Promise.resolve()).then(run, run)
    lanes.set(environment, next.catch(() => {}))
    return next
  }
  // 单条命令连不上可能只是机器忙，再探测一次也连不上才算整台掉线；一轮只探测一次，之后剩下的命令立即失败，不再各等一遍。
  const reader = (environment: string): typeof cli => <T>(...args: string[]) => {
    const round = rounds.get(environment)
    const run = async () => {
      if (round?.down) throw round.down
      if (round && !round.ok && round.lost >= GIVE_UP) throw round.error
      try {
        const result = await readCli<T>(...args, '--environment', environment)
        if (round) round.ok++
        return result
      } catch (e) {
        if (round && isUnreachable(e) && !round.down) {
          const failure = await (round.probe ??= probe(environment))
          if (isUnreachable(failure)) round.down = failure
        }
        if (round && !round.down) { if (isNoReply(e)) { round.lost++; round.error = e } else round.failed++ }
        throw e
      }
    }
    // 忙的机器一条一条问；点击跳转不排队。
    return hosts.get(environment)?.slowRounds && args[0] !== 'terminal' ? inTurn(environment, run) : run()
  }
  const sources = new Map<string, Source>()
  const sourceOf = (environment: string) => { let source = sources.get(environment); if (!source) sources.set(environment, source = make(environment, reader(environment))); return source }

  // 重启后先接着用存盘的数据：全部主机和单独跟随各有一份快照，用这台主机读得较晚的那份。
  let all: Promise<Snapshot | undefined> | undefined
  const seeding = new Map<string, Promise<void>>()
  const seed = (orca: OrcaWorkerApi, environment: string) => {
    let run = seeding.get(environment)
    if (!run) seeding.set(environment, run = (async () => {
      const saved = [await (all ??= cacheGet<Snapshot>(orca.storage, ALL_SNAPSHOT_KEY)), await cacheGet<Snapshot>(orca.storage, `${SNAPSHOT_KEY}:${environment}`)]
      const h = host(environment), mine = (x: { host?: string }) => x.host === environment
      const name = saved[0]?.host?.names?.[environment]
      if (name) savedNames.set(environment, name)
      h.suspect = saved.some(s => s?.behind?.some(b => mine(b) && b.offline))
      for (const s of saved) {
        const at = s && readTime(s, environment)
        if (at === undefined || at <= (h.at ?? -1)) continue
        h.at = at
        h.data = { rows: s!.rows.filter(mine), sessions: s!.sessions?.filter(mine), limits: name ? s!.limits?.filter(l => l.startsWith(`${name} · `)) : undefined, warnings: [], observedAt: at }
      }
    })())
    return run
  }
  const known = async (orca: OrcaWorkerApi) => Object.keys((await (all ??= cacheGet<Snapshot>(orca.storage, ALL_SNAPSHOT_KEY)))?.host?.names ?? {})

  const warned = new Map<string, string>()
  const round = async (orca: OrcaWorkerApi, environment: string, gap: number, first?: (data: SourceResult) => Promise<void>, options?: LoadOptions) => {
    const h = host(environment), was = h.state, slow = h.slowRounds, started = Date.now()
    if (!options?.fresh && started - h.tried < Math.max(step(SLOW_GAP, slow), was === 'offline' ? longAway(h.at) ? LONG_RETRY : step(RETRY, h.misses) : gap)) return
    const log = (text: string) => orca.log(`[crew] environment ${environment} (${nameOf(environment)}) ${text}`)
    const offline = (error: unknown, tried: number) => {
      Object.assign(h, { state: 'offline', suspect: false, warnings: [], tried, misses: h.misses + 1, error })
      // 真连不上时用便宜探测的短间隔；只是不回话的，按很慢的间隔。
      if (isUnreachable(error)) h.slowRounds = 0
      warned.delete(environment)
      if (was !== 'offline') log(`unreachable: ${message(error)}`)
    }
    if (was === 'offline' || h.suspect) {
      const failure = await probe(environment)
      if (failure) return offline(failure, started)
    }
    const r: Round = { ok: 0, failed: 0, lost: 0 }
    rounds.set(environment, r)
    const tag = <T>(row: T) => ({ ...row, host: environment }), tagged = (data: SourceResult): SourceResult => ({ ...data, rows: data.rows.map(tag), sessions: data.sessions?.map(tag) })
    let result: SourceResult | undefined, error: unknown
    try {
      const loading = sourceOf(environment).load(orca, first && (async data => { if (!r.down) await first(tagged(data)) }), options?.fresh ? { fresh: true } : undefined)
      result = (await Promise.all([loading, learn(environment)]))[0]
    } catch (e) { error = e }
    // 一条回应都没有，和连不上一样处理。
    if (r.down || !r.ok && r.lost) return offline(r.down ?? r.error, r.down ? started : Date.now())
    const prefix = (text: string) => `${nameOf(environment)} · ${text}`
    const warnings = result ? [...result.warnings, ...unreachableBots(result.unreachable)] : isNoReply(error) ? [] : [`${t('读取失败')}${t('：')}${message(error)}`]
    Object.assign(h, { warnings: warnings.map(prefix), tried: Date.now(), slowRounds: r.lost ? slow + 1 : 0 })
    const said = warnings.join(' | ')
    if (said !== (warned.get(environment) ?? '')) { warned.set(environment, said); if (said) log(`warnings: ${said}`) }
    if (!!r.lost !== !!slow) log(r.lost ? `slow: ${r.lost} commands got no reply` : 'answers normally again')
    // 什么都没读到：数据和时刻不动。已经算连不上的，读到东西才算恢复。
    if (!result || !r.ok && r.failed) { if (was !== 'offline') h.state = 'unread'; return }
    const missed: Missed = new Map(result.missed?.map(part => [part, h.missed.has(part) ? h.missed.get(part) : h.at]))
    const data = tagged({ ...result, limits: result.limits?.map(prefix) })
    Object.assign(h, { state: missed.size ? 'slow' : 'ok', data: fillMissed(data, h.data, missed), at: result.observedAt, missed, suspect: false, misses: 0, error: undefined })
    if (was === 'offline') log('reachable again')
  }

  const inflight = new Map<string, Promise<void>>(), retrying = new Map<string, Promise<void>>()
  return {
    sourceOf, learn, nameOf, seed, known,
    offline: (environment: string) => hosts.get(environment)?.state === 'offline',
    /** 刚从别处得知它有回应：下一轮不等退避。 */
    answered(environment: string) { host(environment).tried = 0 },
    /** 同一台主机只跑一轮。手动刷新时已有一轮在跑，它又没读成，就在结束后补一次。gapMs 只在全部主机模式用。 */
    read(orca: OrcaWorkerApi, environment: string, spaced: boolean, first?: (data: SourceResult) => Promise<void>, options?: LoadOptions): Promise<void> {
      const start = () => {
        const run: Promise<void> = round(orca, environment, spaced ? gapMs : 0, first, options).finally(() => { if (inflight.get(environment) === run) inflight.delete(environment) })
        inflight.set(environment, run)
        return run
      }
      const running = inflight.get(environment)
      if (!running) return start()
      if (!options?.fresh) return running
      let again = retrying.get(environment)
      if (!again) retrying.set(environment, again = running.then(() => { retrying.delete(environment); if (host(environment).state !== 'ok') return start() }))
      return again
    },
    present(environment: string): { data?: SourceResult; warnings: string[]; behind?: Behind; seen?: number; live: boolean } {
      const h = host(environment), live = h.state === 'ok' || h.state === 'slow', at = () => h.at
      const parts = [...h.missed.values()], oldest = parts.includes(undefined) ? undefined : Math.min(...parts as number[])
      const slow = h.state === 'slow' || h.state === 'unread' && h.slowRounds > 0, name = nameOf(environment)
      return {
        live, warnings: h.warnings,
        data: h.data && (live ? h.data : { ...h.data, rows: recallRows(h.data.rows, at), sessions: recallSessions(h.data.sessions, at) }),
        // 存盘用：缺一部分时按最旧的那块算，宁可早撤下。
        seen: h.state === 'slow' ? oldest ?? h.at : h.at,
        behind: h.state === 'ok' || h.state === 'unread' && h.at === undefined && !slow ? undefined
          : { host: environment, name, at: h.state === 'slow' ? oldest : h.at, offline: h.state === 'offline', ...slow && { slow } }
      }
    }
  }
}
