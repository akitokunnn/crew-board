import type { SourceResult } from './data'
import { lastSeen, lastSeenSession, longAway, running, withdraw, type BoardRow } from './protocol'

/** 一轮里没等到回应的部分：bots、agents（agent list）、children（worktree ps）、workers（worker-list）、work:<bot>、item:<bot>。 */
export type Missed = Map<string, number | undefined>
const partOf = (r: BoardRow) => r.id.startsWith('dispatch:') || r.id.startsWith('subagent:') ? 'children' : `work:${r.bot}`

// 没读到的部分沿用上次的，其余用这一轮的。沿用的行里没结束的只当「上次看到」，太久以前的撤下。
export function fillMissed(now: SourceResult, last: SourceResult | undefined, missed: Missed): SourceResult {
  if (!last || !missed.size) return now
  const lost = (part: string) => missed.has(part) && !longAway(missed.get(part))
  const before = new Map(last.rows.map(r => [r.id, r])), fresh = new Set(now.rows.map(r => r.id))
  // 上次的行里已经单独读到的子代理不再列一遍。
  const childIds = new Set(now.rows.filter(r => r.id.startsWith('subagent:')).map(r => r.id.split(':').at(-1)))
  const kept = last.rows.filter(r => !fresh.has(r.id) && missed.has(partOf(r)))
    .map(lastSeen).map(r => r.subagents ? { ...r, subagents: r.subagents.filter(s => !childIds.has(s.id)) } : r)
  const rows = now.rows.map(row => {
    const old = before.get(row.id)
    if (!old) return row
    let next = row
    if (lost(`item:${row.bot}`)) {
      if (!running(row) && !running(old)) return old
      next = { ...next, owner: old.owner ?? next.owner, chat: old.chat, chatId: old.chatId }
    }
    if (lost('children') && old.subagents) next = { ...next, subagents: lastSeen(old).subagents }
    // 派活还没结算，但是不是在等人、已停下，要靠没读到的那部分才知道。
    const was = old.status === 'last-seen' ? old.seen : old.status
    if (lost('agents') && next.status === 'working' && was && was !== 'working' && was !== 'done'
      || lost('workers') && next.status === 'idle' && was === 'waiting-coordinator') next = { ...next, status: 'last-seen', seen: was }
    return next
  })
  // 派活没读到时，它的 worker 会话会被当成主会话。
  const workers = new Set(kept.flatMap(r => [r.sessionId, r.paneKey]).filter(Boolean)), known = new Set(last.sessions?.map(s => s.id))
  const sessions = lost('agents') ? last.sessions?.map(lastSeenSession)
    : now.sessions?.filter(s => !workers.has(s.id) && !(s.paneKey && workers.has(s.paneKey)) && (!lost('workers') || known.has(s.id)))
  const old = new Set(kept)
  return { ...now, rows: withdraw([...rows, ...kept], r => old.has(r) && longAway(missed.get(partOf(r)))), sessions }
}
