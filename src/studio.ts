import type { OrcaWorkerApi } from 'orca/worker'
import { createHostsSource } from './hosts'
import { createSource, type Source } from './data'
import type { cli } from './cli'
import { fixture } from './fixtures'
import type { BoardRow } from './protocol'

// 测试用的一台配对主机。
export const refused = () => Object.assign(new Error('Could not connect to the remote Orca runtime.'), { code: 'remote_runtime_unavailable' })
// 超时被杀的命令没有错误码。
export const timeout = () => Object.assign(new Error('Command failed'), { killed: true, code: null })
export const localRow: BoardRow = { ...fixture.rows[2], id: 'local' }
type Fail = (cmd: string) => Error | undefined

// 一台真走 createSource 的配对主机：一个 bot、一条在干的派活、一个在跑的主会话。fail 决定每条命令怎么失败。
export function studio(state: { fail: Fail; botsUnreachable?: string[]; child?: boolean; wait?: (cmd: string) => Promise<unknown> | undefined; listFails?: boolean; unpaired?: boolean; truncated?: boolean; items?: object[]; work?: string; agents?: object[]; terminal?: string }, storage = new Map<string, unknown>(), graceMs = 2000) {
  const calls: string[] = [], logs: string[] = [], localCovered: (string[] | undefined)[] = []
  let active = 0
  const peak = { now: 0 }
  const readCli = (async (...args: string[]) => {
    if (args.at(-2) !== '--environment') return answer(args)
    peak.now = Math.max(peak.now, ++active)
    try { await new Promise(r => setTimeout(r, 1)); return await answer(args) } finally { active-- }
  }) as typeof cli
  const answer = async (args: string[]) => {
    if (args[0] === 'environment' && state.listFails) throw new Error('busy')
    if (args[0] === 'environment') return { environments: state.unpaired ? [] : [{ id: 'env', name: '192.0.2.7' }] }
    if (args.at(-2) !== '--environment') return { machineName: 'Laptop' }
    const cmd = args.slice(0, -2).join(' ')
    calls.push(cmd)
    await state.wait?.(cmd)
    const error = state.fail(cmd)
    if (error) throw error
    if (cmd === 'host name') return { machineName: 'Studio' }
    if (cmd === 'bot list') return { bots: [{ id: 'b', name: 'Bot' }], unreachable: [] }
    if (cmd === 'agent list') return { agents: state.agents ?? [{ orcaSessionId: 'home', state: 'working', title: 'Bot' }], truncated: false }
    if (cmd.startsWith('bot work')) return { items: [{ id: 'w', dispatchId: 'd', title: '远程任务', agent: 'codex', state: state.work ?? 'working', startedAt: Date.now() - 60000 }] }
    if (cmd.startsWith('bot item')) return { items: state.items ?? (state.truncated ? [{ number: 1, title: '事项', links: [], updatedAt: Date.now() }] : []), nextCursor: state.truncated ? 'more' : undefined }
    if (cmd.startsWith('bot chats')) return { chats: [{ id: 'home', title: 'Home' }] }
    if (cmd.startsWith('worktree ps')) return !state.child ? { worktrees: [] } : { worktrees: [{ agents: [{ orcaSessionId: 'home', state: 'working', updatedAt: Date.now(), children: [{ id: 'c', kind: 'agent', state: 'working', membership: 'live', description: '子任务', firstObservedAt: 1000 }] }] }] }
    if (cmd.startsWith('orchestration worker-show') && state.terminal) return { terminalResource: { terminalHandle: state.terminal } }
    return {}
  }
  const local: Source = {
    load: async (_o, _c, options) => { localCovered.push(options?.covered); return { rows: [localRow], warnings: [], unreachable: state.botsUnreachable, observedAt: Date.now() } },
    open: async () => 'terminal', openPanel: async () => {}
  }
  const orca = { storage: { get: async (k: string) => storage.get(k) ?? null, set: async (k: string, v: unknown) => { storage.set(k, v) } }, host: { call: async () => ({ workspaces: [] }) }, log: (m: string) => logs.push(m) } as unknown as OrcaWorkerApi
  const source = createHostsSource((environment, read) => environment === 'local' ? local : createSource(read, () => Date.now(), null, `board.core.v1:${environment}`), readCli, 'Laptop', graceMs, 0)
  source.setMode('all')
  // 取走到现在为止跑过的命令。
  const taken = () => calls.splice(0)
  return { source, orca, taken, logs, storage, localCovered, peak }
}
export async function later(ms: number, run: () => Promise<void>) {
  const now = Date.now
  Date.now = () => now() + ms
  try { await run() } finally { Date.now = now }
}
export const CHILD = 'subagent:home:c'
export const statuses = (rows: BoardRow[]) => rows.map(r => [r.id, r.status, r.seen])
