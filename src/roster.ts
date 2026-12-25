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
