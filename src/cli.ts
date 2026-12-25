import { t } from './i18n'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
const run = promisify(execFile)
// Orca 起插件进程时不传 ORCA_CLI_COMMAND，PATH 里也不一定有它的命令；但工作目录就是 Orca 主程序所在目录，从那里找自带的那份。
// Linux 上叫 orca-ide：/usr/bin/orca 是 GNOME 的读屏软件，不能退回裸 orca。
export function orcaCommand(platform: NodeJS.Platform = process.platform, appDir = process.cwd(), exists: (path: string) => boolean = existsSync) {
  const name = platform === 'linux' ? 'orca-ide' : 'orca'
  const bundled = join(appDir, ...(platform === 'darwin' ? ['..', 'Resources'] : ['resources']), 'bin', platform === 'win32' ? 'orca.exe' : name)
  return exists(bundled) ? bundled : name
}
const executable = process.env.ORCA_CLI_COMMAND || orcaCommand()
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
export function cliOn(environment?: string, timeout = 20000, command = executable) {
  return async function <T>(...args: string[]): Promise<T> {
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (/^ORCA_(TERMINAL|SESSION|BOT|RUN|DISPATCH|TASK|AGENT_SESSION|STRUCTURED_SESSION)/.test(key)) delete env[key]
    const { stdout } = await run(command, [...args, ...(environment ? ['--environment', environment] : []), '--json'], { env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' })
      .catch(e => { if (e.code === 'ENOENT') throw new Error(t('找不到 Orca 命令行。请到 Orca 设置 → 通用 → Orca CLI 注册后重试。')); if (e.killed || !e.stdout?.trimStart().startsWith('{')) throw e; return e as { stdout: string } })
    const parsed = JSON.parse(stdout)
    if (!parsed.ok) throw Object.assign(new Error(parsed.error?.message ?? t('Orca CLI 读取失败')), { code: parsed.error?.code })
    return parsed.result as T
  }
}
export const cli = cliOn('local')
