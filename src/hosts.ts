import { hostname } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { cli, cliOn } from './cli'
import { CORE_KEY } from './cache'
import { createSource, type Source, type SourceResult } from './data'
import type { HostMode, HostView } from './protocol'
import { t } from './i18n'

const LOCAL = 'local'
// 插件 worker 总在打开 Orca 窗口的这台电脑上跑；配对的远程 Orca 的工作区在 workspace.list 里记为 runtime:<环境 ID>。
// 本机、SSH 主机和没记主机的文件夹，派活数据都在本机 Orca 里。
export const hostOfWorkspace = (hostId?: string | null) => hostId?.startsWith('runtime:') ? decodeURIComponent(hostId.slice('runtime:'.length)) : LOCAL

/** viewKey：正在看的是哪台主机（本机跟随为空串，全部模式为 all，否则是环境 ID），用来分开存快照、丢弃换主机前的结果。 */
export type HostsSource = Source & { view(): HostView; viewKey(): string; setMode(mode: HostMode): boolean; follow(orca: OrcaWorkerApi, workspaceId?: string): Promise<boolean> }

// 远程主机只读它的 Orca CLI（--environment），本机会话文件（dispatch 外派、子代理）只属于本机。
const remoteSource = (environment: string) => createSource(cliOn(environment), Date.now, { load: async (_now, _workspaces, rows) => rows }, `${CORE_KEY}:${environment}`)

export function createHostsSource(make = (environment: string) => environment === LOCAL ? createSource() : remoteSource(environment), readCli: typeof cli = cliOn(), localName = hostname()): HostsSource {
  let focus=0
  const sources = new Map<string, Source>()
  const sourceOf = (environment: string) => { let source = sources.get(environment); if (!source) sources.set(environment, source = make(environment)); return source }
  let mode: HostMode = 'follow', current = LOCAL, names = new Map<string, string>()
  // 远程主机的警告只在内容变化时记日志，避免每 30 秒重复。
  const warned = new Map<string, string>()
  const environments = async () => {
    const { environments } = await readCli<{ environments: { id: string; name: string }[] }>('environment', 'list')
    names = new Map(environments.map(e => [e.id, e.name]))
    return environments.map(e => e.id)
  }
  const nameOf = (environment: string) => environment === LOCAL ? localName : names.get(environment) ?? environment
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
  return {
    view: () => ({ mode, name: mode === 'all' ? undefined : nameOf(current) }),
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
      const warnings:string[]=[]
      const list = mode === 'all' ? [LOCAL, ...await environments().catch(() => {warnings.push(t('配对主机列表暂不可读'));return [...names.keys()]})] : [current]
      const results = await Promise.all(list.map(async environment => {
        try {
          const tag = (row: SourceResult['rows'][number]) => ({ ...row, host: environment })
          const first = list.length === 1 && onCore ? async (data: SourceResult) => onCore(environment === LOCAL ? data : {...data, rows:data.rows.map(tag)}) : undefined
          const result = await queued(environment, () => sourceOf(environment).load(orca, first, environment === LOCAL ? options : undefined))
          if (environment === LOCAL) return result
          const said = result.warnings.join(' | ')
          if (said !== warned.get(environment)) { warned.set(environment, said); if (said) orca.log(`[crew] environment ${environment} (${nameOf(environment)}) warnings: ${said}`) }
          return { ...result, rows: result.rows.map(tag), warnings: result.warnings.map(w => `${nameOf(environment)} · ${w}`) }
        } catch (e) {
          if (environment !== LOCAL) orca.log(`[crew] environment ${environment} (${nameOf(environment)}) read failed: ${e instanceof Error ? e.message : String(e)}`)
          if (list.length === 1) throw e
          return { rows: [], warnings: [`${nameOf(environment)}${t(' 不可达：')}${e instanceof Error ? e.message : String(e)}`], observedAt: Date.now() }
        }
      }))
      return { rows: results.flatMap(r => r.rows), warnings: warnings.concat(results.flatMap(r => r.warnings)), observedAt: Math.min(...results.map(r => r.observedAt)) }
    },
    open: (orca, row) => sourceOf(row.host ?? LOCAL).open(orca, row),
    openReport: (orca, path) => sourceOf(LOCAL).openReport!(orca, path),
    openPanel: () => sourceOf(LOCAL).openPanel()
  }
}
