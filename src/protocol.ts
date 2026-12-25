/** last-seen：这台配对主机现在读不到，只知道上次看到时还没结束；不算在干，也不判卡住。 */
export type Status = 'idle' | 'stuck' | 'waiting-person' | 'waiting-coordinator' | 'working' | 'last-seen' | 'done'
export type Report = { subject: string; body?: string; url?: string }
/** 会话里用 Agent 工具开的子代理；activityAt 缺失表示没有可判卡的活动信息。 */
export type War = { id: string; name: string }
export type Subagent = { id: string; title: string; type: string; model: string; status: Exclude<Status,'waiting-coordinator'>; outcome?: 'aborted'; startedAt: number; completedAt?: number; activityAt?: number; tokens?: number; depth: number }
export type BoardRow = {
  id: string; title: string; agent: string; model: string; effort: string; speed: string; tokens?:number;
  chatId: string; chat: string; workspace: string; branch: string;
  workspaceId?: string; terminalId?: string; sessionId?: string; paneKey?: string; terminalHandle?: string;
  status: Status; note: string; startedAt:number; at: number; progressAt: number; activityAt?: number;
  completedAt?: number; durationKnown?:boolean; report?: Report; reportPath?: string; outcome?:'success'|'failed'|'aborted'; takenOverBy?:string; progress?:string;
  /** 状态是 last-seen 时，上次看到的状态。 */
  seen?: Status;
  /** 在干：最近一次动静；等待：进入等待的时刻。 */
  since?: number;
  subagents?: Subagent[];
  /** 这一行对应的本机会话（"claude:<会话 ID>" 或 "codex:<thread ID>"），用于挂上它开的子代理。 */
  transcript?: string;
  /** 同一个 war 里因太久没读到而撤下的未结束成员；没见到它们结束前，这个 war 不算完成。 */
  unsettled?: string[];
  /** 所属 war（任务书带 Crew-War 的 war 标记）；lead 表示这是宣布该 war 的领头会话，不判状态、不计数。 */
  war?: War;
  lead?: boolean;
  /** 不是派活、只承载子代理的会话行：状态由子代理决定，本身不计数。 */
  group?: boolean;
  /** 来自哪个配对的远程 Orca（环境 ID）；本机的行没有。 */
  host?: string;
  /** 派出这条活的主会话（Orca 会话 ID，来自事项所在的聊天）。 */
  owner?: string;
  /** 派出这条活的 bot 名；bot 之外的会话派的没有。 */
  bot?: string;
}
/** 主会话（仅派活还在时保留空闲的主会话）：bot 的聊天（Home、主题聊天）和主人直接开的 agent 会话，不含派出去的 worker。 */
export type MainSession = { status?: 'working'|'idle'|'waiting-person'|'last-seen'; id: string; title: string; paneKey?: string; host?: string; /** 这个聊天属于哪个 bot；自己直接开的会话没有。 */ bot?: string; /** 有事项停在「等你定」，问题还没答；和 status 无关，它可能正在干别的。 */ asks?: boolean }
/** follow：只看当前工作区所在主机；all：本机加所有配对主机。 */
export type HostMode = 'follow' | 'all'
/** names：全部模式下配对主机的环境 ID → 名字；local：全部模式下本机的名字。进行中按机器分组时用。 */
export type HostView = { mode: HostMode; name?: string; names?: Record<string, string>; local?: string }
/** 显示的不是现在的数据的配对主机。at：最后一次读到的时刻，没读到过就没有；offline：已确认连不上；slow：最近一轮有命令没等到回应；都不是就是正在读。 */
export type Behind = { host: string; name: string; at?: number; offline: boolean; slow?: boolean }
/** 连不上这么久以后，「上次在干」已说明不了什么（看板里最长的无动静判定也是 3 小时）：撤下旧的进行中行，提示不再当警告。没读到过的一开始就算。 */
export const longAway = (at: number | undefined, now = Date.now()) => at === undefined || now - at >= 3 * 60 * 60 * 1000
/** 这么近的数据仍按现在的状态显示和计数：平时本来也隔几十秒到几分钟才读一次。 */
export const isRecent = (at: number | undefined, now = Date.now()) => at !== undefined && now - at < 5 * 60 * 1000
/** seen：每台配对主机最后一次完整读到数据的时刻，没读到过的没有；早期版本的快照没有这一项。 */
/** limits：只影响已完成列表是否完整的数量上限，和影响进行中判断的 warnings 分开放。 */
export type Snapshot = { scope?:string; rows: BoardRow[]; sessions?: MainSession[]; updatedAt: number | null; error?: string; warnings?: string[]; limits?: string[]; behind?: Behind[]; seen?: Record<string, number>; enriching?:boolean; fromCache?:boolean; host?: HostView }
export const EMPTY: Snapshot = { rows: [], updatedAt: null }
export const DAY = 24 * 60 * 60 * 1000
export const STUCK_AFTER = 15 * 60 * 1000
export const isWaiting = (s?: string) => s === 'blocked' || s === 'waiting'
export const isSettled = (s?: string) => ['completed','failed','cancelled','canceled','stopped','abandoned','done'].includes(s ?? '')
// Orca 的 done 表示一轮结束；派活本身是否结算另看 work.state。
export const activeStatus = (state?:string,idle=false,asking=false): Status =>
  isWaiting(state) ? 'waiting-person' : asking ? 'waiting-coordinator' : idle || state==='done' || state==='idle' ? 'idle' : 'working'
