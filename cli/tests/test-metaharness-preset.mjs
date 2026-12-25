// LOCKED: false
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {COMPATIBILITY_RANGE} from '../../integrations/shusheng-qingnang/lib/creator/compatibility.js'
import {visibleTools} from '../../integrations/shusheng-qingnang/lib/creator/tool-registry.js'
import {apply as applyMcpScope} from '../../dist/commands/metaharness/mcp-scope.js'
import {isSupportedDshVersion} from '../../dist/commands/metaharness/runtime.js'
import {metaharnessCheckCommand} from '../../dist/commands/metaharness/check-cli.js'
import {metaHarnessCommand} from '../../dist/commands/metaharness/meta-harness-cli.js'

function scopedMcp(tools) {
  const handlers = new Map(), restrictions = []
  const agent = {ctx: {tools: {restrict: filter => restrictions.push(filter)}}}
  let steps = 0
  applyMcpScope({tools, on: (event, handler) => handlers.set(event, handler)}, {siblings: ['hidden']})
  return {
    create: () => handlers.get('agent/created')({agent}),
    step: () => handlers.get('agent/pre-step')({agent}, () => ++steps),
    restrictions,
    get steps() { return steps },
  }
}

for (const api of ['getAll', 'definitions']) {
  test(`selected MCP scope rechecks late registrations with ${api} before each step`, () => {
    let rows = []
    const tools = {[api](agent) {
      assert.equal(this, tools)
      assert.ok(agent.ctx.tools.restrict)
      return rows
    }}
    const scope = scopedMcp(tools)
    scope.create()
    assert.deepEqual(scope.restrictions, [])
    rows = [{name: 'selected'}, {name: 'hidden'}]
    assert.equal(scope.step(), 1)
    assert.deepEqual(scope.restrictions, [{deny: ['hidden']}])
    rows = [{name: 'hidden'}, {}]
    assert.throws(scope.step, /Invalid DSH tool registry/)
    assert.equal(scope.steps, 1)
    assert.equal(scope.restrictions.length, 1)
  })

  test(`selected MCP scope and workbench reject malformed ${api} registries`, () => {
    for (const rows of [[{}], [{name: ' \t'}], [{name: 42}], [{name: ''}], [null], [undefined],
      Array(1), [{name: 'hidden'}, , {name: 'selected'}], null, {}, 'invalid', [{name: 'hidden'}, {name: ' '}]]) {
      const tools = {[api]: () => rows}
      assert.throws(() => visibleTools(tools), /Invalid DSH tool registry/)
      const scope = scopedMcp(tools)
      assert.throws(scope.create, /Invalid DSH tool registry/)
      assert.throws(scope.step, /Invalid DSH tool registry/)
      assert.equal(scope.steps, 0)
      assert.deepEqual(scope.restrictions, [])
    }
  })
}

test('selected MCP scope never falls back from a failed or opaque native registry', () => {
  const definitions = () => assert.fail('unexpected fallback')
  for (const tools of [undefined, {}, {getAll: true, definitions}]) {
    assert.throws(scopedMcp(tools).step, /DSH tool enumeration is unavailable/)
  }
  assert.throws(scopedMcp({definitions, getAll() { throw new Error('unloaded') }}).step, /unloaded/)
  const rows = [{name: 'hidden'}, {name: 'run_code'}]
  const native = {definitions, getAll: () => rows}
  assert.throws(() => visibleTools(native), /PTC/)
  const ptc = scopedMcp(native)
  assert.throws(ptc.step, /native DSH registry/)
  assert.deepEqual(ptc.restrictions, [])
  assert.equal(ptc.steps, 0)

  const legacy = {definitions: () => rows}
  assert.equal(visibleTools(legacy), rows)
  assert.equal(scopedMcp(legacy).step(), 1)
})

