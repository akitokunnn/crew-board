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
