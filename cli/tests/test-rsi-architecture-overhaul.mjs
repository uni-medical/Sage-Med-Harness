import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createBundle, normalizeSpec } from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import { modelReceipt } from '../../integrations/shusheng-qingnang/lib/creator/tools.js'
import { CREATOR_PROMPT, creatorPresets } from '../../integrations/shusheng-qingnang/lib/creator/preset.js'
import { CreatorService } from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import { createInstallationJobs } from '../../integrations/shusheng-qingnang/lib/creator/installation-jobs.js'
import {
  designPrompt,
  CRITIC_VIOLATION_CATEGORIES,
  sanitizeCriticPublicFeedback,
  checkCohortDomainToolCoverage,
  publicAttempt,
  publicExperiment,
} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import {
  BUILTIN_VALIDATION_POOL_PATH,
  loadValidationPools,
  selectValidationPoolContract,
  groundPublicBenchmarkFromBrief,
  isForbiddenPoolPath,
} from '../../integrations/shusheng-qingnang/lib/creator/validation-pool.js'
import {decide} from '../../integrations/shusheng-qingnang/lib/creator/evaluation.js'
import {executeMedHttpQuery} from '../../integrations/shusheng-qingnang/lib/creator/base-tools-runtime.js'
import {needsDiagnosis,trajectoryInput} from '../../integrations/shusheng-qingnang/lib/creator/trajectory-review.js'
import {parseRubric} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-v3.js'
import {scoreText} from '../../integrations/shusheng-qingnang/lib/creator/scoring.js'
import {evaluateCellToolEvidence} from '../../integrations/shusheng-qingnang/lib/creator/tool-evidence.js'
import { REVIEWER_ID } from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'

const SNAPSHOT = {
  schemaVersion: 1,
  instanceId: 'inst-arch-test',
  environmentRevision: 0,
  config: { provider: 'mock', model: 'mock-v4', maxTokens: 16384 },
  fingerprint: 'fp-arch-test-001',
}

function makeMockHarness({ onRun, root, bundleRegistry = new Map() } = {}) {
  const presets = new Map()
  const ctx = {
    get(name) {
      if (name === 'agentPresets') {
        return {
          list: async () => [...presets.values()].map(p => ({ id: p.id, broken: null })),
          readDocument: async id => {
            const p = presets.get(id)
            if (!p) throw new Error(`Missing preset ${id}`)
            return { content: JSON.stringify(p.plugins) }
          },
        }
      }
      return undefined
    },
  }
  const runtime = {
    capabilities: () => ({ available: true, missing: {} }),
    executionWorkspace: async () => root,
    freezeModel: async () => structuredClone(SNAPSHOT),
    withOutputLimit: async (snap, maxTokens) => ({ ...structuredClone(snap), config: { ...snap.config, maxTokens } }),
    installBundle: async ({ target }) => {
      const patch = JSON.parse(await fs.readFile(path.join(target, 'cordis.patch.yml'), 'utf8'))
      const preset = patch.flatMap(r => r.insert ?? []).find(r => r.name === '@deepseek-ai/dsh-agent-preset')
      presets.set(preset.config.id, preset.config)
      bundleRegistry.set(preset.config.id, target)
      return { application: 'applied', changed: true }
    },
    run: async opts => {
      const res = await onRun(opts)
      return {
        childId: 'child-' + Math.random().toString(16).slice(2, 10),
        status: 'completed',
        output: [{ type: 'text', text: res.text ?? '{}' }],
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, requests: 1, reportedRequests: 1, reportedMessages: 1, auxiliaryRequests: 0, complete: true, cost: null, currency: null, source: 'llm/stream' },
        modelFingerprint: SNAPSHOT.fingerprint,
        requestFingerprint: opts.modelSnapshot?.fingerprint ?? SNAPSHOT.fingerprint,
        toolCalls: res.toolCalls ?? [],
        elapsedMs: 120,
        evidence: { modelVerified: true, toolSetFrozen: true, toolContractVerified: true, executionMode: opts.executionMode ?? 'comparison' },
      }
    },
  }
  return { ctx, runtime, presets }
}