export const mainWorking = (s:MainSession) => !s.status || s.status==='working'
export const workingTotal = (main:number,working:number) => main&&working?`${main} + ${working}`:`${main+working}`
const classifySubagent = (s: Subagent, now: number): Subagent => s.status === 'working' && s.activityAt !== undefined && now - s.activityAt >= STUCK_AFTER ? { ...s, status: 'stuck' } : s
export function groupStatus(subagents: Subagent[]): Status {
  for(const status of ['stuck','waiting-person','working','idle'] as const)if(subagents.some(s=>s.status===status))return status
  return 'done'
}
export function classify(row: BoardRow, now: number): BoardRow {
  const subagents = row.subagents?.map(s => classifySubagent(s, now))
  if (subagents) row = { ...row, subagents }
  if (row.status === 'last-seen') return row
  // 领头会话是主人自己的聊天，没有派活状态：只在它的子代理卡住时提示。
  if (row.group && row.lead) return { ...row, status: subagents?.some(s => s.status === 'stuck') ? 'stuck' : 'working' }
  if (row.group && subagents) return { ...row, status: groupStatus(subagents) }
  if (row.status !== 'working') return row
  const at = Math.max(row.progressAt, row.activityAt ?? 0)
  return { ...row, at, status: row.activityAt !== undefined && now - at >= STUCK_AFTER ? 'stuck' : 'working' }
}
// 行已结束但还有子代理在跑（如派活收尾后后台子代理仍在干），仍算进行中。
export const running = (row: BoardRow) => row.status !== 'done' || !!row.subagents?.some(s => s.status !== 'done')
// 没结束的一律只当「上次看到」。空闲的主会话保持空闲：它本来就只在还有派活时才列出。
export function lastSeen(row: BoardRow): BoardRow {
  const subagents = row.subagents?.map(s => s.status === 'done' ? s : { ...s, status: 'last-seen' as const })
  return { ...row, ...subagents && { subagents }, ...row.status !== 'done' && row.status !== 'last-seen' && { status: 'last-seen' as const, seen: row.status } }
}
export const lastSeenSession = ({ asks: _, ...s }: MainSession): MainSession => s.status === 'idle' ? s : { ...s, status: 'last-seen' }
// 撤下太久没读到的未结束行；已结束的行留着，同一个 war 的记下还有谁没见到结束。
export function withdraw(rows: BoardRow[], old: (row: BoardRow) => boolean): BoardRow[] {
  const gone = new Set(rows.filter(r => r.status === 'last-seen' && old(r))), wars = new Map<string, string[]>()
  for (const r of gone) if (r.war) wars.set(r.war.id, [...wars.get(r.war.id) ?? [], r.id])
  return rows.filter(r => !gone.has(r)).map(r => {
    const ids = r.war && wars.get(r.war.id)
    return { ...r, ...r.subagents && old(r) && { subagents: r.subagents.filter(s => s.status === 'done') }, ...ids && { unsettled: [...new Set([...r.unsettled ?? [], ...ids])] } }
  })
}
// 现在没读到的配对主机：没结束的只当「上次看到」，太久以前的撤下。
export const recallRows = (rows: BoardRow[], at: (host?: string) => number | undefined, now = Date.now()) => withdraw(rows.map(lastSeen), r => longAway(at(r.host), now))
export const recallSessions = (sessions: MainSession[] | undefined, at: (host?: string) => number | undefined, now = Date.now()) => sessions?.filter(s => !longAway(at(s.host), now)).map(lastSeenSession)
// 快照里某台配对主机的数据是什么时候读到的。旧格式没单独记：有它的行才认快照时间，没有就当没读到过。
export function readTime(s: Snapshot, host: string): number | undefined {
  if (s.seen) return s.seen[host]
  const old = s.behind?.find(b => b.host === host)
  return old ? old.at : [...s.rows, ...s.sessions ?? []].some(x => x.host === host) ? s.updatedAt ?? undefined : undefined
}
/** 快照里配对主机的名字。跟随时存的只有它自己。 */
export const namesIn = (s: Snapshot): Record<string, string> => s.host?.names ?? (s.scope && s.scope !== 'all' ? { [s.scope]: s.host?.name ?? s.scope } : {})
// 存盘的快照拿出来用之前都要过这里：配对主机的状态还没核实，不能当成现在的；警告说的是当时，马上会重读，不恢复。
export function recall(s: Snapshot, now = Date.now()): Snapshot {
  const at = (host?: string) => readTime(s, host!)
  const split = <T extends { host?: string }>(list: T[] | undefined, own: boolean) => list?.filter(x => !x.host === own)
  return { ...s, warnings: undefined,
    rows: [...split(s.rows, true)!, ...recallRows(split(s.rows, false)!, at, now)],
    sessions: s.sessions && [...split(s.sessions, true)!, ...recallSessions(split(s.sessions, false), at, now)!],
    behind: Object.entries(namesIn(s)).flatMap(([host, name]) => at(host) === undefined ? [] : [{ host, name, at: at(host), offline: false }]) }
}
// 卡住、等你回复置顶，其余进行中按开始时间：刷新、进度、tokens、本轮结束等协调都不改顺序，只有新增和完成才变。已完成按完成时间倒序。
export function visibleRows(rows: BoardRow[], now: number, classifyActivity=true) {
  const rank = (r: BoardRow) => r.status === 'stuck' ? 0 : r.status === 'waiting-person' ? 1 : running(r) ? 2 : 3
  return rows.map(row => classifyActivity?classify(row, now):row).filter(row => running(row) || (row.completedAt !== undefined && now - row.completedAt < DAY))
    .sort((a,b) => rank(a) - rank(b) || (rank(a) === 3 ? b.at - a.at : a.startedAt - b.startedAt) || a.id.localeCompare(b.id))
}
// 推送与缓存只带报告标题，正文点开时再向 worker 取，避免快照逼近 256KiB 推送上限。
export const publicRows = (rows: BoardRow[]) => rows.map(r => r.report?.body ? { ...r, report: { subject: r.report.subject, url: r.report.url } } : r)
export function counts(rows: BoardRow[]) {
  const all: { status: string }[] = rows.flatMap(r => [...(r.group ? [] : [r]), ...(r.subagents ?? [])])
  return { working: all.filter(r => r.status === 'working').length, stuck: all.filter(r => r.status === 'stuck').length }
}
declare module 'orca' {
  interface PluginRequests {
    'board.get': { output: Snapshot }
    'board.open': { input: { id: string; host?:string }; output: { ok: boolean; target?: 'terminal'|'worker'|'workspace'; error?: string } }
    'board.report': { input: { id: string; host?:string }; output: { opened?: boolean; subject?: string; body?: string; path?: string; error?: string } }
    'board.host': { input: { mode: HostMode }; output: { ok: boolean } }
    'board.refresh': { output: { ok: boolean } }
  }
  interface PluginPanelEvents { 'board.changed': Snapshot }
}
