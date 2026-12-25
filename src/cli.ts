import { t } from './i18n'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
const run = promisify(execFile)
const windows = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
const executable = process.env.ORCA_CLI_COMMAND || (process.platform === 'win32' && existsSync(windows) ? windows : 'orca')
// 所有数据采集只用固定 CLI 子命令和参数数组，不通过 shell 拼接命令。
// 命令失败时 stdout 里仍有错误 JSON。配对机器连不上（对方拒绝约 1 秒，没回应约 13 秒）报 remote_runtime_unavailable；
// 连上了但迟迟不回话，会先被 20 秒超时杀掉，没有错误码：那是机器忙，不是连不上。
export const isUnreachable = (e: unknown) => (e as { code?: unknown } | undefined)?.code === 'remote_runtime_unavailable'
// 没等到回应：被超时杀掉，或对方说忙、一时接不上。和对方明确报错分开。
export const isNoReply = (e: unknown) => {
  const { code, killed } = (e ?? {}) as { code?: unknown; killed?: boolean }
  return !!killed && !code || ['runtime_timeout', 'remote_runtime_unavailable', 'remote_runtime_busy', 'runtime_rpc_queue_overloaded'].includes(code as string)
}
// timeout：单条命令最多等多久。environment 为空时不带 --environment（environment list 只认本机自己的 Orca，拒绝 local）。
export function cliOn(environment?: string, timeout = 20000) {
  return async function <T>(...args: string[]): Promise<T> {
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (/^ORCA_(TERMINAL|SESSION|BOT|RUN|DISPATCH|TASK|AGENT_SESSION|STRUCTURED_SESSION)/.test(key)) delete env[key]
    const { stdout } = await run(executable, [...args, ...(environment ? ['--environment', environment] : []), '--json'], { env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' })
      .catch(e => { if (e.killed || !e.stdout?.trimStart().startsWith('{')) throw e; return e as { stdout: string } })
    const parsed = JSON.parse(stdout)
    if (!parsed.ok) throw Object.assign(new Error(parsed.error?.message ?? t('Orca CLI 读取失败')), { code: parsed.error?.code })
    return parsed.result as T
  }
}
export const cli = cliOn('local')
