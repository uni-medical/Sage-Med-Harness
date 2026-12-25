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
  assert.match(result.limitError, /^process timed out after [1-9]\d* ms$/)
})

test('only supervisor limits identify an interrupted resolver', async () => {
  const child = await run([process.execPath, '-e', 'console.error("process timed out after 42 ms");process.exitCode=1'], {cwd:process.cwd()})
  assert.equal(child.exitCode,1)
  assert.equal(child.limitError,undefined)
  const noisy = await run([process.execPath, '-e', 'console.error("a".repeat(4096))'], {cwd:process.cwd(),maxOutputBytes:128})
  assert.equal(noisy.limitError,'process output exceeded 128 bytes')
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

test('Python wheel resolution uses the shared deadline, keeps wheel-only sources and reports supervisor limits',async t=>{
  const {resolvePythonDependencyWheels}=await import('../core/installer/engine/python.ts')
  t.mock.method(performance,'now',()=>20)
  const runs=[]
  const resolve=(kind,runner)=>resolvePythonDependencyWheels(['python','-I'],'work','wheelhouse',
    ['--find-links','reviewed'],['local.whl','extra==1'],kind,runner)
  const record=async(args,opts)=>{runs.push({args,opts});return {exitCode:0,stdout:'',stderr:''}}
  await resolve('CLI',record)
  await withProcessDeadline(1_785_000,async()=>{
    performance.now.mock.mockImplementation(()=>10_020)
    await resolve('MCP',record)
    performance.now.mock.mockImplementation(()=>1_780_020)
    await resolve('CLI',record)
    performance.now.mock.mockImplementation(()=>1_785_020)
    await assert.rejects(resolve('MCP',record),/budget exhausted/)
  })
  assert.deepEqual(runs.map(r=>r.opts.timeoutMs),[900_000,1_775_000,5_000])
  for(const {args,opts} of runs){
    assert.equal(opts.cwd,'work')
    assert.deepEqual(args,['python','-I','-m','pip','download','--disable-pip-version-check','--no-input',
      '--only-binary=:all:','--find-links','reviewed','--dest','wheelhouse','local.whl','extra==1'])
  }
  const limitError='process timed out after 40 ms'
  await assert.rejects(resolve('MCP',async()=>({exitCode:1,limitError,stdout:'Downloading unrelated.whl',stderr:'partial'})),
    {message:'could not resolve Python MCP wheel dependencies: '+limitError})
  await assert.rejects(resolve('CLI',async()=>({exitCode:1,stdout:'',stderr:'No matching distribution found'})),
    /No matching distribution found/)
})
