import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {remainingProcessTimeout, run, withProcessDeadline, withProcessRecovery} from '../core/shared/process.ts'
import {npmDependencyEnvironment} from '../core/installer/engine/shared.ts'

test('long dependency steps share one monotonic budget and shorter probes retain their cap', async t => {
  t.mock.method(performance, 'now', () => 0)
  await withProcessDeadline(1_785_000, async () => {
    assert.equal(remainingProcessTimeout(), 1_785_000)
    assert.equal(remainingProcessTimeout(5_000), 5_000)
    await Promise.resolve()
    performance.now.mock.mockImplementation(() => 620_000)
    assert.equal(remainingProcessTimeout(), 1_165_000)
    assert.equal(withProcessDeadline(1_800_000, () => remainingProcessTimeout()), 1_165_000)
    await assert.rejects(withProcessDeadline(10, async () => {
      performance.now.mock.mockImplementation(() => 620_011)
      await run(['no-process-may-be-launched'], {cwd:process.cwd(), timeoutMs:0})
    }), /timed out before launch/)
    performance.now.mock.mockImplementation(() => 1_785_001)
    assert.throws(() => remainingProcessTimeout(), /budget exhausted/)
    assert.equal(withProcessRecovery(() => remainingProcessTimeout()), 120_000)
    assert.throws(() => remainingProcessTimeout(), /budget exhausted/)
  })
  assert.equal(remainingProcessTimeout(), 0)
})

test('the real process runner terminates an over-budget dependency even with no child-specific timer', async () => {
  const result = await withProcessDeadline(400, () => run([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], {cwd:process.cwd(), timeoutMs:0}))
  assert.notEqual(result.exitCode, 0)
  assert.match(result.stderr, /process timed out after /)
})

test('an interrupted install can reuse its own npm download cache but a different home cannot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sagemed-dependency-cache-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const first = await npmDependencyEnvironment({dshHome:join(root, 'first')})
  await writeFile(join(first.npm_config_cache, 'fixture'), 'download only')
  const retry = await npmDependencyEnvironment({dshHome:join(root, 'first')})
  const other = await npmDependencyEnvironment({dshHome:join(root, 'other')})
  assert.equal(retry.npm_config_cache, first.npm_config_cache)
  assert.equal(retry.npm_config_prefer_offline, 'true')
  assert.notEqual(other.npm_config_cache, retry.npm_config_cache)
  const linkedHome = join(root, 'linked')
  await mkdir(join(linkedHome, 'dsh-med'), {recursive:true})
  await symlink(first.npm_config_cache, join(linkedHome, 'dsh-med', 'npm-cache'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(npmDependencyEnvironment({dshHome:linkedHome}), /symbolic link or junction/)
})