async function withHarnessCli(t) {
  const root = await mkdtemp(join(tmpdir(), 'sagemed-preset-test-'))
  const isolated = {DSH_MED_METAHARNESS_HOME: root, DSH_MED_USER_INVENTORY: join(root, 'user-inventory'), DSH_MED_FORMAL_INVENTORY: join(root, 'formal-inventory')}
  const previous = Object.keys(isolated).map(key => [key, process.env[key]])
  Object.assign(process.env, isolated)
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, {recursive: true, force: true})
  })
  async function command(...args) {
    let output = ''
    const writer = t.mock.method(process.stdout, 'write', chunk => {output += chunk; return true})
    try {
      await metaHarnessCommand(args)
      return JSON.parse(output)
    } finally {
      writer.mock.restore()
    }
  }
  return {root, command}
}

test('retired plan and build report their replacements before starting an Agent', async t => {
  const {command} = await withHarnessCli(t)
  await assert.rejects(command('plan', 'Summarize synthetic notes'), /metaharness plan 已移除.*metaharness generate.*metaharness assemble/)
  await assert.rejects(command('build', 'q-00000000000000000000'), /metaharness build 已移除.*metaharness generate.*metaharness assemble/)
  await assert.rejects(command('build', '--from', 'old-plan.json', '--install'), /metaharness build 已移除/)
})

test('the CLI exports and preserves an Agent Preset Bundle for each Harness revision', async t => {
  const {root, command} = await withHarnessCli(t)
  const id = 'preset-export-test', presetId = 'med-preset-test'
  const sdk = await command('generate', '--id', 'sdk-assembly-test', '--query', 'Summarize synthetic notes')
  assert.equal(sdk.manifest.dsh.preset, null)
  assert.equal(sdk.manifest.launch.mode, 'subprocess')
  const generated = await command('generate', '--id', id, '--query', 'Summarize synthetic notes', '--preset', presetId)
  assert.equal(generated.manifest.dsh.preset, presetId)
  assert.equal(generated.manifest.launch.mode, 'in-process')

  const receipt = await command('assemble', '--id', id)
  assert.equal(receipt.status, 'exported')
  assert.equal(receipt.runtimeVerified, false)
  assert.equal(receipt.presetId, presetId)
  assert.equal(receipt.bundleDirectory, join(root, id, 'preset-bundles', 'v1'))
  assert.deepEqual(JSON.parse(await readFile(join(root, id, 'assembly.json'), 'utf8')), receipt)
  const pkg = JSON.parse(await readFile(join(receipt.bundleDirectory, 'package.json'), 'utf8'))
  assert.equal(pkg.engines.dsh, COMPATIBILITY_RANGE)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  const patchPath = join(receipt.bundleDirectory, 'cordis.patch.yml')
  const patch = await readFile(patchPath, 'utf8')
  const [row] = JSON.parse(patch)[0].insert
  assert.equal(row.name, '@deepseek-ai/dsh-agent-preset')
  assert.equal(row.config.id, presetId)
  assert.equal(row.config.plugins[0].name, '@deepseek-ai/dsh-persona')
  assert.match(row.config.plugins[0].config.prefix, /Summarize synthetic notes/)
  assert.equal(existsSync(join(root, id, 'dsh-home')), false)
  assert.deepEqual(await command('assemble', '--id', id), receipt)

  await assert.rejects(command('run', '--id', id), /安装返回的 Bundle/)

  await writeFile(patchPath, patch + '\n')
  await assert.rejects(command('assemble', '--id', id), /Published Preset Bundle differs/)
  await writeFile(patchPath, patch)

  await command('edit', '--id', id, '--revision', '1', '--reason', 'Refine the task', '--patch-json',
    JSON.stringify({task: {instructions: 'Extract years'}}))
  const revised = await command('assemble', '--id', id)
  assert.equal(revised.bundleDirectory, join(root, id, 'preset-bundles', 'v2'))
  assert.notEqual(revised.bundleDigest, receipt.bundleDigest)
  assert.equal(await readFile(patchPath, 'utf8'), patch)

  await command('edit', '--id', id, '--revision', '2', '--reason', 'Set a Host option', '--patch-json',
    JSON.stringify({mechanisms: {orchestration: {config: {maxParallelToolCalls: 2}}}}))
  await assert.rejects(command('assemble', '--id', id), /inherit orchestration/)
})

