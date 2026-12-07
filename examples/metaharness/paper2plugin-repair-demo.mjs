// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {installationDiagnostic} from '../../dist/authoring/user-entry-install-check.js'
import {assertIntakePath, intakeHash, readIntakeFile} from '../../dist/entry/entry-intake-state.js'
import {loadSettings, parseSettings} from '../../dist/metaharness/settings.js'
import {atomicWrite} from '../../dist/metaharness/store.js'
import {run} from '../../dist/shared/process.js'

const {values} = parseArgs({options: {out: {type: 'string'}, settings: {type: 'string'}}})
assert(values.out, 'Usage: node examples/metaharness/paper2plugin-repair-demo.mjs --out DIRECTORY [--settings FILE]')
const repo = fileURLToPath(new URL('../../', import.meta.url))
const fixture = (...parts) => join(repo, 'examples', 'metaharness', 'context', ...parts)
const settings = values.settings ? parseSettings(JSON.parse((await readIntakeFile(resolve(values.settings), false, 16000)).toString('utf8'))) : await loadSettings()
assert(process.env[settings.keyEnv], 'Export the configured model credential variable: ' + settings.keyEnv)

const outputRoot = resolve(values.out)
await assertIntakePath(outputRoot)
await mkdir(outputRoot, {recursive: true})
const output = await mkdtemp(join(outputRoot, 'run-'))
const home = join(output, 'dsh-home')
const env = {...process.env, DSH_MED_METAHARNESS_HOME: join(output, 'harnesses'), DSH_MED_USER_INVENTORY: join(output, 'user-inventory'),
  DSH_MED_FORMAL_INVENTORY: join(output, 'formal-inventory'), DSH_MED_ENTRY_POLICY: join(output, 'edits.json')}
const save = (path, data) => atomicWrite(path, JSON.stringify(data, null, 2) + '\n')

async function step(directory, name, args) {
  const result = await run([process.execPath, join(repo, 'dist/dsh-med.js'), ...args], {cwd: directory, env, timeoutMs: 0, maxOutputBytes: 32 * 1024 * 1024})
  const reportPath = join(directory, name + '.json')
  const diagnostic = installationDiagnostic(result.stderr)
  let data
  try {data = JSON.parse(result.stdout)} catch { /* 失败的 CLI 调用也要留档。 */ }
  await save(reportPath, {args, exitCode: result.exitCode, diagnostic, output: data})
  assert(data && typeof data === 'object', name + ' did not return JSON; see ' + reportPath)
  return {exitCode: result.exitCode, data, reportPath}
}

const setup = await step(output, 'setup', ['metaharness', 'setup', '--runtime', settings.runtime, '--home', home,
  '--profile', 'paper-demo-host', '--base-url', settings.baseUrl, '--model', settings.model, '--key-env', settings.keyEnv,
  '--max-tokens', String(settings.maxTokens), '--timeout-ms', String(settings.timeoutMs)])