test('1. Native dsh-time-context is mounted by default on generated bundles without duplicating explicit mounts, and unsupported spec fields are named', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-time-ctx-'))
  try {
    const b1 = await createBundle(tmp, {
      experimentId: 'exp-time1',
      versionId: 'v1',
      spec: { name: 'Time Agent', instructions: 'Report current retrieval date.', tools: ['files'] },
    })
    const p1 = JSON.parse(await fs.readFile(path.join(b1.directory, 'cordis.patch.yml'), 'utf8'))
    const plugins1 = p1[0].insert[0].config.plugins
    assert.equal(plugins1.filter(p => p.name === '@deepseek-ai/dsh-time-context').length, 1, 'dsh-time-context should be mounted once by default')

    const b2 = await createBundle(tmp, {
      experimentId: 'exp-time2',
      versionId: 'v1',
      spec: {
        name: 'Explicit Time Agent',
        instructions: 'Use explicit time config.',
        tools: ['files', '@deepseek-ai/dsh-time-context'],
        toolConfigs: { '@deepseek-ai/dsh-time-context': { refreshIntervalMs: 300000 } },
      },
    })
    const p2 = JSON.parse(await fs.readFile(path.join(b2.directory, 'cordis.patch.yml'), 'utf8'))
    const plugins2 = p2[0].insert[0].config.plugins
    assert.equal(plugins2.filter(p => p.name === '@deepseek-ai/dsh-time-context').length, 1, 'explicit dsh-time-context must not be duplicated')

    assert.throws(
      () => normalizeSpec({ name: 'Bad', instructions: 'Hi', sourceFiles: { 'index.mjs': 'a.mjs' } }),
      /unsupported field\(s\): sourceFiles.*top level/i,
    )
    assert.throws(
      () => normalizeSpec({ name: 'Bad', instructions: 'Hi', extraBogusKey: 1 }),
      /unsupported field\(s\): extraBogusKey/i,
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('2. stage inherits immutable parent bundle files & fields automatically and supports exact instructionsPatch without disk re-reads', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-stage-inherit-'))
  try {
    const { ctx, runtime } = makeMockHarness({
      onRun: async () => ({ text: 'ok' }),
    })
    const service = new CreatorService(ctx, { root: tmp, selfName: 'sagemed-harness', runtime, parseYaml: async t => JSON.parse(t) })
    const toolSrc = `export const name = 'demo-tool'\nexport const inject = ['tools']\nexport function apply(ctx) {\n  ctx.tools.register({\n    name: 'demo_ping',\n    description: 'ping',\n    parameters: { type: 'object', additionalProperties: false, properties: {} },\n    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },\n    execute: async () => ({ ok: true })\n  })\n}\n`
    let readCalls = 0
    const exec = {
      agent: { session: { id: 'sess-inherit' } },
      readMaterial: async reqPath => {
        readCalls++
        if (reqPath === 'author/index.mjs') return Buffer.from(toolSrc, 'utf8')
        throw new Error('Disk file removed after v1!')
      },
    }
    const created = await service.execute({
      action: 'create',
      mode: 'build',
      sourceFiles: { 'index.mjs': 'author/index.mjs' },
      spec: {
        name: 'Demo Inherit',
        instructions: 'Section 1: Keep generic.\nSection 2: Check evidence.',
        tools: ['files', 'web'],
        customPlugins: [{ name: '$bundle', phase: 'agent', config: {} }],
      },
    }, exec)
    assert.equal(readCalls, 1)

    // Now delete/break readMaterial to prove stage does NOT re-read mutable disk files!
    const execNoDisk = {
      agent: { session: { id: 'sess-inherit' } },
      readMaterial: async () => { throw new Error('Must not re-read disk when inheriting parent files') },
    }
    const staged = await service.execute({
      action: 'stage',
      experimentId: created.experimentId,
      instructionsPatch: {
        oldString: 'Section 2: Check evidence.',
        newString: 'Section 2: Check evidence and verify units.',
      },
    }, execNoDisk)
    assert.equal(staged.version.id, 'v2')
    const v2 = service.store.get(created.experimentId).versions.find(v => v.id === 'v2')
    assert.equal(v2.bundle.spec.instructions, 'Section 1: Keep generic.\nSection 2: Check evidence and verify units.')
    assert.equal(v2.bundle.spec.files['index.mjs'], toolSrc, 'Parent immutable bundle source bytes must be preserved')
    assert.deepEqual(v2.bundle.spec.tools, ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-web'])
    assert.deepEqual(v2.change.changed, ['instructions'])

    // Reject ambiguous or missing patch, and reject both instructions + instructionsPatch
    await assert.rejects(
      () => service.execute({ action: 'stage', experimentId: created.experimentId, instructionsPatch: { oldString: 'NOT_PRESENT', newString: 'x' } }, execNoDisk),
      /was not found/i,
    )
    await assert.rejects(
      () => service.execute({ action: 'stage', experimentId: created.experimentId, spec: { instructions: 'full' }, instructionsPatch: { oldString: 'Section 1', newString: 'S1' } }, execNoDisk),
      /not both/i,
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('3. Disjoint med_cli installs run concurrently (up to 4), bridge onto native ctx.jobs, and creatorPresets mounts tool-jobs when available', async () => {
  const withJobs = creatorPresets('sagemed-harness', 'k', { hasNativeJobs: true })
  assert.ok(withJobs[0].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-jobs'))
  const withoutJobs = creatorPresets('sagemed-harness', 'k', { hasNativeJobs: false })
  assert.equal(withoutJobs[0].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-jobs'), false)

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-concurrent-jobs-'))
  try {
    await fs.mkdir(path.join(tmp, 'ecosystem-state'), { recursive: true })
    const readOptional = async p => { try { return JSON.parse(await fs.readFile(p, 'utf8')) } catch { return null } }
    const atomic = async (p, v) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(v, null, 2)) }
    const resolvers = new Map()
    const startedEntries = []
    const nativeStarted = []
    const nativeJobs = {
      start(spec) {
        const id = `med-install-${nativeStarted.length + 1}`
        assert.equal(typeof spec.owner, 'string', 'owner must be a session id string')
        const hooks = spec.run({ id, append() {}, updateProgress() {} })
        nativeStarted.push({ id, spec, hooks })
        return id
      },
    }
    const jobs = createInstallationJobs({
      root: tmp,
      prepare: async () => {},
      readOptional,
      atomic,
      parseYaml: async t => JSON.parse(t),
      run: async args => {
        const entryId = args.args[2]
        startedEntries.push(entryId)
        await new Promise(resolve => resolvers.set(entryId, resolve))
        return { status: 'failed', operationPerformed: false, executable: false, runtimeVerified: false, next: 'mock done' }
      },
      plan: async () => ({ status: 'planned', plan: {} }),
    })
    const exec = { agent: { id: 'agent-1', session: { id: 'sess-1' } }, nativeJobs }

    const j1 = await jobs.start({ args: ['metaharness', 'install', 'mcp:org/repo/tool_one', '--json'] }, exec)
    const j2 = await jobs.start({ args: ['metaharness', 'install', 'mcp:org/repo/tool_two', '--json'] }, exec)
    assert.equal(j1.status, 'running')
    assert.equal(j2.status, 'running')
    assert.equal(j1.nativeJobId, 'med-install-1')
    assert.equal(j2.nativeJobId, 'med-install-2')
    assert.match(j1.next, /job_output/i)
    assert.notEqual(j1.operationId, j2.operationId)

    // Duplicate start on same entry deduplicates cleanly
    const j1Dup = await jobs.start({ args: ['metaharness', 'install', 'mcp:org/repo/tool_one', '--json'] }, exec)
    assert.equal(j1Dup.operationId, j1.operationId)

    // Up to 4 concurrent installs succeed, 5th hits cap
    await jobs.start({ args: ['metaharness', 'install', 'mcp:org/repo/tool_three', '--json'] }, exec)
    await jobs.start({ args: ['metaharness', 'install', 'mcp:org/repo/tool_four', '--json'] }, exec)
    await assert.rejects(
      () => jobs.start({ args: ['metaharness', 'install', 'mcp:org/repo/tool_five', '--json'] }, exec),
      /Too many component installations running concurrently/i,
    )

    // Custom waitMs on status works and bounds >60000
    const st = await jobs.control({ action: 'status', id: j1.operationId, waitMs: 25 }, exec)
    assert.equal(st.status, 'running')
    await assert.rejects(() => jobs.control({ action: 'status', id: j1.operationId, waitMs: 99999 }, exec), /waitMs/i)

    // Let all settle and verify nativeJobs done promises resolve cleanly
    await new Promise(r => setTimeout(r, 20))
    for (const resolve of resolvers.values()) resolve()
    const outcomes = await Promise.all(nativeStarted.map(item => item.hooks.done))
    assert.equal(outcomes.length, 4)
    assert.ok(outcomes.every(o => typeof o.result === 'string' && o.detail.includes('operationId=')))
    await jobs.dispose()
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('4. RSI info boundary omits raw output on evaluate, Critic returns sanitized categories/feedback, status stays ready on v1, and consecutive blocks are bounded', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-rsi-boundary-'))
  try {
    const SECRET_TOKEN = 'SECRET_UNVERIFIABLE_SENTINEL_99'
    let criticCalls = 0
    const { ctx, runtime } = makeMockHarness({
      root: tmp,
      onRun: async opts => {
        if (opts.presetId === REVIEWER_ID) {
          criticCalls++
          return {
            text: JSON.stringify({
              allowed: false,
              violationCategories: ['benchmark-literal-priming', 'undeclared-unrelated-edit'],
              publicFeedback: `Remove literal token ${SECRET_TOKEN} from section 5 and keep unrelated sections untouched.`,
              reason: 'Private critic explanation referencing hidden benchmark.',
              issues: ['Issue 1'],
            }),
          }
        }
        return {
          text: JSON.stringify({ answer: SECRET_TOKEN }),
          toolCalls: [{ callId: 'c1', name: 'read', status: 'completed' }],
        }
      },
    })
    const service = new CreatorService(ctx, { root: tmp, selfName: 'sagemed-harness', runtime, parseYaml: async t => JSON.parse(t), builtinValidationPoolPath: null, publicGrounderFetch: null })
    const exec = { agent: { session: { id: 'sess-boundary' } } }
    const contract = {
      name: 'boundary-contract',
      maxRounds: null,
      patience: 1,
      timeoutMs: null,
      evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
      tasks: [{
        id: 't1',
        input: 'Return JSON answer.',
        files: {},
        outputFile: null,
        checks: [{ type: 'json-field-equals', path: '/answer', value: SECRET_TOKEN, role: 'quality' }],
        calibration: [
          { output: JSON.stringify({ answer: SECRET_TOKEN }), valid: true, quality: 1 },
          { output: JSON.stringify({ answer: 'WRONG' }), valid: true, quality: 0 },
        ],
      }],
    }
    const toolSrc = `export const name = 't'\nexport const inject = ['tools']\nexport function apply(ctx){ctx.tools.register({name:'domain_probe',description:'d',parameters:{type:'object',properties:{}},output:{schema:{type:'object',properties:{ok:{type:'boolean'}}},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},execute:async()=>({ok:true})})}\n`
    const created = await service.execute({
      action: 'create',
      mode: 'optimize',
      contract,
      spec: {
        name: 'Boundary Agent',
        instructions: 'Base instructions.',
        tools: ['files'],
        files: { 'index.mjs': toolSrc },
        customPlugins: [{ name: '$bundle', phase: 'agent', config: {} }],
      },
    }, exec)
    await service.execute({ action: 'install', experimentId: created.experimentId, versionId: 'v1' }, exec)
    const baseEval = await service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: 'v1' }, exec)

    // 1. evaluate omits raw Target output text (prevents leaking passing gold answers)
    assert.equal(baseEval.attempt.candidate[0].run.output, undefined)
    assert.equal(baseEval.attempt.candidate[0].run.outputSummary.omittedFromEvaluateReceipt, true)
    assert.equal(JSON.stringify(baseEval).includes(SECRET_TOKEN), false, 'evaluate receipt must not dump passing raw output containing private check token')
    // Persisted store retains full output for diagnose / human UI
    assert.ok(service.store.get(created.experimentId).baseline.candidate[0].run.output[0].text.includes(SECRET_TOKEN))
    // Domain tool zero coverage warning fires because $bundle was mounted but only `read` ran
    assert.equal(baseEval.attempt.domainToolCoverage.zeroDomainCoverage, true)
    assert.match(baseEval.next, /ZERO mounted domain tools/i)

    // 2. Critic block #1: deterministic fixed categories + controller-verified diff refs (zero Critic free text), e.status stays 'ready'!
    for (let round = 1; round <= 3; round++) {
      const staged = await service.execute({
        action: 'stage',
        experimentId: created.experimentId,
        instructionsPatch: { oldString: 'Base instructions.', newString: `Base instructions. Edit ${round}.` },
        proposal: { hypothesis: `H${round}`, changeSummary: `C${round}`, expectedEffect: `E${round}` },
      }, exec)
      await service.execute({ action: 'install', experimentId: created.experimentId, versionId: staged.version.id }, exec)
      const evalRes = await service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: staged.version.id }, exec)
      assert.equal(evalRes.status, 'ready', 'Healthy accepted v1 must NOT flip experiment status to attention-required on Critic block')
      assert.deepEqual(evalRes.critic.violationCategories, ['benchmark-literal-priming', 'undeclared-unrelated-edit'])
      assert.equal(evalRes.critic.publicFeedback.includes(SECRET_TOKEN), false, 'Private check token must never cross Critic publicFeedback')
      assert.equal(evalRes.critic.publicFeedback.includes('section 5'), false, 'Critic free-form prose must never cross publicFeedback')
      assert.ok(Array.isArray(evalRes.critic.verifiedDiffRefs) && evalRes.critic.verifiedDiffRefs.some(r => r.field === 'instructions' && r.line === 1))
      assert.ok(evalRes.critic.publicFeedback.includes('[benchmark-literal-priming]'))
      if (round < 3) assert.equal(evalRes.stopReason, 'candidate-review-blocked')
      else assert.equal(evalRes.stopReason, 'candidate-review-blocked-limit')
    }
    assert.equal(criticCalls, 3)

    // 3. Consecutive review-block limit stops further infinite retries even when maxRounds is null!
    await assert.rejects(
      () => service.execute({
        action: 'stage',
        experimentId: created.experimentId,
        instructionsPatch: { oldString: 'Base instructions.', newString: 'Base instructions. Edit 4.' },
        proposal: { hypothesis: 'H4', changeSummary: 'C4', expectedEffect: 'E4' },
      }, exec),
      /bounded experiment has stopped/i,
    )

    // Verify publicExperiment retains sanitized publicFeedback without private Critic reason
    const pub = publicExperiment(service.store.get(created.experimentId))
    assert.equal(JSON.stringify(pub).includes('Private critic explanation'), false)
    assert.deepEqual(pub.versions[1].critic.violationCategories, ['benchmark-literal-priming', 'undeclared-unrelated-edit'])
    assert.equal(checkCohortDomainToolCoverage({ mcps: [{ entryId: 'mcp:a/b/c' }] }, [{ run: { toolCalls: [{ name: 'mcp__x__c' }] } }]).zeroDomainCoverage, false)
    assert.ok(CRITIC_VIOLATION_CATEGORIES.includes('benchmark-literal-priming'))
    assert.equal(sanitizeCriticPublicFeedback({ contract }, { allowed: true }).publicFeedback, null)
    assert.equal(publicAttempt(null), null)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('5. Validation pool replays non-overlapping train/valid tasks (0 LLM evaluator calls), blocks test/held-out paths, respects live-API capability, and supports controlled public-DB grounding', async () => {
  // 5a. Built-in validation pool loads & passes RSI v3 schema checks
  const loaded = loadValidationPools({ builtinPath: BUILTIN_VALIDATION_POOL_PATH })
  assert.ok(loaded.entries.length >= 4)
  assert.ok(loaded.entries.every(e => e.split === 'valid'))

  // 5b. Forbidden test/held-out filenames and splits are strictly rejected
  assert.equal(isForbiddenPoolPath('benchmarks/held-out-test.json'), true)
  assert.equal(isForbiddenPoolPath('data/private_eval.jsonl'), true)
  assert.equal(isForbiddenPoolPath('data/clinvar-valid.json'), false)
  assert.throws(
    () => loadValidationPools({ explicitPath: 'benchmarks/test-set.json', explicitBytes: Buffer.from('[]') }),
    /strictly rejected/i,
  )
  assert.throws(
    () => loadValidationPools({
      explicitPath: 'benchmarks/valid.json',
      explicitBytes: Buffer.from(JSON.stringify([{ id: 'bad', split: 'test', task: { id: 'x', input: 'x', outputFile: 'result.json', checks: [{ type: 'equals', value: 'a', role: 'quality' }], calibration: [{ output: 'a', valid: true, quality: 1 }, { output: 'b', valid: true, quality: 0 }] } }])),
    }),
    /disallowed split "test"/i,
  )

  // 5c. Live-API MCPH1 brief replays anonymous answer-free valid tasks; GJB2 brief auto-excludes GJB2; text-only agent skips live-API tasks
  const liveSpec = { tools: ['files', 'web'], mcps: [] }
  const mcph1Match = selectValidationPoolContract(loaded.entries, '给定一段匿名人类蛋白序列（MCPH1），确定官方 HGNC 基因名并实时查询 ClinVar 判断哪个错义突变最可能良性', { spec: liveSpec })
  assert.ok(mcph1Match)
  assert.equal(mcph1Match.receipt.kind, 'validation-pool-replay')
  assert.equal(mcph1Match.contract.tasks.length, 2)
  assert.ok(mcph1Match.contract.tasks.every(t => /^valid-protein-sequence-clinvar-[a-f0-9]{10}$/.test(t.id)), 'Anonymous tasks must use answer-free deterministic hash IDs')
  assert.equal(JSON.stringify(mcph1Match.contract.tasks.map(t => t.id)).toLowerCase().includes('gjb2'), false)
  assert.equal(JSON.stringify(mcph1Match.contract.tasks.map(t => t.id)).toLowerCase().includes('tp53'), false)

  const gjb2Match = selectValidationPoolContract(loaded.entries, '查询 GJB2 匿名蛋白序列和 ClinVar 错义变异良性判断', { spec: liveSpec })
  assert.ok(gjb2Match)
  assert.equal(gjb2Match.receipt.excludedOverlapCount, 1)
  assert.equal(gjb2Match.contract.tasks.length, 1)
  assert.equal(gjb2Match.contract.tasks[0].id.toLowerCase().includes('tp53'), false)

  const textOnlySpec = { tools: [] }
  const textOnlyClinvar = selectValidationPoolContract(loaded.entries, 'Evaluate protein sequence to ClinVar benign variant verification', { spec: textOnlySpec })
  assert.equal(textOnlyClinvar, null, 'Pure text-only agent must not receive requiresLiveApis validation pool tasks')

  // 5d. Integration into CreatorService: zero LLM design calls on live-API ClinVar optimize, plus controlled public-DB grounding
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-pool-service-'))
  try {
    let reviewerCalls = 0
    const { ctx, runtime } = makeMockHarness({
      root: tmp,
      onRun: async opts => {
        if (opts.presetId === REVIEWER_ID) reviewerCalls++
        return { text: '{}' }
      },
    })
    const mockFetch = async url => {
      const s = String(url)
      if (s.includes('rest.uniprot.org/uniprotkb/P00439.json')) {
        const seq = 'M' + 'A'.repeat(450)
        // Put V at pos 245 (index 244), R at pos 158 (157), R at pos 261 (260), R at pos 408 (407)
        const chars = seq.split('')
        chars[244] = 'V'; chars[157] = 'R'; chars[260] = 'R'; chars[407] = 'R'
        return { ok: true, status: 200, json: async () => ({ sequence: { value: chars.join('') } }) }
      }
      if (s.includes('esearch.fcgi') && s.includes('benign')) {
        return { ok: true, status: 200, json: async () => ({ esearchresult: { idlist: ['1001'] } }) }
      }
      if (s.includes('esearch.fcgi') && s.includes('pathogenic')) {
        return { ok: true, status: 200, json: async () => ({ esearchresult: { idlist: ['2001', '2002', '2003'] } }) }
      }
      if (s.includes('esummary.fcgi') && s.includes('1001')) {
        return { ok: true, status: 200, json: async () => ({ result: { '1001': { accession: 'VCV000001001', title: 'NM_000277.3(PAH):c.735G>A (p.Val245Ala)', germline_classification: { description: 'Benign', review_status: 'reviewed by expert panel' } } } }) }
      }
      if (s.includes('esummary.fcgi') && s.includes('2001')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: {
              '2001': { accession: 'VCV000002001', title: 'NM_000277.3(PAH):c.473G>A (p.Arg158Gln)', germline_classification: { description: 'Pathogenic', review_status: 'reviewed by expert panel' } },
              '2002': { accession: 'VCV000002002', title: 'NM_000277.3(PAH):c.782G>A (p.Arg261Gln)', germline_classification: { description: 'Pathogenic', review_status: 'reviewed by expert panel' } },
              '2003': { accession: 'VCV000002003', title: 'NM_000277.3(PAH):c.1222C>T (p.Arg408Trp)', germline_classification: { description: 'Pathogenic', review_status: 'reviewed by expert panel' } },
            },
          }),
        }
      }
      throw new Error(`Unexpected fetch URL: ${s}`)
    }
    const service = new CreatorService(ctx, { root: tmp, selfName: 'sagemed-harness', runtime, parseYaml: async t => JSON.parse(t), publicGrounderFetch: mockFetch })
    const exec = { agent: { session: { id: 'sess-pool' } } }

    // Inspect exposes validationPool summary with zero gold leakage
    const nav = await service.execute({ action: 'inspect' }, exec)
    assert.ok(nav.validationPool.availableTasks >= 4)
    assert.deepEqual(nav.validationPool.splits, ['valid'])
    assert.equal(JSON.stringify(nav.validationPool).includes('44762'), false)

    // Auto mode replays GJB2 + TP53 from validation pool with ZERO Reviewer LLM calls
    const poolExp = await service.execute({
      action: 'create',
      mode: 'optimize',
      requestId: 'pool-auto-01',
      evaluationBrief: '匿名人类蛋白序列确定官方 HGNC 基因并实时查询 ClinVar 判断最可能良性错义突变',
      spec: { name: 'ClinVar Agent', instructions: 'Use live tools.', tools: ['files', 'web'] },
    }, exec)
    assert.equal(reviewerCalls, 0, 'Validation pool replay must incur zero blind Evaluator LLM calls')
    assert.equal(poolExp.contractSource.kind, 'validation-pool-replay')
    assert.equal(poolExp.contract.tasks.length, 2)

    // Explicit web-grounded mode fetches live authoritative PAH record from allowlisted UniProt + ClinVar APIs
    const webExp = await service.execute({
      action: 'create',
      mode: 'optimize',
      requestId: 'web-ground-01',
      evaluationSource: 'web-grounded',
      evaluationBrief: '匿名人类蛋白序列确定官方 HGNC 基因并实时查询 ClinVar 判断最可能良性错义突变',
      spec: { name: 'ClinVar Web Grounded', instructions: 'Use live tools.', tools: ['files', 'web'] },
    }, exec)
    assert.equal(reviewerCalls, 0)
    assert.equal(webExp.contractSource.kind, 'web-grounded-public-db')
    const grounded=service.store.get(webExp.experimentId).contract.tasks[0]
    assert.equal(grounded.toolEvidence.requiredRecords.length,4)
    assert.equal(grounded.checks.filter(c=>c.path.startsWith('/candidates/')).length,12)
    assert.ok(grounded.calibration[2].quality<1)
    assert.match(webExp.contract.tasks[0].id, /^web-grounded-clinvar-[a-f0-9]{10}$/)
    assert.equal(webExp.contract.tasks[0].id.toLowerCase().includes('pah'), false)

    // Standalone grounder excludes PAH if PAH is in the user's live prompt
    const groundedSkip = await groundPublicBenchmarkFromBrief('Query PAH protein sequence and ClinVar variants', { fetchFn: mockFetch })
    assert.equal(groundedSkip, null, 'Mock fetch has no other genes after PAH is excluded')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('6. CREATOR_PROMPT stays slim (<10KB), enforces role boundaries, user language matching, parallel jobs, instructionsPatch, and task vs RSI routing', () => {
  assert.ok(Buffer.byteLength(CREATOR_PROMPT, 'utf8') < 10000, `CREATOR_PROMPT too large: ${Buffer.byteLength(CREATOR_PROMPT, 'utf8')} bytes`)
  assert.match(CREATOR_PROMPT, /单题就地精修/)
  assert.match(CREATOR_PROMPT, /validationPoolPath/)
  assert.match(CREATOR_PROMPT, /严禁在 run_task 之前替智能体/)
  assert.doesNotMatch(CREATOR_PROMPT, /pwsh|Start-Sleep/)
  assert.doesNotMatch(CREATOR_PROMPT,/autoDiagnosis|instructionsPatch/)
  const install=mode=>modelReceipt({action:'install',experimentId:'test'},{
    mode,id:'v1',application:'temporary',preflight:{status:'passed'}
  }).next
  assert.match(install('optimize'),/autoDiagnosis/)
  assert.match(install('optimize'),/instructionsPatch/)
  assert.doesNotMatch(install('build'),/evaluate|autoDiagnosis|instructionsPatch/)
  assert.match(CREATOR_PROMPT,/普通任务直接交付/)
  assert.match(CREATOR_PROMPT,/保存条件只约束后续保存/)
  assert.match(CREATOR_PROMPT, /全程语言跟随用户/)
})

test('only compatible output channels can be selected for a new comparison',()=>{
  const task={id:'sum',input:'Return the total',files:{},outputFile:null,
    checks:[{type:'equals',value:'8',role:'quality'}],calibration:[{output:'8',valid:true,quality:1},{output:'7',valid:true,quality:0}]}
  const entries=loadValidationPools({builtinPath:null,explicitPath:'valid.json',explicitBytes:Buffer.from(JSON.stringify(
    [task,{...task,id:'write',outputFile:'report.txt'}].map(row=>({id:row.id,task:row,split:'valid',domain:'counting',tags:['total','counting']}))
  ))}).entries
  const select=allowFileOutput=>selectValidationPoolContract(entries,'total counting',{allowFileOutput})
  assert.equal(select(true).contract.tasks.length,2)
  assert.deepEqual(select(false).contract.tasks.map(t=>t.outputFile),[null])
  assert.equal(select(true).contract.tasks.length,2)
  const messageOnly=designPrompt('total counting',{},false)
  assert.match(messageOnly,/outputFile:null/)
  assert.doesNotMatch(messageOnly,/prefer an explicit independent outputFile/)
})

test('Record evidence requires all selected records, including when one API call returns a batch',async()=>{
  const entries=loadValidationPools({builtinPath:BUILTIN_VALIDATION_POOL_PATH}).entries
  const {contract}=selectValidationPoolContract(entries,'HGNC protein sequence ClinVar variants',{spec:{tools:['web']}})
  assert.equal(contract.tasks.length,2)
  for (const task of contract.tasks) {
    const answer=JSON.parse(task.calibration[0].output)
    const score=()=>scoreText(task,JSON.stringify(answer),contract.evaluation).quality
    assert.equal(score(),1)
    delete answer.candidates.D.classification
    assert.ok(score()<1)
    delete answer.candidates
    assert.ok(score()<0.5)
    const ids=task.toolEvidence.requiredRecords
    const batch=keys=>({result:{uids:keys,...Object.fromEntries(keys.map(uid=>[uid,{uid}]))}})
    const url='https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=clinvar&id='+ids.join(',')
    const envelope=json=>({ok:true,status:200,truncated:false,finalUrl:url,json})
    const run=(bodies,name='med_http_query')=>evaluateCellToolEvidence({task,contract:{capabilityBindings:{web:true}},
      run:{toolCalls:bodies.map((body,i)=>({callId:'c'+i,name,status:'completed',settled:true,isError:false,
        privateEvidence:{argumentsText:JSON.stringify(ids),resultText:typeof body==='string'?body:JSON.stringify(body)}}))}})
    assert.equal(run([envelope(batch(ids))]).passed,true)
    assert.equal(run(ids.map(uid=>envelope(batch([uid])))).passed,true)
    const missing=batch(ids)
    missing.result[ids[0]]={uid:ids[0],error:'unavailable'}
    for (const invalid of [batch([ids[0],ids[0]]),batch(ids.slice(1)),missing,
      {result:{uids:ids}}, {result:{related:batch(ids)}}, {error:'invalid',...batch(ids)}]) {
      assert.ok(run([envelope(invalid)]).reasons.includes('incomplete-record-coverage'))
    }
    for (const bad of [{ok:false},{truncated:true},{status:403},{finalUrl:url.replace('clinvar','pubmed')}]) {
      assert.equal(run([{...envelope(batch(ids)),...bad}]).passed,false)
    }
    const accessions=ids.map(id=>'VCV'+id.padStart(9,'0'))
    const xml='<VariationArchiveSet>'+accessions.map(a=>'<VariationArchive Accession="'+a+'" Version="2"/>').join('')+'</VariationArchiveSet>'
    const response=async text=>executeMedHttpQuery({url,maxBytes:1024},{},{
      lookup:async()=>[{address:'93.184.216.34',family:4}],fetch:async()=>new Response(text,{status:200})})
    assert.equal(run([await response(xml)]).passed,true)
    assert.equal(run(accessions.map(a=>'ClinVar record '+a+'.2'),'web_fetch').passed,true)
    assert.equal(run(accessions.map(a=>'https://example.org/?query='+a),'web_fetch').passed,false)
    assert.equal(run([{records:ids.map(id=>({id}))}],'web_fetch').passed,false)
    const partial=await response(JSON.stringify(batch(ids))+' '.repeat(1100))
    assert.equal(partial.truncated,true)
    assert.ok(!Object.hasOwn(partial,'json'))
    assert.equal(run([partial]).passed,false)
  }
})

test('Rubric credit requires evidence from the actual output',()=>{
  const review={criteria:[{id:'trace',role:'quality',description:'Cite the source'}]}
  const judge=(passed,evidence)=>parseRubric(JSON.stringify({criteria:[{id:'trace',passed,reason:'Test',evidence}]}),review,'Source A')
  assert.throws(()=>judge(true,[]),/quote/)
  assert.throws(()=>judge(true,['invented']),/quote/)
  assert.equal(judge(true,['Source A']).quality,1)
  assert.equal(judge(false,[]).quality,0)
})

test('Workbench reuses sourced checks without dispatching an evaluator or converting checks into gates',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sagemed-coverage-'))
  try {
    let calls=0
    const {ctx,runtime}=makeMockHarness({root,onRun:async()=>{calls++;throw new Error('unexpected reviewer')}})
    const service=new CreatorService(ctx,{root,runtime,parseYaml:async t=>JSON.parse(t),publicGrounderFetch:null})
    const design=()=>service.designEvaluation({id:'v1',bundle:{digest:'test',spec:{tools:['web']}}},
      {evaluationSource:'pool',requestId:'coverage',evaluationBrief:'HGNC protein sequence ClinVar variants with traceability'},
      {agent:{session:{id:'coverage'}},optimizationPolicy:{source:'workbench'},optimizationPreferences:{maxRounds:1}})
    const first=await design()
    assert.equal(first.status,'prepared')
    assert.equal(first.contract.evaluation.mode,'checks')
    assert.ok(first.contract.tasks.every(t=>t.checks.every(c=>c.role==='quality')&&t.toolEvidence.requiredRecords.length===4))
    assert.equal((await design()).contractDigest,first.contractDigest)
    assert.equal(calls,0)
  } finally {await fs.rm(root,{force:true,recursive:true})}
})

test('Only valid candidates can win. Restored validity is a gain even when the score barely changes',()=>{
  const ev={protocol:'rsi-v3',qualityFloor:null,minGain:0.01,acceptancePolicy:'quality-first'}
  const score=(valid,quality,tokens=300,values=[quality,quality])=>({
    valid,quality,tokens,complete:true,modelFingerprint:'m',cohortDigest:'same',elapsedMs:100,
    evidence:{required:true,passed:true},repetitionQuality:values.map((quality,repetition)=>({quality,repetition}))
  })
  const parent=score(false,1)
  assert.equal(decide(parent,score(true,1),ev).accepted,true)
  assert.equal(decide(score(false,0.995),score(true,1),ev).accepted,true)
  assert.equal(decide(score(true,0.995),score(true,1),ev).outcome,'inconclusive')
  for(const candidate of [score(false,1,200),{...score(false,1),elapsedMs:10},score(true,0.9),
    {...score(true,1),evidence:{required:true,passed:false}}]){
    assert.equal(decide(parent,candidate,ev).accepted,false)
  }
  assert.equal(decide(score(false,0.5),score(false,1,100),ev).accepted,false)
  assert.equal(decide(score(false,0.5),score(true,0.6),{...ev,qualityFloor:0.9}).accepted,false)
  assert.equal(decide(score(false,0.5),score(true,0.5,300,[0.6,0.4]),ev).outcome,'inconclusive')
})

test('Only evidence of an issue triggers automatic diagnosis. Repeats are compared within a run',()=>{
  const call={name:'query',status:'completed',privateEvidence:{argumentsText:'{"id":1}'}}
  const run=(calls,summary={},zero=false)=>needsDiagnosis({candidateSummary:{valid:true,quality:1,...summary},
    candidate:[{run:{toolCalls:calls}},{run:{toolCalls:calls}}],domainToolCoverage:{zeroDomainCoverage:zero}})
  assert.equal(run([call]),false)
  assert.equal(run([call,call]),true)
  assert.equal(run([call,{...call,privateEvidence:{argumentsText:'{"id":2}'}}]),false)
  assert.equal(run([{...call,status:'failed'}]),true)
  assert.equal(run([{...call,observation:{connectionStatus:'failed'}}]),true)
  assert.equal(run([call],{},true),true)
  for(const s of [{valid:false},{quality:0.99},{evidence:{passed:false}}]) assert.equal(run([call],s),true)
})

test('Public diagnosis preserves the decision and marks duplicate native requests without exposing payloads',()=>{
  const request=JSON.stringify({query:'private-marker'})
  const attempt={id:'baseline',followUp:{action:'no-proposal',requestId:'r',secret:'private-marker'},
    candidate:[{taskId:'t',run:{toolCalls:[request,request,undefined,undefined,request.padEnd(4096),request.padEnd(4096)]
      .map(argumentsText=>({name:'tool',privateEvidence:{argumentsText}}))}}]}
  assert.deepEqual(publicAttempt(attempt).followUp,{action:'no-proposal',requestId:'r'})
  const {input}=trajectoryInput({contract:{tasks:[{id:'t',input:'test'}]}},attempt)
  const calls=input.cells[0].calls
  assert.equal(calls[1].duplicateOf,calls[0].ref)
  assert.ok(calls.slice(2).every(c=>c.duplicateOf===null))
  assert.ok(calls.every(c=>c.argumentDigest===null))
  assert.doesNotMatch(JSON.stringify(input),/private-marker/)
})
