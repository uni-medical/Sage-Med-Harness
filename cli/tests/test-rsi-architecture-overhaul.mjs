import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createBundle, normalizeSpec } from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import { CREATOR_PROMPT, creatorPresets } from '../../integrations/shusheng-qingnang/lib/creator/preset.js'
import { CreatorService } from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import { createInstallationJobs } from '../../integrations/shusheng-qingnang/lib/creator/installation-jobs.js'
import {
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
        const hooks = spec.run()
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
    assert.ok(outcomes.every(o => typeof o.output === 'string' && o.detail.includes('operationId=')))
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

    // 2. Critic block #1: actionable categories + sanitized publicFeedback (redacting SECRET_TOKEN), e.status stays 'ready'!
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
      assert.equal(evalRes.critic.publicFeedback.includes(SECRET_TOKEN), false, 'Private check token must be redacted from Critic publicFeedback')
      assert.ok(evalRes.critic.publicFeedback.includes('[redacted-benchmark-token]'))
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

  // 5c. Live-API MCPH1 brief replays GJB2 + TP53 valid tasks; GJB2 brief auto-excludes GJB2; text-only agent skips live-API tasks
  const liveSpec = { tools: ['files', 'web'], mcps: [] }
  const mcph1Match = selectValidationPoolContract(loaded.entries, '给定一段匿名人类蛋白序列（MCPH1），确定官方 HGNC 基因名并实时查询 ClinVar 判断哪个错义突变最可能良性', { spec: liveSpec })
  assert.ok(mcph1Match)
  assert.equal(mcph1Match.receipt.kind, 'validation-pool-replay')
  assert.deepEqual(mcph1Match.contract.tasks.map(t => t.id).sort(), ['valid-seq-clinvar-gjb2-01', 'valid-seq-clinvar-tp53-01'])

  const gjb2Match = selectValidationPoolContract(loaded.entries, '查询 GJB2 匿名蛋白序列和 ClinVar 错义变异良性判断', { spec: liveSpec })
  assert.ok(gjb2Match)
  assert.equal(gjb2Match.receipt.excludedOverlapCount, 1)
  assert.deepEqual(gjb2Match.contract.tasks.map(t => t.id), ['valid-seq-clinvar-tp53-01'])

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
    assert.equal(webExp.contract.tasks[0].id, 'web-grounded-clinvar-pah')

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
  assert.match(CREATOR_PROMPT, /严禁在 run_task 之前用 pwsh/)
  assert.match(CREATOR_PROMPT, /Start-Sleep/)
  assert.match(CREATOR_PROMPT, /instructionsPatch/)
  assert.match(CREATOR_PROMPT, /全程语言跟随用户/)
})