assert.equal(setup.exitCode, 0, 'DSH setup failed; see ' + setup.reportPath)
const dshVersion = JSON.parse(await readFile(join(settings.runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version

const cases = [
  {name: 'self-check', failureStage: 'plugin-verification', paper: fixture('method-note.md'), checks: fixture('independent.mjs')},
  {name: 'agent-integration', failureStage: 'independent-integration', paper: fixture('repair-demo', 'method-note.md'), checks: fixture('repair-demo', 'independent.mjs')},
]

async function verifyCase(example) {
  const directory = join(output, example.name)
  await mkdir(directory)
  const observation = {case: example.name, expectedFailureStage: example.failureStage, directory, passed: false}
  try {
    let implementation = fixture('index.mjs')
    if (example.name === 'self-check') {
      const source = await readFile(implementation, 'utf8')
      const broken = source.replace('结果应包含证据来源、日期和未解决项。', '结果只需给出结论。')
      assert.notEqual(broken, source, 'the self-check demo did not seed its implementation defect')
      implementation = join(directory, 'broken-index.mjs')
      await writeFile(implementation, broken, {flag: 'wx'})
    }
    const draft = await step(directory, 'draft', ['create', 'draft', '验证 DSH 证据上下文的真实修复 ' + example.name,
      '--paper', example.paper, '--role', 'contextMemory', '--module', implementation, '--tests', fixture('tests.mjs')])
    assert.equal(draft.data.status, 'review-required', 'draft did not reach review; see ' + draft.reportPath)
    const review = await step(directory, 'review', ['create', 'review', '--draft', draft.data.draft.draftId])
    assert.equal(review.data.review.digest, draft.data.review.digest, 'review changed the frozen draft digest')
    const buildArgs = ['create', 'build', '--draft', draft.data.draft.draftId, '--accept', review.data.review.digest, '--checks', example.checks]
    const build = await step(directory, 'build', example.name === 'self-check' ? buildArgs : [...buildArgs, '--repair'])
    const candidate = build.data.draft?.localInventory?.entryIds?.[0]
    assert(candidate, 'build did not register the expected candidate; see ' + build.reportPath)
    observation.candidateEntryId = candidate
    let reply = build, repair = build.data.repairs?.[0]
    if (example.name === 'self-check') {
      assert.equal(build.exitCode, 2, 'the deliberately broken source should fail admission')
      reply = await step(directory, 'repair', ['create', 'repair', '--id', candidate])
      repair = reply.data
    }
    observation.maxRounds = repair?.maxRounds
    observation.rounds = repair?.rounds?.length ?? 0
    observation.modelUsage = repair?.rounds?.flatMap(round => round.usage ? [round.usage] : []) ?? []
    observation.repairReport = repair?.reportPath
    observation.repairStatus = repair?.status
    observation.repairReason = repair?.reason
    assert.equal(repair?.rounds?.[0]?.stage, example.failureStage, 'expected admission failure was not observed; see ' + reply.reportPath)
    assert.equal(repair.maxRounds, 5, 'default repair limit must be five rounds')
    assert(reply.exitCode === 0 && reply.data.ready, 'repair did not reach Formal (' + (repair.reason ?? repair.status) + '); see ' + reply.reportPath)
    assert(observation.modelUsage.some(usage => usage.totalTokens > 0), 'missing actual repair model usage')

    const entry = reply.data.plugins.find(plugin => plugin.entryId === repair.entryId)
    assert(entry && entry.entryId !== candidate, 'repair must return a new Formal Entry')
    observation.formalEntryId = entry.entryId
    observation.verificationReport = entry.verificationReport
    const report = JSON.parse(await readFile(entry.verificationReport, 'utf8'))
    const checksSha256 = intakeHash(await readFile(example.checks))
    assert.equal(repair.checksSha256, checksSha256)
    assert.equal(report.independentCheck.policy.sha256, checksSha256)
    assert.equal(report.independentCheck.policy.subjectEntryId, candidate)
    assert.equal(report.status, 'passed')
    assert(report.independentCheck.passed && report.independentCheck.integration.observation.sessionReplay.validated)
    const search = await step(directory, 'search', ['search', entry.entryId, '--type', 'dsh-plugin', '--limit', '5'])
    assert(search.data.entries?.some(hit => hit.id === entry.entryId && hit.trust === 'formal'), 'Formal Entry did not appear in search')
    const profile = 'paper-demo-' + example.name
    const install = await step(directory, 'install', ['create', 'install', '--id', entry.entryId, '--profile', profile, '--home', home])
    assert.equal(install.data.installation?.status, 'installed', 'Formal Plugin could not load into the named DSH Profile')
    assert.equal(install.data.installation.plan.profile, profile)
    Object.assign(observation, {passed: true, checksSha256, profile, bundleDirectory: install.data.installation.installedPath})
  } catch (error) {
    observation.error = installationDiagnostic(error)
  }
  await save(join(directory, 'summary.json'), observation)
  process.stdout.write(JSON.stringify({case: example.name, passed: observation.passed, rounds: observation.rounds,
    entryId: observation.formalEntryId, error: observation.error}) + '\n')
  return observation
}

const results = []
for (const example of cases) results.push(await verifyCase(example))
const passed = results.filter(result => result.passed).length
const summaryPath = join(output, 'summary.json')
await save(summaryPath, {model: settings.model, provider: new URL(settings.baseUrl).host, node: process.versions.node,
  dshVersion, runtime: settings.runtime, passed, total: results.length, results})
process.stdout.write(JSON.stringify({passed, total: results.length, summaryPath}) + '\n')
if (passed !== results.length) process.exitCode = 2
