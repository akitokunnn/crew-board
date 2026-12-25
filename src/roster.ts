import type { Bot, Item, ItemLink, Work } from './data'
import { isSettled } from './protocol'

/** 一个 bot 读到的派活（linked 的是从事项里补的），和提到它们的事项。 */
export type BotWorks = { bot: Bot; candidates: Work[]; linked: Map<string, { item: Item; link: ItemLink }>; chatByTitle: Map<string, string | null> }
export type Task = Omit<BotWorks, 'candidates' | 'linked'> & { work: Work; item?: Item; link?: ItemLink }

/**
 * 一台机器上的派活，每条只留一份：bot 自己列的优先，事项里补的只填空缺，而且它的 worker 得还在用（事项可能一直写着在干）。
 * superseded：已经有续派接上、却还写着没结束的。列表没读到、沿用上次的时，它会和续派同时出现，不能算两条在干。
 * 只认明确的续派关系，不按标题或会话猜。
 */
export function mergeTasks(bots: BotWorks[], inUse: (id: string) => boolean, priorOf: (id: string) => string | null | undefined): { tasks: Task[]; superseded: Task[] } {
  const tasks = new Map<string, Task>()
  for (const fromItem of [false, true]) for (const { bot, chatByTitle, candidates, linked } of bots) for (const work of candidates) {
    const id = work.dispatchId
    if (!!work.linked !== fromItem || tasks.has(id) || fromItem && !isSettled(work.state) && !inUse(id)) continue
    tasks.set(id, { bot, chatByTitle, work, ...linked.get(id) })
  }
  const followed = new Set<string | null | undefined>([...tasks.keys()].map(priorOf))
  for (const { linked } of bots) for (const { link } of linked.values()) if (link.latest && link.latest !== link.ref && tasks.has(link.latest)) followed.add(link.ref)
  const superseded = [...tasks].filter(([id, t]) => followed.has(id) && !isSettled(t.work.state)).map(([id, t]) => { tasks.delete(id); return t })
  return { tasks: [...tasks.values()], superseded }
}

/** 一条没结束的派活在哪个会话里跑。keys：会话 ID 和面板键，都还不知道时为空；place：它的工作区。 */
export type Holder = { keys: string[]; place?: string; startedAt: number }
type Session = { orcaSessionId: string; paneKey?: string; worktreeId?: string }
/**
 * 不归任何派活的会话，按主会话列。
 * 还认不出会话的派活（终端里跑的，要读到详情才知道）最多各藏起一个可能是它的会话，免得数两遍：同一个工作区、派活之前没见过。
 * 藏哪个是猜的，所以只在 maybe 里挑；等你回复的不放进 maybe，宁可多列一条也不能漏。
 */
export function freeSessions<T extends Session>(sessions: T[], holders: Holder[], maybe: (s: T) => boolean, seenAt: (s: T) => number | undefined, samePlace: (a: string, b: string) => boolean): T[] {
  const taken = new Set(holders.flatMap(h => h.keys)), free = sessions.filter(s => !taken.has(s.orcaSessionId) && !(s.paneKey && taken.has(s.paneKey)))
  for (const h of holders) if (!h.keys.length) {
    const own = free.filter(s => maybe(s) && (seenAt(s) ?? Infinity) >= h.startedAt && (!h.place || !s.worktreeId || samePlace(h.place, s.worktreeId)))
      .sort((a, b) => (seenAt(b) ?? Infinity) - (seenAt(a) ?? Infinity))[0]
    if (own) free.splice(free.indexOf(own), 1)
  }
  return free
}
