import { assert, test } from 'orca/testing'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('命令失败时带上 CLI 的错误码：只有 remote_runtime_unavailable 算连不上', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crew-cli-')), script = join(dir, 'fake.mjs')
  await writeFile(script, `const code=process.argv[2]
if(code==='crash'){console.error('boom');process.exit(1)}
console.log(JSON.stringify({ok:false,error:{code,message:'message of '+code}},null,2));process.exit(1)`)
  process.env.ORCA_CLI_COMMAND = process.execPath
  try {
    const { cliOn, isUnreachable } = await import('./cli')
    const fail = (code: string) => cliOn()(script, code).then(() => assert.fail('应当失败'), (e: Error) => e)
    const down = await fail('remote_runtime_unavailable')
    assert.equal(down.message, 'message of remote_runtime_unavailable'); assert.equal(isUnreachable(down), true)
    assert.equal(isUnreachable(await fail('runtime_timeout')), false)
    const crash = await fail('crash')
    assert.ok(crash.message.includes('boom')); assert.equal(isUnreachable(crash), false)
  } finally { delete process.env.ORCA_CLI_COMMAND; await rm(dir, { recursive: true, force: true }) }
})

test('三个平台都先用 Orca 自带的命令，没有时 Linux 也不退回裸 orca', async () => {
  const { orcaCommand } = await import('./cli')
  const cases = [
    ['win32', join('D:/Apps/orca'), join('D:/Apps/orca/resources/bin/orca.exe'), 'orca'],
    ['darwin', join('/Applications/Orca.app/Contents/MacOS'), join('/Applications/Orca.app/Contents/Resources/bin/orca'), 'orca'],
    ['linux', join('/opt/Orca'), join('/opt/Orca/resources/bin/orca-ide'), 'orca-ide']
  ] as const
  for (const [platform, dir, bundled, name] of cases) {
    assert.equal(orcaCommand(platform, dir, path => path === bundled), bundled)
    assert.equal(orcaCommand(platform, dir, () => false), name)
  }
})

test('找不到命令时说清楚该去哪注册', async () => {
  const { cliOn } = await import('./cli'), { setLanguage } = await import('./i18n')
  setLanguage('en')
  await assert.rejects(cliOn(undefined, 20000, 'no-such-orca-command')('bot', 'list'), /Orca CLI not found\. Register it in Orca Settings/)
})
