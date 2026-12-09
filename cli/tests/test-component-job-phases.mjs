import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import test from 'node:test'
import {createEcosystem} from '../../integrations/shusheng-qingnang/lib/creator/ecosystem.js'

const entryId = 'skill:fixture/new-skill'
const sourceId = 'github:example/skill#' + 'a'.repeat(40)

async function fixture(t, runInstaller, observed = [], action = ['metaharness','install',entryId,'--json']) {
  const base = await mkdtemp(join(tmpdir(), 'sagemed-job-phases-'))
  const source = join(base, 'source'), root = join(base, 'creator')
  await mkdir(join(source, 'dist', 'bin'), {recursive:true})
  await writeFile(join(source, 'dist', 'bin', 'sagemed-cli.js'), 'fixture')
  const ecosystem = createEcosystem({ecosystemDir:source}, {root, runner:runInstaller})
  t.after(async () => {
    await ecosystem.dispose()
    await rm(base, {recursive:true, force:true})
  })
  const start = await ecosystem.executeTool({args:action})
  if (action.includes('--dry-run')) return start
  for (let attempt = 0; attempt < 100; attempt++) {
    const job = await ecosystem.executeTool({job:{action:'status',id:start.operationId}})
    observed.push(job.phase)
    if (job.status !== 'running') return job
    await wait(15)
  }
  assert.fail('The local fixture did not finish')
}

const planned = destination => ({type:'skill', revision:'a'.repeat(40), resolvedSource:sourceId, destination})
const reply = data => ({stdout:JSON.stringify({entry:{id:entryId},...data}),stderr:''})

test('a failed component plan records that installer dispatch did not happen', async t => {
  const job = await fixture(t, async (_exe, args) => {
    assert(args.includes('--dry-run'))
    throw new Error('Fixture package metadata unavailable')
  })
  assert.equal(job.status,'failed')
  assert.equal(job.result.stage,'preflight')
  assert.equal(job.result.operationPerformed,false)
  assert.match(job.error,/metadata unavailable/)
})

test('a plan for a different Entry at the same revision never reaches the installer', async t => {
  const job = await fixture(t, async (_exe, args, {env}) => {
    assert(args.includes('--dry-run'))
    return reply({status:'planned',entry:{id:'skill:fixture/other-skill'},plan:planned(join(env.DSH_HOME,'skills','fixture'))})
  })
  assert.equal(job.status,'failed')
  assert.equal(job.result.operationPerformed,false)
  assert.match(job.error,/does not match the selected Entry/)
})

test('a failed dry run preserves the native cause without inventing an adapter decision', async t => {
  const result = await fixture(t, async (_exe, args) => {
    assert(args.includes('--dry-run'))
    throw Object.assign(new Error('Fixture index unavailable'),{code:1,
      stderr:JSON.stringify({error:{message:'Fixture index unavailable',code:'ECONNRESET'}})})
  }, [], ['metaharness','install',entryId,'--dry-run','--json'])
  assert.equal(result.status,'failed')
  assert.equal(result.operationPerformed,false)
  assert.equal(result.adapter,undefined)
  assert.equal(result.data.error.code,'ECONNRESET')
})

test('an interrupted installer dispatch leaves the outcome unknown', async t => {
  const job = await fixture(t, async (_exe, args, {env}) => {
    const plan = planned(join(env.DSH_HOME,'skills','fixture'))
    if (args.includes('--dry-run')) return reply({status:'planned',plan})
    throw Object.assign(new Error('Fixture installer interrupted'),{code:'ETIMEDOUT'})
  })
  assert.equal(job.status,'outcome-unknown')
  assert.equal(job.result.operationPerformed,true)
  assert.equal(job.result.skillBinding,undefined)
})

test('an installed Skill with malformed metadata records a binding failure', async t => {
  const job = await fixture(t, async (_exe, args, {env}) => {
    const installedPath = join(env.DSH_HOME,'skills','fixture')
    const plan = planned(installedPath)
    if (args.includes('--dry-run')) return reply({status:'planned',plan})
    const installationId = 'skill-'+'a'.repeat(24)
    const receipt = {schemaVersion:2,installationId,plan,installedPath}
    const directory = join(env.DSH_HOME,'dsh-med','receipts')
    await mkdir(directory,{recursive:true})
    await mkdir(installedPath,{recursive:true})
    await writeFile(join(directory,installationId+'.json'),JSON.stringify(receipt))
    await writeFile(join(installedPath,'.dsh-med-owner.json'),JSON.stringify({installationId,source:sourceId}))
    await writeFile(join(installedPath,'SKILL.md'),'---\nname: fixture\ndescription: # unquoted\n---\nbody')
    return reply({...receipt,status:'installed'})
  })
  assert.equal(job.status,'binding-failed')
  assert.equal(job.result.bindingError.nativeInstallationCompleted,true)
  assert.match(job.result.bindingError.message,/name and description/)
  assert.equal(job.result.skillBinding,undefined)
})


test('native installs share a bounded budget and stream only known preparation phases', async t => {
  const phases = []
  const job = await fixture(t, async (_exe, args, {env, timeout, onOutput}) => {
    if (args.includes('--dry-run')) {
      assert.equal(env.SAGEMED_INSTALL_BUDGET_MS, undefined)
      return reply({status:'planned',plan:planned(join(env.DSH_HOME, 'skills', 'fixture'))})
    }
    assert.equal(Number(env.SAGEMED_INSTALL_BUDGET_MS), timeout - 15_000)
    assert.equal(env.SAGEMED_INSTALL_PROGRESS, '1')
    onOutput('{"installProgress":"verifying"}\n', 'stdout')
    onOutput('{"installProgress":', 'stderr')
    onOutput('"download"}\n{"installProgress":"constructor"}\n', 'stderr')
    await wait(100)
    onOutput('{"installProgress":"install"}\r\n', 'stderr')
    await wait(100)
    throw Object.assign(new Error('Dependency install timed out'), {
      code:1,
      stderr:'{"error":{"message":"Dependency install timed out"},"stages":{"installation":{"status":"timeout"}}}\n'
    })
  }, phases)
  assert(phases.includes('downloading'))
  assert(phases.includes('installing'))
  assert(!phases.includes('verifying') && !phases.includes('constructor'))
  assert.equal(job.status, 'failed')
  assert.equal(job.result.data.stages.installation.status, 'timeout')
  assert.equal(job.result.skillBinding, undefined)
})