test('a Preset packages an archived Formal Skill as an Agent-scoped provider', async t => {
  const {command} = await withHarnessCli(t)
  const id = 'preset-skill-test'
  await command('generate', '--id', id, '--query', 'Load the wavelet Skill', '--preset', 'med-wavelet-test',
    '--entry', 'skill:rrmaram2000/matlab-toolbox-skills/matlab-wavelet-toolbox-v2-7ca108ea')
  const receipt = await command('assemble', '--id', id)
  const patch = JSON.parse(await readFile(join(receipt.bundleDirectory, 'cordis.patch.yml'), 'utf8'))
  assert.equal(patch[0].insert.length, 1)
  assert.deepEqual(patch[0].insert[0].config.plugins.map(row => row.name), [
    '@deepseek-ai/dsh-persona', '@local/preset-skill-test/bundled-skills', '@deepseek-ai/dsh-tool-skill',
  ])
  const skillRoot = join(receipt.bundleDirectory, 'skills', 'matlab-wavelet-toolbox-v2')
  assert.match(await readFile(join(skillRoot, 'SKILL.md'), 'utf8'), /^---\r?\n/)
  assert.match(await readFile(join(skillRoot, 'LICENSE'), 'utf8'), /Copyright \(c\) 2026 Ritish Maram/)
  assert.equal(existsSync(join(skillRoot, '.dsh-med-owner.json')), false)
})

test('five failed Preset trial revisions keep their evidence and block further attempts', async t => {
  const {root, command} = await withHarnessCli(t)
  const id = 'preset-trial-budget'
  const runtime = join(root, 'runtime')
  for (const name of ['dsh', 'dsh-sdk-client']) {
    const directory = join(runtime, 'node_modules', '@deepseek-ai', name)
    await mkdir(directory, {recursive: true})
    await writeFile(join(directory, 'package.json'), JSON.stringify({version: '0.2.2-rc.2'}))
  }
  await command('generate', '--id', id, '--preset', 'med-trial-budget',
    '--query', 'Summarize synthetic notes', '--base-profile', 'sdk-minimal')
  async function check() {
    let output = ''
    const writer = t.mock.method(process.stdout, 'write', chunk => {output += chunk; return true})
    const previous = process.exitCode
    try {
      await metaharnessCheckCommand(['--id', id, '--runtime', runtime])
      assert.equal(process.exitCode, 2)
      return JSON.parse(output)
    } finally {
      writer.mock.restore()
      process.exitCode = previous
    }
  }
  for (let round = 1; round <= 5; round++) {
    if (round > 1) {
      await command('edit', '--id', id, '--revision', String(round - 1), '--reason', 'Revise the task',
        '--patch-json', JSON.stringify({task: {instructions: 'Trial prompt ' + round}}))
    }
    const receipt = await check()
    assert.equal(receipt.round, round)
    assert.equal(receipt.revision, round)
    assert.equal(receipt.trialReady, false)
    assert.equal(receipt.stage, 'assemble')
    assert.equal(receipt.status, round === 5 ? 'budget-exhausted' : 'failed')
    assert.match(receipt.error, /Preset exports use the receiving DSH Profile/)
  }
  await command('edit', '--id', id, '--revision', '5', '--reason', 'Restore the Preset base',
    '--patch-json', JSON.stringify({dsh: {baseProfile: 'sdk'}}))
  const exhausted = await check()
  assert.equal(exhausted.status, 'budget-exhausted')
  assert.equal(exhausted.round, 5)
  assert.equal(exhausted.revision, 5)
  assert.equal((await readdir(join(root, id, 'trials'))).length, 5)
})

test('standalone runtime admits supported releases and rejects unknown next versions', () => {
  for (const v of ['0.2.2-alpha.2','0.2.2-rc.5','0.2.3-alpha.4','0.3.0-alpha.1','0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4']) assert.ok(isSupportedDshVersion(v), v)
  for (const v of ['0.2.1-rc.5','0.2.3-alpha.5','0.3.0-rc.5','0.3.0','latest']) assert.equal(isSupportedDshVersion(v), false, v)
})
