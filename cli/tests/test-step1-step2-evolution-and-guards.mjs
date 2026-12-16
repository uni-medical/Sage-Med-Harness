import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {test} from 'node:test'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import {createBundle, verifyBundle} from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import {connectSelectedMcp} from '../../integrations/shusheng-qingnang/lib/creator/mcp-selection-runtime.js'
import {createLazyMcpRuntime} from '../../integrations/shusheng-qingnang/lib/creator/mcp-lazy-runtime.js'
import {createSearchPages, discoveryView} from '../../integrations/shusheng-qingnang/lib/creator/discovery-view.js'
import {CREATOR_PROMPT} from '../../integrations/shusheng-qingnang/lib/creator/preset.js'
import {REVIEWER_ID} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import {comparisonModelFingerprint, createNativeRuntime} from '../../integrations/shusheng-qingnang/lib/creator/native-runtime.js'
import {experimentUsage, publicExperiment} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import {parseRubric} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-v3.js'
import {assertSourceContract} from '../../integrations/shusheng-qingnang/lib/creator/source-contract.js'
import {TOOL_GUARD_MODULE} from '../../integrations/shusheng-qingnang/lib/creator/tool-guard-template.js'
import {projectCreatorReceiptForModel} from '../../integrations/shusheng-qingnang/lib/creator/tools.js'

const SCHEMA_VALIDATORS = {
  assertObjectJsonSchema: () => {},
  assertSupportedJsonSchema: () => {},
  validateJsonSchemaValue: () => [],
}

function createMockHarness(workspaceRoot, handler) {
  const installedPresets = new Map()
  const observedRuns = []
  const modelConfig = {provider: 'mock-provider', model: 'mock-model', maxTokens: 256000}
  const fp = comparisonModelFingerprint(modelConfig)
  const snapshot = {
    schemaVersion: 1,
    instanceId: 'inst-1',
    environmentRevision: 1,
    config: modelConfig,
    fingerprint: fp,
  }
  const ctx = {
    approval: {
      request: async () => 'allowed-once',
    },
    agentPresets: {
      list: async () => [...installedPresets.keys()].map(id => ({id, broken: false})),
      readDocument: async presetId => installedPresets.has(presetId) ? {content: installedPresets.get(presetId)} : null,
    },
  }
  const runtime = {
    capabilities: () => ({available: true, missing: {}}),
    executionWorkspace: async () => workspaceRoot,
    freezeModel: async () => snapshot,
    withOutputLimit: async (s, maxTokens) => ({
      ...s,
      config: {...s.config, maxTokens},
    }),
    installBundle: async ({target}) => {
      const patch = JSON.parse(fs.readFileSync(path.join(target, 'cordis.patch.yml'), 'utf8'))
      const preset = patch[0].insert.find(r => r.name === '@deepseek-ai/dsh-agent-preset')
      installedPresets.set(preset.config.id, JSON.stringify(preset.config.plugins))
      return {changed: true, application: 'applied'}
    },
    preflight: async () => ({
      childId: 'child-preflight',
      status: 'preflight-completed',
      output: [],
      usage: {totalTokens: 0, complete: true},
      modelFingerprint: fp,
      requestFingerprint: fp,
      toolCalls: [],
      elapsedMs: 10,
      evidence: {
        preflight: {reached: true, modelDispatched: false, tools: []},
        modelVerified: true,
        toolSetFrozen: true,
      },
    }),
    run: async opts => {
      observedRuns.push({
        presetId: opts.presetId,
        label: opts.label,
        timeoutMs: opts.timeoutMs,
        readOnlyReview: opts.readOnlyReview,
        maxTokens: opts.modelSnapshot?.config?.maxTokens,
        budget: opts.runtime?.budget,
        prompt: opts.prompt,
      })
      return await handler(opts, opts.modelSnapshot ?? snapshot)
    },
    ownsAgent: () => false,
  }
  const exec = {
    callId: 'call-1',
    signal: new AbortController().signal,
    agent: {id: 'agent-parent', session: {id: 'sess-owner'}},
  }
  return {ctx, runtime, exec, observedRuns, baseSnapshot: snapshot}
}

test('RSI causal timeout attribution, frozen-prompt P0 invariance, AB/BA stationarity gate, scratch-file non-hijack, and full retry ledger', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-rsi-step1-'))
  try {
    let criticCalls = 0
    const criticPrompts = []
    let diagnoseCalls = 0
    let v1TargetCalls = 0
    let v2TargetCalls = 0
    const {ctx, runtime, exec, observedRuns} = createMockHarness(tmp, async (opts, snapshot) => {
      if (opts.presetId === REVIEWER_ID) {
        if (opts.label === 'Independent trajectory diagnosis') {
          diagnoseCalls++
          if (diagnoseCalls === 1) {
            return {
              childId: 'diag-transport-err',
              status: 'error',
              output: [],
              usage: {requests: 1, totalTokens: 100, complete: false},
              modelFingerprint: comparisonModelFingerprint(snapshot.config),
              requestFingerprint: snapshot.fingerprint,
              toolCalls: [],
              elapsedMs: 120,
              evidence: {modelVerified: true, toolSetFrozen: true},
            }
          }
          const refMatch = opts.prompt.match(/"ref":"(cell:candidate:0:0)"/)
          const cellRef = refMatch ? refMatch[1] : 'attempt:run'
          return {
            childId: 'diag-ok',
            status: 'completed',
            output: [{type: 'text', text: JSON.stringify({
              summary: 'Baseline timed out endogenously without writing deliverable.',
              findings: [{kind: 'failure', layer: 'agent', observation: 'Trial timed out at 0 quality.', cause: 'Slow unguarded loop.', evidenceRefs: [cellRef]}],
              proposal: {
                intervention: 'instructions',
                hypothesis: 'Compute directly and write result.json.',
                changeSummary: 'Update instructions to write result.json immediately.',
                expectedEffect: 'Completes within budget with accurate JSON.',
                verification: 'Contemporary paired RSI v3 evaluation.',
                evidenceRefs: [cellRef],
              },
              limitations: ['Synthetic test fixture.'],
            })}],
            usage: {requests: 1, totalTokens: 250, complete: true},
            modelFingerprint: comparisonModelFingerprint(snapshot.config),
            requestFingerprint: snapshot.fingerprint,
            toolCalls: [],
            elapsedMs: 300,
            evidence: {modelVerified: true, toolSetFrozen: true},
          }
        }
        if (opts.label === 'Independent candidate Critic') {
          criticCalls++
          criticPrompts.push(opts.prompt)
          if (criticCalls === 1) {
            return {
              childId: 'critic-malformed-json',
              status: 'completed',
              output: [{type: 'text', text: '{"allowed":true,"reason":"truncated without closing brace'}],
              usage: {requests: 1, totalTokens: 110, complete: true},
              modelFingerprint: comparisonModelFingerprint(snapshot.config),
              requestFingerprint: snapshot.fingerprint,
              toolCalls: [],
              elapsedMs: 100,
              evidence: {modelVerified: true, toolSetFrozen: true},
            }
          }
          return {
            childId: 'critic-ok',
            status: 'completed',
            output: [{type: 'text', text: '```json\n{"allowed":true,"reason":"Valid bounded instruction fix","issues":[]}\n```'}],
            usage: {requests: 1, totalTokens: 180, complete: true},
            modelFingerprint: comparisonModelFingerprint(snapshot.config),
            requestFingerprint: snapshot.fingerprint,
            toolCalls: [],
            elapsedMs: 120,
            evidence: {modelVerified: true, toolSetFrozen: true},
          }
        }
      }

      const isV1 = opts.presetId.endsWith(':v1')
      if (isV1) {
        v1TargetCalls++
        return {
          childId: `target-v1-timeout-${v1TargetCalls}`,
          status: 'timed-out',
          output: [{type: 'text', text: 'Still hanging on endogenous agent loop...'}],
          usage: {requests: 1, totalTokens: 400, complete: false},
          modelFingerprint: comparisonModelFingerprint(snapshot.config),
          requestFingerprint: snapshot.fingerprint,
          toolCalls: [],
          elapsedMs: 15000,
          // Endogenous timeout: modelVerified === true and providerFailure === null!
          evidence: {modelVerified: true, toolSetFrozen: true, providerFailure: null},
        }
      }
      v2TargetCalls++
      // Write a scratch debug.json AND canonical result.json to ensure debug.json is never hijacked,
      // and on repetition 1 omit result.json while writing debug.json + valid fenced JSON in final message!
      fs.writeFileSync(path.join(opts.cwd, 'debug.json'), JSON.stringify({scratch: true, wrong: 999}), 'utf8')
      if (v2TargetCalls === 1) {
        fs.writeFileSync(path.join(opts.cwd, 'result.json'), JSON.stringify({hr_pooled: 0.72}), 'utf8')
      }
      return {
        childId: `target-v2-ok-${v2TargetCalls}`,
        status: 'completed',
        output: [{type: 'text', text: '计算完毕：\n```json\n{"hr_pooled": 0.72}\n```\n说明：debug.json 为中间调试日志。'}],
        usage: {requests: 1, totalTokens: 320, complete: true},
        modelFingerprint: comparisonModelFingerprint(snapshot.config),
        requestFingerprint: snapshot.fingerprint,
        toolCalls: [],
        elapsedMs: 1500,
        evidence: {modelVerified: true, toolSetFrozen: true},
      }
    })

    const service = new CreatorService(ctx, {root: path.join(tmp, 'store'), selfName: 'sagemed-harness', runtime, schemaValidators: SCHEMA_VALIDATORS})
    const contract = {
      name: 'SGLT2i Pooled HR Benchmark',
      timeoutMs: 15000,
      maxRounds: 3,
      patience: 2,
      tasks: [
        {
          id: 'sglt2-hr',
          input: 'Compute pooled HR.',
          files: {},
          checks: [{type: 'json-number', path: '/hr_pooled', value: 0.72, absoluteTolerance: 0.01, role: 'quality'}],
          calibration: [
            {output: '{"hr_pooled":0.72}', valid: true, quality: 1},
            {output: '{"hr_pooled":0.95}', valid: true, quality: 0},
          ],
        },
      ],
      evaluation: {
        mode: 'checks',
        protocol: 'rsi-v3',
        repetitions: 2,
        acceptancePolicy: 'quality-first',
        qualityFloor: null,
        minGain: 0.01,
      },
    }

    const created = await service.execute({
      action: 'create',
      mode: 'optimize',
      contract,
      spec: {name: 'SGLT2i Meta Agent', instructions: 'v1 weak instructions', tools: []},
    }, exec)
    const expId = created.experimentId
    await service.execute({action: 'install', experimentId: expId, versionId: 'v1'}, exec)

    // 1. Endogenous timed-out baseline v1 -> quality: 0, complete: true, stopReason: 'baseline-needs-improvement'
    const baseEval = await service.execute({action: 'evaluate', experimentId: expId, versionId: 'v1'}, exec)
    assert.equal(baseEval.stopReason, 'baseline-needs-improvement')
    assert.equal(baseEval.attempt.candidateSummary.complete, true)
    assert.equal(baseEval.attempt.candidateSummary.quality, 0)
    assert.equal(v1TargetCalls, 2)

    // 2. Diagnose baseline (examiner has timeoutMs: null, bounded schema-derived maxTokens, maxModelCalls: 2)
    const diag = await service.execute({
      action: 'diagnose',
      experimentId: expId,
      attemptId: baseEval.attempt.id,
      requestId: 'diag-req-1',
    }, exec)
    assert.equal(diag.status, 'completed')
    assert.equal(diagnoseCalls, 2)
    const reviewerRuns = observedRuns.filter(r => r.readOnlyReview === true)
    assert.ok(reviewerRuns.every(r => r.timeoutMs === null), 'Examiners must have NO hardcoded wall-clock timeout')
    assert.ok(reviewerRuns.every(r => Number.isSafeInteger(r.maxTokens) && r.maxTokens <= 32768), 'Examiners must carry schema-derived maxTokens bound')
    assert.ok(reviewerRuns.every(r => r.budget?.maxModelCalls === 2), 'Examiners must bound internal retry amplification')

    // 3. Stage v2 & evaluate:
    //    - Critic syntax retry preserves EXACT frozen prompt P0 (no [FORMAT REPAIR] injection!)
    //    - Because baseline v1 had timed-out rows, stationarity gate forces contemporary AB/BA re-measurement!
    //    - Scratch file debug.json is NEVER hijacked when result.json is absent!
    const staged = await service.execute({
      action: 'stage',
      experimentId: expId,
      diagnosisId: diag.id,
      proposal: {
        hypothesis: 'Write result.json directly to avoid timeout.',
        changeSummary: 'Instruct v2 to output accurate HR JSON.',
        expectedEffect: 'Scores 1.0 across repetitions.',
      },
      spec: {name: 'SGLT2i Meta Agent', instructions: 'v2 strong instructions', tools: []},
    }, exec)
    await service.execute({action: 'install', experimentId: expId, versionId: staged.version.id}, exec)

    const pairedEval = await service.execute({action: 'evaluate', experimentId: expId, versionId: 'v2'}, exec)
    assert.equal(criticCalls, 2)
    assert.equal(criticPrompts[0], criticPrompts[1], 'Frozen-evaluator P0 invariance: retry prompt must be byte-identical!')
    assert.equal(criticPrompts[1].includes('[FORMAT REPAIR]'), false)
    assert.equal(pairedEval.attempt.reusedBaselineParent, undefined, 'Non-stationary timed-out baseline MUST NOT skip contemporary parent re-measurement!')
    assert.equal(v1TargetCalls, 4, 'Parent v1 must be re-measured contemporaneously across 2 repetitions')
    assert.equal(pairedEval.currentVersionId, 'v2')
    assert.equal(pairedEval.attempt.decision.accepted, true)
    assert.equal(pairedEval.attempt.candidateSummary.quality, 1)
    assert.equal(pairedEval.attempt.candidate[0].scoringSource?.path, 'result.json')
    assert.equal(pairedEval.attempt.candidate[1].scoringSource?.kind, 'final-message-json-block', 'Scratch debug.json must NOT hijack scoring!')
    // Token ledger: 2*400 (baseline v1) + 100 + 250 (diagnose) + 110 + 180 (critic) + 2*400 (paired v1) + 2*320 (paired v2) = 2880 tokens across 10 runs!
    assert.equal(pairedEval.usage.runs, 10)
    assert.equal(pairedEval.usage.knownTokens, 2880)
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Exogenous rate-limit/unverified timeout stays inconclusive, output-intervention on timed-out parent does not brick, and parseRubric semantic errors are nonRetryable', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-rsi-causal-'))
  try {
    // 1. parseRubric syntax vs semantic nonRetryable distinction
    const evalSpec = {criteria: [{id: 'c1', role: 'quality', description: 'Exact HR'}]}
    assert.throws(
      () => parseRubric('{"criteria":[{"id":"c1","passed":true', evalSpec, 'HR was 0.72'),
      err => err.nonRetryable !== true && /invalid JSON/i.test(err.message),
    )
    assert.throws(
      () => parseRubric('{"criteria":[{"id":"c1","passed":true,"reason":"ok","evidence":["hallucinated quote not in output"]}]}', evalSpec, 'HR was 0.72'),
      err => err.nonRetryable === true && /quote the actual output/i.test(err.message),
    )

    // 2. Exogenous providerFailure on timed-out Target -> inconclusive (not 0 score!)
    let mode = 'exogenous'
    const {ctx, runtime, exec} = createMockHarness(tmp, async (opts, snapshot) => {
      if (opts.presetId === REVIEWER_ID) {
        return {
          childId: 'critic-ok',
          status: 'completed',
          output: [{type: 'text', text: '{"allowed":true,"reason":"Output repair ok","issues":[]}'}],
          usage: {requests: 1, totalTokens: 90, complete: true},
          modelFingerprint: comparisonModelFingerprint(snapshot.config),
          requestFingerprint: snapshot.fingerprint,
          toolCalls: [],
          elapsedMs: 50,
          evidence: {modelVerified: true, toolSetFrozen: true},
        }
      }
      if (mode === 'exogenous') {
        return {
          childId: 'target-exogenous-timeout',
          status: 'timed-out',
          output: [],
          usage: {requests: 1, totalTokens: 0, complete: false},
          modelFingerprint: comparisonModelFingerprint(snapshot.config),
          requestFingerprint: snapshot.fingerprint,
          toolCalls: [],
          elapsedMs: 5000,
          evidence: {
            modelVerified: true,
            toolSetFrozen: true,
            providerFailure: {source: 'native-llm-stream', code: 'RATE_LIMIT'},
          },
        }
      }
      if (opts.presetId.endsWith(':v1')) {
        return {
          childId: 'target-endogenous-timeout',
          status: 'timed-out',
          output: [],
          usage: {requests: 1, totalTokens: 200, complete: true},
          modelFingerprint: comparisonModelFingerprint(snapshot.config),
          requestFingerprint: snapshot.fingerprint,
          toolCalls: [],
          elapsedMs: 5000,
          evidence: {modelVerified: true, toolSetFrozen: true, providerFailure: null},
        }
      }
      fs.writeFileSync(path.join(opts.cwd, 'deliverable.json'), JSON.stringify({val: 42}), 'utf8')
      return {
        childId: 'target-output-repaired',
        status: 'completed',
        output: [{type: 'text', text: '{"val":42}'}],
        usage: {requests: 1, totalTokens: 150, complete: true},
        modelFingerprint: comparisonModelFingerprint(snapshot.config),
        requestFingerprint: snapshot.fingerprint,
        toolCalls: [],
        elapsedMs: 400,
        evidence: {modelVerified: true, toolSetFrozen: true},
      }
    })

    const service = new CreatorService(ctx, {root: path.join(tmp, 'store'), selfName: 'sagemed-harness', runtime, schemaValidators: SCHEMA_VALIDATORS})
    const makeContract = name => ({
      name,
      timeoutMs: 5000,
      maxRounds: 3,
      patience: 1,
      tasks: [{
        id: 't1',
        input: 'Write deliverable.json',
        outputFile: 'deliverable.json',
        files: {},
        checks: [{type: 'json-number', path: '/val', value: 42, role: 'quality'}],
        calibration: [{output: '{"val":42}', valid: true, quality: 1}, {output: '{"val":0}', valid: true, quality: 0}],
      }],
      evaluation: {mode: 'checks', protocol: 'rsi-v3', repetitions: 2, acceptancePolicy: 'quality-first', qualityFloor: null, minGain: 0.01},
    })

    const exoCreated = await service.execute({action: 'create', mode: 'optimize', contract: makeContract('Exo Bench'), spec: {name: 'Exo Agent', instructions: 'v1', tools: []}}, exec)
    await service.execute({action: 'install', experimentId: exoCreated.experimentId, versionId: 'v1'}, exec)
    const exoEval = await service.execute({action: 'evaluate', experimentId: exoCreated.experimentId, versionId: 'v1'}, exec)
    assert.equal(exoEval.attempt.decision.outcome, 'inconclusive', 'Exogenous RATE_LIMIT timeout must NEVER be scored as endogenous quality=0')
    assert.equal(exoEval.attempt.candidateSummary.quality, null)
    assert.equal(exoEval.stopReason, 'model-rate-limited')

    // 3. Endogenous timeout with declared task.outputFile + intervention: 'output' repair MUST NOT brick into outcome-unknown!
    mode = 'endogenous'
    const outCreated = await service.execute({action: 'create', mode: 'optimize', contract: makeContract('Output Repair Bench'), spec: {name: 'Out Agent', instructions: 'v1', tools: []}}, exec)
    await service.execute({action: 'install', experimentId: outCreated.experimentId, versionId: 'v1'}, exec)
    const baseOutEval = await service.execute({action: 'evaluate', experimentId: outCreated.experimentId, versionId: 'v1'}, exec)
    assert.equal(baseOutEval.attempt.candidateSummary.quality, 0)
    const stagedRepair = await service.execute({
      action: 'stage',
      experimentId: outCreated.experimentId,
      intervention: 'output',
      repair: 'Write {"val":42} directly to deliverable.json.',
      proposal: {hypothesis: 'Direct output repair', changeSummary: 'Repair missing output artifact', expectedEffect: 'Valid deliverable.json'},
      spec: {name: 'Out Agent', instructions: 'v1', tools: []},
    }, exec)
    await service.execute({action: 'install', experimentId: outCreated.experimentId, versionId: stagedRepair.version.id}, exec)
    const repairedEval = await service.execute({action: 'evaluate', experimentId: outCreated.experimentId, versionId: 'v2'}, exec)
    assert.equal(repairedEval.attempt.decision.accepted, true)
    assert.equal(repairedEval.attempt.candidateSummary.quality, 1)
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Privacy whitelist redaction strips all 4 retry/history fields while experimentUsage sums disjoint token buckets, and fine-grained locks prevent CREATOR_BUSY across resources', async () => {
  const SECRET_GOLD = 'PRIVATE_GOLD_CALIBRATION_QUOTE_9941'
  const SECRET_RUBRIC = 'PRIVATE_RUBRIC_CRITERION_DESC_8823'
  const SECRET_CRITIC = 'PRIVATE_CRITIC_BENCHMARK_ECHO_7712'
  const SECRET_DIAG = 'PRIVATE_DIAGNOSIS_RAW_ERROR_6601'
  const rawExp = {
    id: 'exp-priv',
    name: 'Privacy Audit Exp',
    mode: 'optimize',
    contractDigest: 'd'.repeat(64),
    contract: {
      name: 'Privacy Audit Exp',
      maxRounds: 3,
      patience: 1,
      timeoutMs: null,
      paidServices: [],
      tasks: [{id: 't1', input: 'Public question', files: {}, outputFile: null}],
      evaluation: {
        mode: 'rubric',
        protocol: 'rsi-v3',
        repetitions: 2,
        qualityFloor: null,
        minGain: 0.01,
        acceptancePolicy: 'quality-first',
        rubric: SECRET_RUBRIC,
        criteria: [{id: 'c1', role: 'quality', description: SECRET_RUBRIC}],
        calibration: [{taskId: 't1', output: SECRET_GOLD, expected: [{id: 'c1', passed: true}]}],
      },
    },
    evaluationDesign: {
      id: 'design-1',
      modelFingerprint: 'fp',
      history: [{run: {usage: {complete: true, inputTokens: 20, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0}}, error: SECRET_RUBRIC}],
      retryRuns: [{output: SECRET_GOLD, usage: {complete: true, totalTokens: 40}}],
      run: {output: SECRET_GOLD, usage: {complete: true, totalTokens: 60}},
    },
    evaluatorCalibrationHistory: [{
      status: 'failed',
      rows: [{run: {output: SECRET_GOLD, usage: {complete: true, totalTokens: 50}}, retryRuns: [{output: SECRET_GOLD, usage: {complete: true, totalTokens: 30}}]}],
    }],
    evaluatorCalibration: {
      status: 'passed',
      binding: 'b1',
      rows: [{run: {output: SECRET_GOLD, usage: {complete: true, totalTokens: 70}}}],
    },
    versions: [{
      id: 'v2',
      criticHistory: [{status: 'failed', reason: SECRET_CRITIC, run: {output: SECRET_CRITIC, usage: {complete: true, totalTokens: 45}}}],
      critic: {status: 'passed', allowed: true, binding: 'cb', reason: SECRET_CRITIC, retryRuns: [{output: SECRET_CRITIC, usage: {complete: true, totalTokens: 35}}], run: {output: SECRET_CRITIC, usage: {complete: true, totalTokens: 55}}},
    }],
    baseline: {
      id: 'run-b',
      parent: [],
      candidate: [{
        taskId: 't1',
        run: {usage: {complete: true, totalTokens: 100}},
        reviewRetries: [{output: SECRET_RUBRIC, usage: {complete: true, totalTokens: 25}}],
        review: {output: SECRET_RUBRIC, usage: {complete: true, totalTokens: 35}},
        assessment: {valid: true, quality: 0.5, criteria: [{id: 'c1', description: SECRET_RUBRIC}]},
      }],
      diagnosisHistory: [{id: 'diag-old', error: SECRET_DIAG, run: {output: SECRET_DIAG, usage: {complete: true, totalTokens: 80}}}],
      diagnoses: [{id: 'diag-1', requestId: 'r1', attemptId: 'run-b', status: 'completed', scope: {taskId: null}, sourceDigest: 's', contractDigest: 'c', acceptedVersionId: null, result: {summary: 'public'}, retryRuns: [{output: SECRET_DIAG, usage: {complete: true, totalTokens: 20}}], run: {output: SECRET_DIAG, usage: {complete: true, totalTokens: 90}}, createdAt: 'now'}],
    },
    attempts: [],
  }

  const projectedJson = JSON.stringify(publicExperiment(rawExp))
  for (const secret of [SECRET_GOLD, SECRET_RUBRIC, SECRET_CRITIC, SECRET_DIAG]) {
    assert.equal(projectedJson.includes(secret), false, `Secret "${secret}" leaked through publicExperiment!`)
  }
  const usage = experimentUsage(rawExp)
  assert.equal(usage.complete, true)
  // 35 (disjoint design history) + 40 + 60 + 30 + 50 + 70 + 45 + 35 + 55 + 100 + 25 + 35 + 80 + 20 + 90 = 770
  assert.equal(usage.totalTokens, 770)

  // Fine-grained lock test: read-only / exp-A lock does NOT block UI rename on exp-B, while blocking conflicting exp-A lock!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-lock-'))
  try {
    const svc = new CreatorService({}, {root: tmp, runtime: {capabilities: () => ({missing: {}})}})
    const state = structuredClone(svc.store.state)
    state.agents['exp-b'] = {id: 'exp-b', name: 'Old B', presetId: 'p-b', version: 'v1', publishedAt: 'now'}
    state.experiments['exp-b'] = {id: 'exp-b', name: 'Old B', mode: 'build', ownerSessionId: 's2', status: 'ready', updatedAt: 'now', contract: {maxRounds: 2}, attempts: [], versions: []}
    svc.store.save(state)

    const releaseExpADiagnose = svc.acquireOperationLock('diagnose', {scopeKey: 'exp:exp-a', presetMode: 'none'})
    const releaseExpAEvalRead = svc.acquireOperationLock('evaluate', {scopeKey: 'exp:exp-c', presetMode: 'read'})
    try {
      // UI rename on exp-b succeeds immediately without CREATOR_BUSY!
      const renamed = await svc.renameAgent({experimentId: 'exp-b', name: 'New B'})
      assert.equal(renamed.name, 'New B')
      // Same-experiment conflicting mutation throws 409 CREATOR_BUSY
      assert.throws(() => svc.acquireOperationLock('stage', {scopeKey: 'exp:exp-a', presetMode: 'none'}), err => err?.code === 'CREATOR_BUSY')
      // Host preset install (write) while evaluate holds a preset read lease throws 409 CREATOR_BUSY
      assert.throws(() => svc.acquireOperationLock('install', {scopeKey: 'exp:exp-d', presetMode: 'write'}), err => err?.code === 'CREATOR_BUSY')
    } finally {
      releaseExpAEvalRead()
      releaseExpADiagnose()
    }
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Native runtime adaptive Welford stream stall detector, 4-gram degenerate loop breaker, and zero-dispatch usage.complete', async () => {
  function buildStreamHost(streamGenerator) {
    const listeners = new Map()
    const parentAgent = {
      id: 'parent-1',
      model: {current: () => ({provider: 'lab', model: 'deepseek-v4.1-flash'})},
      session: {id: 'parent-1', requestHeader: () => ({config: {provider: 'lab', model: 'deepseek-v4.1-flash'}})},
      options: {},
    }
    const agents = new Map([[parentAgent.id, parentAgent]])
    const toolSvc = {definitions: () => [], get: () => undefined, restrict: () => () => {}, guard: () => () => {}}
    const spawnProvider = {inheritsParentContext: false, capabilities: {agentPreset: true, agentOptions: true, depthLimit: true}, prepareContinuable: () => {}}
    const subagents = {
      getProvider: name => name === 'spawn' ? spawnProvider : undefined,
      resolveMaxDepth: () => 2,
      rootOf: () => parentAgent,
      async startActivation(spec) {
        const childAgent = {id: spec.childId, ctx: {tools: toolSvc, fiber: {state: 1}, get: () => toolSvc, on: () => () => {}}}
        agents.set(spec.childId, childAgent)
        for (const fn of listeners.get('agent/created') ?? []) fn({agent: childAgent})
        const runPromise = (async () => {
          const streamFn = (listeners.get('llm/stream') ?? [])[0]
          const gen = streamFn({sessionId: spec.childId, provider: 'lab', model: 'deepseek-v4.1-flash'}, () => streamGenerator(spec.signal))
          for await (const _ of gen) {}
          return {stopReason: 'completed', output: [{type: 'text', text: 'done'}]}
        })()
        return {childId: spec.childId, result: runPromise, dispose: async () => { agents.delete(spec.childId) }}
      },
    }
    const ctx = {
      on(ev, fn) { const l = listeners.get(ev) ?? []; l.push(fn); listeners.set(ev, l); return () => { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) } },
      get(name) {
        return ({
          agents: {get: id => agents.get(id)},
          sandboxPolicy: {resolve: () => ({mode: 'workspace-write', workspaceRoot: process.cwd()})},
          subagents,
          agentPresets: {list: async () => [{id: 'qn-med:test:v1', broken: false}]},
          tools: toolSvc,
          llm: {resolveCallConfig: async cfg => cfg},
        })[name]
      },
    }
    return {ctx, parentAgent}
  }

  // 1. Zero-dispatch preflight run -> usage.complete === true, totalTokens === 0
  const host0 = buildStreamHost(async function* () {})
  const rt0 = createNativeRuntime(host0.ctx)
  const snap0 = await rt0.freezeModel(host0.parentAgent)
  const preflightRun = await rt0.preflight({parentAgent: host0.parentAgent, presetId: 'qn-med:test:v1', cwd: process.cwd(), modelSnapshot: snap0})
  assert.equal(preflightRun.status, 'preflight-completed')
  assert.equal(preflightRun.usage.complete, true)
  assert.equal(preflightRun.usage.totalTokens, 0)

  // 2. 4-gram degenerate repetition loop breaker aborts runaway CoT in milliseconds!
  const hostLoop = buildStreamHost(async function* () {
    const repeated = 'Wait, let me re-verify table 2 row 1 once more. '
    for (let i = 0; i < 40; i++) {
      yield {type: 'reasoning-delta', delta: repeated}
    }
  })
  const rtLoop = createNativeRuntime(hostLoop.ctx)
  const snapLoop = await rtLoop.freezeModel(hostLoop.parentAgent)
  const loopRun = await rtLoop.run({parentAgent: hostLoop.parentAgent, presetId: 'qn-med:test:v1', prompt: 'Check loop', cwd: process.cwd(), modelSnapshot: snapLoop, timeoutMs: null})
  assert.equal(loopRun.status, 'error')
  assert.equal(loopRun.evidence.runtimeError?.code, 'DEGENERATE_GENERATION_LOOP')
  assert.ok(loopRun.evidence.streamAnomaly?.unique4GramRatio < 0.12)

  // 3. Adaptive Welford / Phi-accrual semantic stall detector aborts wedged stream without any magic 300s timer!
  const hostStall = buildStreamHost(async function* (signal) {
    for (let i = 0; i < 6; i++) {
      await new Promise(r => setTimeout(r, 4))
      yield {type: 'text-delta', delta: `distinct_chunk_${i}_${Math.random()} `}
    }
    // Simulate upstream worker wedged forever while SSE :keep-alive comments produce 0 semantic deltas
    await new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), {once: true})
    })
  })
  const rtStall = createNativeRuntime(hostStall.ctx, {streamLiveness: {phiZ: 3.0, gapMultiplier: 6, minInterChunkFloorMs: 15, minTtftFloorMs: 30}})
  const snapStall = await rtStall.freezeModel(hostStall.parentAgent)
  const stallStarted = performance.now()
  const stallRun = await rtStall.run({parentAgent: hostStall.parentAgent, presetId: 'qn-med:test:v1', prompt: 'Check stall', cwd: process.cwd(), modelSnapshot: snapStall, timeoutMs: null})
  const stallElapsed = performance.now() - stallStarted
  assert.equal(stallRun.status, 'error')
  assert.equal(stallRun.evidence.runtimeError?.code, 'STREAM_PROGRESS_STALLED')
  assert.equal(stallRun.evidence.providerFailure?.code, 'STREAM_STALLED')
  assert.ok(stallElapsed < 2000, `Adaptive stall detector should trip quickly on fast stream cadence, took ${stallElapsed}ms`)

  // 4. Zero-token transient 429 RATE_LIMIT bounces retried internally by Host do NOT exhaust maxModelCalls: 2!
  let rateLimitAttempts = 0
  const host429Retry = {
    ... (() => {
      const listeners = new Map()
      const parentAgent = {
        id: 'parent-429',
        model: {current: () => ({provider: 'lab', model: 'deepseek-v4.1-flash'})},
        session: {id: 'parent-429', requestHeader: () => ({config: {provider: 'lab', model: 'deepseek-v4.1-flash'}})},
        options: {},
      }
      const agents = new Map([[parentAgent.id, parentAgent]])
      const toolSvc = {definitions: () => [], get: () => undefined, restrict: () => () => {}, guard: () => () => {}}
      const spawnProvider = {inheritsParentContext: false, capabilities: {agentPreset: true, agentOptions: true, depthLimit: true}, prepareContinuable: () => {}}
      const subagents = {
        getProvider: name => name === 'spawn' ? spawnProvider : undefined,
        resolveMaxDepth: () => 2,
        rootOf: () => parentAgent,
        async startActivation(spec) {
          const childAgent = {id: spec.childId, ctx: {tools: toolSvc, fiber: {state: 1}, get: () => toolSvc, on: () => () => {}}}
          agents.set(spec.childId, childAgent)
          for (const fn of listeners.get('agent/created') ?? []) fn({agent: childAgent})
          const runPromise = (async () => {
            const streamFn = (listeners.get('llm/stream') ?? [])[0]
            // Simulate Host AgentLoop retrying two 0-token 429 bounces before succeeding on attempt 3
            for (let attempt = 1; attempt <= 3; attempt++) {
              rateLimitAttempts = attempt
              const gen = streamFn({sessionId: spec.childId, provider: 'lab', model: 'deepseek-v4.1-flash'}, async function* () {
                if (attempt < 3) {
                  yield {type: 'usage', usage: {inputTokens: 0, outputTokens: 0, totalTokens: 0}}
                  yield {type: 'finish', reason: {kind: 'error', failure: {code: 'RATE_LIMIT'}}}
                  return
                }
                yield {type: 'text-delta', delta: '{"summary":"ok"}'}
                yield {type: 'usage', usage: {inputTokens: 100, outputTokens: 20, totalTokens: 120}}
                yield {type: 'finish', reason: {kind: 'stop'}}
              })
              for await (const _ of gen) {}
            }
            return {stopReason: 'completed', output: [{type: 'text', text: '{"summary":"ok"}'}]}
          })()
          return {childId: spec.childId, result: runPromise, dispose: async () => { agents.delete(spec.childId) }}
        },
      }
      const ctx = {
        on(ev, fn) { const l = listeners.get(ev) ?? []; l.push(fn); listeners.set(ev, l); return () => { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) } },
        get(name) {
          return ({
            agents: {get: id => agents.get(id)},
            sandboxPolicy: {resolve: () => ({mode: 'workspace-write', workspaceRoot: process.cwd()})},
            subagents,
            agentPresets: {list: async () => [{id: 'qn-med:test:v1', broken: false}]},
            tools: toolSvc,
            llm: {resolveCallConfig: async cfg => cfg},
          })[name]
        },
      }
      return {ctx, parentAgent}
    })(),
  }
  const rt429 = createNativeRuntime(host429Retry.ctx)
  const snap429 = await rt429.freezeModel(host429Retry.parentAgent)
  const res429 = await rt429.run({
    parentAgent: host429Retry.parentAgent,
    presetId: 'qn-med:test:v1',
    prompt: 'Examiner under transient 429',
    cwd: process.cwd(),
    modelSnapshot: snap429,
    runtime: {budget: {maxModelCalls: 2}},
    readOnlyReview: true,
    timeoutMs: null,
  })
  assert.equal(rateLimitAttempts, 3)
  assert.equal(res429.status, 'completed', 'Host internal 429 retries with 0 tokens must not trigger budget-stopped on maxModelCalls: 2')
  assert.equal(res429.evidence.budget.modelCalls, 1)
  assert.equal(res429.usage.totalTokens, 120)
})

test('$bundle Cordis compatibility (logger, Config, ES6 class, inject, concludeTurn) and clinical three-valued null contract', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-bundle-guard-'))
  try {
    const prevFetchGuarded = Boolean(globalThis.fetch?.__qnMedTimeoutGuarded)
    const customIndexJs = `
export function Config(raw) { return {multiplier: 2, ...(raw ?? {})}; }
Config.schemaName = 'ClinicalConfig';

export default class ClinicalBundlePlugin {
  static name = 'clinical-three-valued-plugin';
  static inject = ['tools', 'logger'];
  constructor(ctx, cfg) {
    ctx.logger('sub-scope');
    ctx.logger.info('mounted-ok');
    ctx.inject(['tools'], childCtx => {
      childCtx.tools.register({
        name: 'clinical_dose_calc',
        description: 'Validates clinical three-valued null handling',
        parameters: {
          type: 'object',
          properties: {
            patientId: {type: 'string'},
            knownAllergies: {type: 'array', items: {type: 'string'}},
            limit: {type: 'integer'},
            nullableNote: {type: ['string', 'null']},
            armOutcomes: {type: 'array', items: {type: 'number'}},
            nullableArms: {type: 'array', items: {type: ['number', 'null']}},
          },
          required: ['patientId', 'knownAllergies'],
          additionalProperties: false,
        },
        output: {schema: {type: 'object'}, render: () => []},
        async execute({patientId, knownAllergies, limit = 25, nullableNote, armOutcomes, nullableArms}, exec) {
          exec.concludeTurn?.();
          return {patientId, knownAllergies, limit: limit * (cfg?.multiplier ?? 1), nullableNote, armOutcomes, nullableArms, hasSignal: Boolean(exec?.signal)};
        },
      });

      childCtx.tools.register({
        name: 'declared_timeout_tool',
        description: 'Uses DSH standard definition.timeoutMs',
        timeoutMs: 60,
        parameters: {type: 'object', properties: {}, additionalProperties: false},
        output: {schema: {type: 'object'}, render: () => []},
        async execute() {
          await new Promise(() => {});
          return {};
        },
      });
    });
  }
}
`
    const bundle = await createBundle(tmp, {
      experimentId: 'exp-guard',
      versionId: 'v1',
      spec: {
        name: 'Guarded Clinical Bundle',
        instructions: 'Use guarded clinical tools.',
        tools: ['files', 'web'],
        files: {'index.js': customIndexJs},
        customPlugins: [{name: '$bundle', phase: 'agent', config: {multiplier: 3}}],
      },
    })
    assert.equal(await verifyBundle(bundle), true)
    const entryUrl = pathToFileURL(path.join(bundle.directory, 'creator-agent-entry.mjs')).href
    const guardedMod = await import(entryUrl)

    assert.equal(typeof guardedMod.Config, 'function', 'creator-agent-entry.mjs must re-export Config schema')
    assert.equal(guardedMod.Config.schemaName, 'ClinicalConfig')
    assert.equal(guardedMod.default.Config, guardedMod.Config)
    assert.equal(Boolean(globalThis.fetch?.__qnMedTimeoutGuarded), prevFetchGuarded, 'Must NOT monkey-patch globalThis.fetch')

    const registered = new Map()
    const loggerCalls = []
    const callableLogger = Object.assign(
      scope => { loggerCalls.push(['call', scope]) },
      {info: msg => { loggerCalls.push(['info', msg]) }},
    )
    const mockCtx = {
      logger: callableLogger,
      tools: {register(def) { registered.set(def.name, def) }},
      inject(_deps, cb) { return cb(mockCtx) },
    }
    guardedMod.apply(mockCtx, guardedMod.Config({multiplier: 3}))
    assert.deepEqual(loggerCalls, [['call', 'sub-scope'], ['info', 'mounted-ok']])

    const activeExecs = new WeakSet()
    const rawExec = {
      signal: new AbortController().signal,
      concludeTurn() {
        assert.equal(activeExecs.has(this), true, 'exec.concludeTurn() must preserve exact original exec receiver in WeakSet!')
        this.concluded = true
      },
    }
    activeExecs.add(rawExec)

    // 1. Optional null stripped -> JS default triggers; nullable field & nullable array indices preserved!
    const okRes = await registered.get('clinical_dose_calc').execute({
      patientId: 'PT-101',
      knownAllergies: [],
      limit: null,
      nullableNote: null,
      armOutcomes: [0.42, 0.31],
      nullableArms: [0.42, null, 0.31],
    }, rawExec)
    assert.equal(okRes.patientId, 'PT-101')
    assert.deepEqual(okRes.knownAllergies, [])
    assert.equal(okRes.limit, 75, 'Optional limit:null stripped -> default 25 * Config multiplier 3 = 75')
    assert.equal(okRes.nullableNote, null)
    assert.deepEqual(okRes.nullableArms, [0.42, null, 0.31], 'Nullable array items must preserve exact positional index 1!')
    assert.equal(rawExec.concluded, true)

    // 2. Required clinical parameter receiving null MUST fail fast (never fabricated into "" or []!)
    await assert.rejects(
      () => registered.get('clinical_dose_calc').execute({patientId: null, knownAllergies: []}, rawExec),
      err => err?.code === 'TOOL_PRECONDITION_NULL_REQUIRED' && err.field === 'patientId',
    )
    await assert.rejects(
      () => registered.get('clinical_dose_calc').execute({patientId: 'PT-101', knownAllergies: null}, rawExec),
      err => err?.code === 'TOOL_PRECONDITION_NULL_REQUIRED' && err.field === 'knownAllergies',
    )

    // 3. Non-nullable array receiving null element MUST fail fast instead of dropping and shifting study-arm indices!
    await assert.rejects(
      () => registered.get('clinical_dose_calc').execute({patientId: 'PT-101', knownAllergies: [], armOutcomes: [0.42, null, 0.31]}, rawExec),
      err => err?.code === 'TOOL_PRECONDITION_NULL_ELEMENT' && err.index === 1,
    )

    // 4. DSH standard definition.timeoutMs enforced cleanly
    await assert.rejects(
      () => registered.get('declared_timeout_tool').execute({}, rawExec),
      err => err?.code === 'CUSTOM_TOOL_TIMEOUT',
    )
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Graph discovery neighborHint.expand includes <entryId>, omits invalid --mode relations, and prompts encode three-tier division', () => {
  assert.match(CREATOR_PROMPT, /@deepseek-ai\/dsh-tool-web/)
  assert.match(CREATOR_PROMPT, /neighborHint/)
  assert.match(CREATOR_PROMPT, /neighbors <entryId> --mode complements/)
  assert.equal(CREATOR_PROMPT.includes('--mode relations'), false)

  const pages = createSearchPages()
  const otId = 'mcp:nickzren/opentargets-mcp/get_target_associated_diseases'
  const curatedOnlyId = 'mcp:nickjlamb/pubcrawl/search_pubmed'
  const mockMarket = {
    status: {auditDataAvailable: true},
    detail(id) {
      if (id === otId || id === curatedOnlyId) {
        return {
          id,
          type: 'mcp',
          repo: id.startsWith('mcp:nickzren/') ? 'nickzren/opentargets-mcp' : 'nickjlamb/pubcrawl',
          revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa',
          integrable: 'ready',
          serverToolCount: 8,
          relations: [{otherId: 'skill:example/target-dossier', kind: 'complements'}],
          userCard: {
            classification: 'current',
            binding: {verified: true, normalizedScope: 'tool', source: {revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa'}},
            risk: {level: 'green', verdict: '暂未发现风险', threats: []},
          },
        }
      }
      return null
    },
  }
  const page = pages.start({
    status: 'completed',
    data: {
      queryId: 'q-0123456789abcdef0123',
      entries: [
        {
          id: otId,
          type: 'mcp',
          name: 'get_target_associated_diseases',
          description: 'Query OpenTargets disease associations for an Ensembl gene ID',
          source: {repository: 'https://github.com/nickzren/opentargets-mcp', revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa'},
          availability: {installationRoute: 'ready'},
          capabilities: [{id: 'cap:1', task: 'target-disease-association', inputs: [{type: 'ensembl-gene-id'}], outputs: [{type: 'disease-association'}]}],
          match: {
            score: 0.92,
            capabilityIds: ['cap:1'],
            channels: [{channel: 'bm25'}],
            neighborSummary: {upstream: 2, downstream: 4, complements: 5, alternatives: 3, packageSiblings: 7},
          },
        },
        {
          id: curatedOnlyId,
          type: 'mcp',
          name: 'search_pubmed',
          description: 'Search PubMed articles',
          source: {repository: 'https://github.com/nickjlamb/pubcrawl', revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa'},
          availability: {installationRoute: 'ready'},
          capabilities: [{id: 'cap:2', task: 'pubmed-search', inputs: [{type: 'query'}], outputs: [{type: 'articles'}]}],
          match: {
            score: 0.85,
            capabilityIds: ['cap:2'],
            channels: [{channel: 'bm25'}],
            neighborSummary: {upstream: 0, downstream: 0, complements: 0, alternatives: 0, packageSiblings: 2},
          },
        },
      ],
    },
  }, 'sess-1', mockMarket)

  const hit = page.data.entries[0]
  assert.deepEqual(hit.hint, {kind: 'ready-keyless'})
  assert.equal(hit.auditHint.risk, 'green')
  assert.deepEqual(hit.neighborHint, {
    upstream: 2,
    downstream: 4,
    total: 6,
    alternatives: 3,
    relations: 1,
    siblings: 7,
    expand: `neighbors ${otId} --mode complements`,
  })

  // Even when semantic complements === 0 and curated relations === 1, expand MUST use valid --mode complements (never --mode relations!)
  const hit2 = page.data.entries[1]
  assert.equal(hit2.neighborHint.expand, `neighbors ${curatedOnlyId} --mode complements`)
})

test('semanticDirectoryNeighbors ranks high-IDF biomedical port types above alphabetically-earlier ubiquitous hub ports', async () => {
  const {computeRegistryPortIdf, semanticDirectoryNeighbors} = await import('../../dist/core/graph/directory-semantic-neighbors.js')
  const implementations = [
    {id: 'mcp:seed/tool', componentId: 'comp:seed', planned: false, callable: true},
    // Alphabetically earlier ('mcp:aaa/hub-consumer'), but matches only ubiquitous 'gene-symbol' shared by 25 tools
    {id: 'mcp:aaa/hub-consumer', componentId: 'comp:monolith', planned: false, callable: true},
    // Alphabetically later ('mcp:zzz/specific-opentargets'), matches rare high-IDF 'ensembl-gene-id'
    {id: 'mcp:zzz/specific-opentargets', componentId: 'comp:focused', planned: false, callable: true},
  ]
  const capabilities = [
    {
      id: 'cap:seed',
      implementationId: 'mcp:seed/tool',
      task: 'resolve-gene',
      domain: 'genomics',
      subdomain: 'annotation',
      inputs: [{type: 'hgvs-variant', format: 'text'}],
      outputs: [{type: 'gene-symbol', format: 'text'}, {type: 'ensembl-gene-id', format: 'text'}],
    },
    {
      id: 'cap:hub',
      implementationId: 'mcp:aaa/hub-consumer',
      task: 'generic-gene-lookup',
      domain: 'genomics',
      subdomain: 'annotation',
      inputs: [{type: 'gene-symbol', format: 'text'}],
      outputs: [{type: 'summary', format: 'text'}],
    },
    {
      id: 'cap:specific',
      implementationId: 'mcp:zzz/specific-opentargets',
      task: 'target-disease-evidence',
      domain: 'genomics',
      subdomain: 'annotation',
      inputs: [{type: 'ensembl-gene-id', format: 'text'}],
      outputs: [{type: 'disease-association', format: 'json'}],
    },
  ]
  // Add 18 more tools touching 'gene-symbol' so df('gene-symbol') = 20 while df('ensembl-gene-id') = 2 (out of N = 60 total entries)
  for (let i = 0; i < 57; i++) {
    const id = `mcp:other/pkg-${i}/tool`
    implementations.push({id, componentId: i < 18 ? 'comp:monolith' : `comp:misc-${i}`, planned: false, callable: true})
    capabilities.push({
      id: `cap:other-${i}`,
      implementationId: id,
      task: `other-task-${i}`,
      domain: 'other-domain',
      subdomain: 'other-sub',
      inputs: i < 18 ? [{type: 'gene-symbol', format: 'text'}] : [{type: `rare-port-${i}`, format: 'text'}],
      outputs: [{type: `out-${i}`, format: 'text'}],
    })
  }

  const idf = computeRegistryPortIdf(implementations, capabilities)
  assert.ok(idf.portIdf('ensembl-gene-id') > idf.portIdf('gene-symbol'), 'Specific ensembl-gene-id must have higher IDF than ubiquitous gene-symbol')

  const neighbors = semanticDirectoryNeighbors(
    {registry: {implementations, capabilities}},
    'mcp:seed/tool',
    'consumers',
    'target disease association',
  )
  assert.ok(neighbors.length >= 2)
  assert.equal(neighbors[0].entryId, 'mcp:zzz/specific-opentargets', 'High-IDF focused neighbor must rank #1 ahead of all 19 alphabetically-earlier hub neighbors!')
  assert.ok(neighbors.some(n => n.entryId === 'mcp:aaa/hub-consumer'))
})

test('connectSelectedMcp blocks unselected mcpResources tool injection to prevent comparison TOOL_SET_DRIFT while allowing systemPrompt and selected tools', async () => {
  const registeredTools = new Map()
  const systemSections = []
  let mcpResourcesInvoked = false

  const baseCtx = {
    fiber: {uid: 1},
    effect(fn) { return fn() },
    tools: {
      guard() { return () => {} },
      register(def) {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      },
    },
    mcpResources: {
      register() {
        mcpResourcesInvoked = true
        // Simulates @deepseek-ai/dsh-mcp-resources registering unselected global tools on Host scope
        registeredTools.set('list_mcp_resources', {name: 'list_mcp_resources'})
        registeredTools.set('read_mcp_resource', {name: 'read_mcp_resource'})
      },
    },
    systemPrompt: {
      getSectionOrder: () => 10,
      section(s) { systemSections.push(s) },
    },
    get(name) { return this[name] },
    inject(deps, cb) { cb(this); return () => {} },
  }

  const allowedTool = 'mcp__qn-ot-0__get_target_associated_diseases'
  const unselectedTool = 'mcp__qn-ot-0__search_entities'

  const handle = await connectSelectedMcp(
    baseCtx,
    {serverName: 'qn-ot-0', env: {}},
    [allowedTool],
    async scoped => {
      scoped.tools.register({name: allowedTool, execute: async () => ({ok: true})})
      scoped.tools.register({name: unselectedTool, execute: async () => ({ok: false})})
      scoped.inject(['mcpResources'], inner => {
        inner.mcpResources.register('qn-ot-0', {})
      })
      scoped.inject(['systemPrompt'], inner => {
        inner.systemPrompt.section({name: 'mcp:qn-ot-0', order: inner.systemPrompt.getSectionOrder('MCP_SERVERS')})
      })
    },
  )

  assert.equal(mcpResourcesInvoked, false, 'mcpResources injection must be blocked inside connectSelectedMcp')
  assert.deepEqual([...registeredTools.keys()], [allowedTool], 'Only explicitly selected MCP tool may enter toolScope (zero list_mcp_resources drift!)')
  assert.equal(systemSections.length, 1, 'Non-tool systemPrompt injection must still function normally')
  assert.equal(handle.isReady(), true)
  assert.deepEqual(handle.available(), [allowedTool])
})

test('QA adversarial regressions: liveness floors, FASTQ tool-call 4-gram exemption, bounded 503/QUOTA bounce rollbacks, examinerSnapshot 8K/reasoning safety, ES6 Cordis effect, anyOf/DAG sanitizer, logger quarantine, github MCP hint, and path redaction', async () => {
  // 1. Default liveness floors + tool-call-delta / block-end + FASTQ Phred string exemption
  const buildHost = (streamGenerator, maxRetries = 1) => {
    const listeners = new Map()
    const parentAgent = {
      id: 'parent-qa',
      model: {current: () => ({provider: 'lab', model: 'deepseek-v4.1-flash'})},
      session: {id: 'parent-qa', requestHeader: () => ({config: {provider: 'lab', model: 'deepseek-v4.1-flash'}})},
      options: {},
    }
    const agents = new Map([[parentAgent.id, parentAgent]])
    const toolSvc = {definitions: () => [], get: () => undefined, restrict: () => () => {}, guard: () => () => {}}
    const spawnProvider = {inheritsParentContext: false, capabilities: {agentPreset: true, agentOptions: true, depthLimit: true}, prepareContinuable: () => {}}
    const subagents = {
      getProvider: name => name === 'spawn' ? spawnProvider : undefined,
      resolveMaxDepth: () => 2,
      rootOf: () => parentAgent,
      async startActivation(spec) {
        const childAgent = {id: spec.childId, ctx: {tools: toolSvc, fiber: {state: 1}, get: () => toolSvc, on: () => () => {}}}
        agents.set(spec.childId, childAgent)
        for (const fn of listeners.get('agent/created') ?? []) fn({agent: childAgent})
        const runPromise = (async () => {
          const streamFn = (listeners.get('llm/stream') ?? [])[0]
          for (let attempt = 1; attempt <= maxRetries; attempt++) {
            const gen = streamFn({sessionId: spec.childId, provider: 'lab', model: 'deepseek-v4.1-flash'}, () => streamGenerator(spec.signal, attempt))
            for await (const _ of gen) {}
          }
          return {stopReason: 'completed', output: [{type: 'text', text: 'ok'}]}
        })()
        return {childId: spec.childId, result: runPromise, dispose: async () => { agents.delete(spec.childId) }}
      },
    }
    const ctx = {
      on(ev, fn) { const l = listeners.get(ev) ?? []; l.push(fn); listeners.set(ev, l); return () => { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) } },
      get(name) {
        return ({
          agents: {get: id => agents.get(id)},
          sandboxPolicy: {resolve: () => ({mode: 'workspace-write', workspaceRoot: process.cwd()})},
          subagents,
          agentPresets: {list: async () => [{id: 'qn-med:test:v1', broken: false}]},
          tools: toolSvc,
          llm: {resolveCallConfig: async cfg => cfg},
        })[name]
      },
    }
    return {ctx, parentAgent}
  }

  // 1a. TCP-coalesced 1ms burst followed by 120ms pause before block-end tool-call with 2.4KB FASTQ 'IIII...' quality string MUST succeed!
  const fastqHost = buildHost(async function* () {
    for (let i = 0; i < 15; i++) yield {type: 'text-delta', delta: 'a'}
    await new Promise(r => setTimeout(r, 120))
    yield {type: 'tool-call-delta', index: 0, id: 'tc1', name: 'write_fastq', argumentsDelta: ''}
    yield {type: 'tool-call-delta', index: 0, id: 'tc1', argumentsDelta: JSON.stringify({phred: 'I'.repeat(2400)})}
    yield {type: 'block-end', index: 0, block: {type: 'tool-call', name: 'write_fastq', arguments: {phred: 'I'.repeat(2400)}}}
    yield {type: 'usage', usage: {inputTokens: 50, outputTokens: 100, totalTokens: 150}}
    yield {type: 'finish', reason: {kind: 'tool-calls'}}
  })
  const rtFastq = createNativeRuntime(fastqHost.ctx)
  const snapFastq = await rtFastq.freezeModel(fastqHost.parentAgent)
  const fastqRes = await rtFastq.run({parentAgent: fastqHost.parentAgent, presetId: 'qn-med:test:v1', prompt: 'Write FASTQ', cwd: process.cwd(), modelSnapshot: snapFastq, timeoutMs: null})
  assert.equal(fastqRes.status, 'completed', 'FASTQ Phred string in tool-call-delta + TCP burst pause must not trip 4-gram or liveness')

  // 1b. 503 SERVER zero-token bounce rolls back, QUOTA does NOT roll back, and infinite RATE_LIMIT loop hits MAX_TRANSIENT_BOUNCE_ROLLBACKS cap!
  const server503Host = buildHost(async function* (_sig, attempt) {
    if (attempt < 3) {
      yield {type: 'usage', usage: {inputTokens: 0, outputTokens: 0, totalTokens: 0}}
      yield {type: 'finish', reason: {kind: 'error', failure: {code: 'SERVER'}}}
      return
    }
    yield {type: 'text-delta', delta: 'recovered'}
    yield {type: 'usage', usage: {inputTokens: 10, outputTokens: 5, totalTokens: 15}}
    yield {type: 'finish', reason: {kind: 'stop'}}
  }, 3)
  const rt503 = createNativeRuntime(server503Host.ctx)
  const snap503 = await rt503.freezeModel(server503Host.parentAgent)
  const res503 = await rt503.run({parentAgent: server503Host.parentAgent, presetId: 'qn-med:test:v1', prompt: '503 retry', cwd: process.cwd(), modelSnapshot: snap503, runtime: {budget: {maxModelCalls: 2}}, timeoutMs: null})
  assert.equal(res503.status, 'completed')
  assert.equal(res503.evidence.budget.modelCalls, 1)

  const inf429Host = buildHost(async function* () {
    yield {type: 'usage', usage: {inputTokens: 0, outputTokens: 0, totalTokens: 0}}
    yield {type: 'finish', reason: {kind: 'error', failure: {code: 'RATE_LIMIT'}}}
  }, 15)
  const rtInf = createNativeRuntime(inf429Host.ctx)
  const snapInf = await rtInf.freezeModel(inf429Host.parentAgent)
  const resInf = await rtInf.run({parentAgent: inf429Host.parentAgent, presetId: 'qn-med:test:v1', prompt: 'Inf 429', cwd: process.cwd(), modelSnapshot: snapInf, runtime: {budget: {maxModelCalls: 2}}, timeoutMs: null})
  assert.equal(resInf.status, 'budget-stopped', 'Bounded rollback cap (6) + maxModelCalls (2) must stop infinite retryPolicy:always loops on attempt 9')

  // 2. examinerSnapshot safety: undefined pi-ai stays undefined (no HTTP 400 on 8K models), 4096 stays 4096, 256000 + high reasoning gets >= 49152 headroom
  const tmpSvc = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-examiner-snap-'))
  try {
    const svc = new CreatorService({}, {
      root: tmpSvc,
      runtime: {
        capabilities: () => ({missing: {}}),
        withOutputLimit: async (s, maxTokens) => ({...s, config: {...s.config, maxTokens}}),
      },
    })
    const undefSnap = await svc.examinerSnapshot({config: {provider: 'p', model: 'haiku-8k'}}, 'design', 3)
    assert.equal(undefSnap.config.maxTokens, undefined, 'Must leave undefined maxTokens intact so pi-ai clamps to model.maxTokens (8192)')
    const smallSnap = await svc.examinerSnapshot({config: {provider: 'p', model: 'm4k', maxTokens: 4096}}, 'critic', 2)
    assert.equal(smallSnap.config.maxTokens, 4096, 'Must never exceed model explicit 4096 cap')
    const thinkSnap = await svc.examinerSnapshot({config: {provider: 'p', model: 'deepseek-v4', maxTokens: 256000, reasoningEffort: 'high'}}, 'critic', 1)
    assert.ok(thinkSnap.config.maxTokens >= 59392 && thinkSnap.config.maxTokens < 256000, 'High reasoningEffort must preserve thinking headroom')
  } finally {
    fs.rmSync(tmpSvc, {recursive: true, force: true})
  }

  // 3. ES6 Class Cordis effect return (undefined, not plain object), [cordis.init], anyOf/DAG sanitizer, ctx.get('tools')
  const {TOOL_GUARD_MODULE} = await import('../../integrations/shusheng-qingnang/lib/creator/tool-guard-template.js')
  const guardDataUrl = 'data:text/javascript;base64,' + Buffer.from(TOOL_GUARD_MODULE, 'utf8').toString('base64')
  const {createGuardedPlugin, sanitizeToolArgs} = await import(guardDataUrl)
  let initCalled = false
  const regMap = new Map()
  class RealCordisClassPlugin {
    constructor(ctx) {
      ctx.plugin(subCtx => {
        subCtx.tools.register({
          name: 'sub_fn_tool',
          parameters: {type: 'object', properties: {note: {type: 'string'}}},
          execute: async args => args,
        })
      })
      ctx.get('tools').register({
        name: 'union_tool',
        parameters: {
          type: 'object',
          properties: {
            filter: {anyOf: [{type: 'object', properties: {minAge: {type: 'number'}, sex: {type: 'string'}}, required: ['minAge']}, {type: 'null'}]},
          },
          required: ['filter'],
        },
        output: {
          schema: {type: 'object'},
          render: value => JSON.stringify(value),
        },
        execute: async args => args,
      })
    }
    [Symbol.for('cordis.init')]() { initCalled = true }
  }
  const guardedClass = createGuardedPlugin({default: RealCordisClassPlugin})
  const rawToolsObj = {register(d) { regMap.set(d.name, d) }}
  const hostCtxForClass = {
    tools: rawToolsObj,
    get(n) { return n === 'tools' ? rawToolsObj : undefined },
    plugin(p, cfg) { return p.apply(this, cfg) },
  }
  const applyRet = guardedClass.apply(hostCtxForClass, {})
  assert.equal(applyRet, undefined, 'ES6 class plugin apply() must return undefined (valid Cordis effect), never a plain class instance')
  assert.equal(initCalled, true, '[Symbol.for("cordis.init")] must execute')
  assert.equal(regMap.has('sub_fn_tool'), true, 'ctx.plugin(subCtx => ...) function sub-plugin must mount and register tools cleanly without Function.prototype.apply collision')
  assert.deepEqual(await regMap.get('sub_fn_tool').execute({note: null}, {}), {}, 'Function sub-plugin tools must also be guarded')
  assert.deepEqual(
    regMap.get('union_tool').output.render({rawArg: 1}, {computed: 42}),
    [{type: 'text', text: '{"computed":42}'}],
    '1-arg string output.render(value) must receive result (not args) and normalize into ContentBlock[]',
  )
  await assert.rejects(() => regMap.get('union_tool').execute(undefined, {}), err => err?.code === 'TOOL_PRECONDITION_NULL_REQUIRED')
  await assert.rejects(() => regMap.get('union_tool').execute({filter: {minAge: null, sex: null}}, {}), err => err?.code === 'TOOL_PRECONDITION_NULL_REQUIRED')
  const unionClean = await regMap.get('union_tool').execute({filter: {minAge: 55, sex: null}}, {})
  assert.deepEqual(unionClean, {filter: {minAge: 55}}, 'Optional sex:null inside nullable anyOf object branch must be stripped')
  const sharedDag = {dose: null}
  assert.throws(
    () => sanitizeToolArgs(
      {lenient: sharedDag, strict: sharedDag},
      {
        type: 'object',
        properties: {
          lenient: {type: 'object', properties: {dose: {type: ['number', 'null']}}},
          strict: {type: 'object', properties: {dose: {type: 'number'}}, required: ['dose']},
        },
      },
    ),
    err => err?.code === 'TOOL_PRECONDITION_NULL_REQUIRED',
  )

  // 4. Callable logger quarantine through connectSelectedMcp + createLazyMcpRuntime, no phantom scoped.using, object-form inject({mcpResources})
  const lazyTools = new Map()
  const callableHostLogger = Object.assign(
    _scope => callableHostLogger,
    {warn: () => {}, error: () => {}, info: () => {}},
  )
  const lazyHostCtx = {
    fiber: {uid: 1},
    logger: callableHostLogger,
    effect(fn) { return fn() },
    get(n) { return n === 'logger' ? callableHostLogger : n === 'tools' ? this.tools : undefined },
    inject(deps, cb) { cb(this); return {dispose() {}, uid: 2} },
    tools: {guard() { return () => {} }, register(d) { lazyTools.set(d.name, d); return () => lazyTools.delete(d.name) }},
    plugin(p) { return Promise.resolve(p.apply(this)).then(() => ({dispose() {}})) },
  }
  const allowedName = 'mcp__qn-z-0__ping'
  const lazyRt = createLazyMcpRuntime(
    lazyHostCtx,
    [{entryId: 'mcp:test/z', operationId: 'a'.repeat(64), config: {serverName: 'qn-z-0', transport: 'stdio', env: {}}, allowed: [allowedName]}],
    {
      connect: (observedChild, client) => connectSelectedMcp(observedChild, client.config, client.allowed, async scoped => {
        assert.equal(typeof scoped.using, 'undefined', 'Must not synthesize phantom scoped.using when target lacks using')
        const blockedFiber = scoped.inject({mcpResources: null}, () => { throw new Error('Should not run mcpResources cb') })
        assert.equal(typeof blockedFiber.dispose, 'function')
        scoped.tools.register({name: allowedName, execute: async () => ({})})
        scoped.logger('dsh-mcp-client').warn('mcp-client: failed generation could not confirm transport closure')
      }),
    },
  )
  const connectRes = await lazyRt.connect('mcp:test/z')
  assert.equal(connectRes.status, 'cleanup-incomplete', 'Callable scoped.logger("scope").warn(...) must trigger zombie transport quarantine')

  // 5. github: MCP ready-keyless hint, failed dry-run credentials non-optional, and publicExperiment path redaction
  const ghEntryId = 'mcp:drug-discovery-ai/deda/get_disease_targets'
  const ghMarket = {
    status: {auditDataAvailable: true},
    detail: id => id === ghEntryId ? {
      id,
      type: 'mcp',
      repo: 'drug-discovery-ai/deda',
      revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa',
      integrable: 'ready',
      install: {installability: 'ready', specifier: 'github:drug-discovery-ai/deda?mcp=mcp-1'},
      relations: [{type: 'requires', otherId: 'cli:test/dep'}],
      userCard: {
        classification: 'current',
        binding: {verified: true, normalizedScope: 'tool', source: {revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa'}},
        risk: {level: 'green', verdict: 'ok', threats: ['凭据与授权']},
      },
    } : null,
  }
  const ghPage = createSearchPages().start({
    status: 'completed',
    data: {
      queryId: 'q-gh',
      entries: [{
        id: ghEntryId,
        type: 'mcp',
        name: 'get_disease_targets',
        description: 'OpenTargets targets',
        source: {repository: 'https://github.com/drug-discovery-ai/deda', revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa'},
        availability: {installationRoute: 'ready'},
        capabilities: [],
        match: {score: 0.9, capabilityIds: [], channels: [{channel: 'bm25'}]},
      }],
    },
  }, 's1', ghMarket)
  assert.deepEqual(ghPage.data.entries[0].hint, {kind: 'ready-keyless'})
  assert.equal(ghPage.data.entries[0].neighborHint.expand, `neighbors ${ghEntryId} --mode dependencies`)

  const dryRunNeedKey = discoveryView(
    {
      status: 'requires-configuration',
      adapter: {supported: true},
      data: {
        status: 'configure',
        entry: {id: ghEntryId, source: {repository: 'https://github.com/drug-discovery-ai/deda', revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa'}},
        plan: {type: 'mcp', revision: '63f2a8271ac6c561b6a8e5efe5e8eaa50b77adfa', details: {transport: 'stdio', requiredEnvRefs: ['API_KEY']}},
      },
    },
    {install: {dryRun: true, entryId: ghEntryId}},
    {market: ghMarket},
  )
  assert.equal(dryRunNeedKey.audit?.credentials, undefined, 'Failed requires-configuration dry-run must never claim credentials: optional')

  const redacted = JSON.stringify(publicExperiment({
    id: 'exp-p',
    contract: {name: 'N', maxRounds: 2, patience: 1, timeoutMs: null, paidServices: [], tasks: [{id: 't1', input: 'q', files: {}, outputFile: 'result.json'}], evaluation: {mode: 'checks', protocol: 'rsi-v3', repetitions: 1}},
    contractSource: {source: 'benchmarks/secret-gold-contract.json', size: 123, sha256: 'a'.repeat(64), kind: 'supplied-benchmark'},
    baseline: {id: 'r1', parent: [], candidate: [{taskId: 't1', cwd: 'D:\\secret\\cwd', evidenceDirectory: 'D:\\secret\\evidence', assessment: {valid: true, quality: 0}}]},
    attempts: [],
    versions: [{id: 'v1', installReceipt: {packageResult: {logPath: 'D:\\secret\\pnpm.log', output: 'D:\\secret\\out', ok: true}}}],
  }))
  for (const leakedPath of ['secret-gold-contract.json', 'D:\\\\secret\\\\cwd', 'D:\\\\secret\\\\evidence', 'pnpm.log']) {
    assert.equal(redacted.includes(leakedPath), false, `Path "${leakedPath}" must be redacted from publicExperiment`)
  }
})

test('Dual-mode JIT-to-RSI: create(mode="optimize") supports evaluationBrief and contractFile with zero leakage, idempotent recovery, single v1 install, and final run_task delivery', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-jit-rsi-'))
  try {
    const SECRET_GOLD_DESIGN = 'SECRET_GOLD_VALUE_9012'
    const SECRET_GOLD_FILE = 'SECRET_FILE_GOLD_4488'
    let evaluatorCalls = 0
    const {ctx, runtime, exec} = createMockHarness(tmp, async (opts, snap) => {
      if (opts.presetId === REVIEWER_ID) {
        evaluatorCalls++
        if (opts.label === 'Independent evaluation design') {
          return {
            childId: `child-design-${evaluatorCalls}`,
            status: 'completed',
            output: [{
              type: 'text',
              text: JSON.stringify({
                name: 'JIT Protein Variant Bench',
                tasks: [{
                  id: 't1',
                  input: 'Return JSON {"verdict":"<answer>"} to result.json.',
                  outputFile: 'result.json',
                  checks: [{type: 'json-field-equals', path: '/verdict', value: SECRET_GOLD_DESIGN, role: 'quality'}],
                  calibration: [
                    {output: JSON.stringify({verdict: SECRET_GOLD_DESIGN}), valid: true, quality: 1},
                    {output: JSON.stringify({verdict: 'WRONG_ANSWER'}), valid: true, quality: 0},
                  ],
                }],
                evaluation: {mode: 'checks', protocol: 'rsi-v3', repetitions: 2, acceptancePolicy: 'quality-first'},
              }),
            }],
            usage: {totalTokens: 120, complete: true},
            modelFingerprint: snap.fingerprint,
            requestFingerprint: snap.fingerprint,
            toolCalls: [],
            elapsedMs: 15,
            evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
          }
        }
        // Critic review for v2
        return {
          childId: `child-critic-${evaluatorCalls}`,
          status: 'completed',
          output: [{type: 'text', text: JSON.stringify({allowed: true, reason: 'General domain method refinement', issues: []})}],
          usage: {totalTokens: 90, complete: true},
          modelFingerprint: snap.fingerprint,
          requestFingerprint: snap.fingerprint,
          toolCalls: [],
          elapsedMs: 12,
          evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
        }
      }
      // Target runs: v1 writes wrong answer, v2 writes correct answer (and concrete run_task succeeds cleanly)
      const isV2 = opts.presetId.endsWith(':v2')
      if (opts.prompt.includes('result.json')) {
        const answer = isV2 ? SECRET_GOLD_DESIGN : 'WRONG_ANSWER'
        fs.writeFileSync(path.join(opts.cwd, 'result.json'), JSON.stringify({verdict: answer}), 'utf8')
      }
      return {
        childId: `child-target-${Math.random().toString(36).slice(2, 8)}`,
        status: 'completed',
        output: [{type: 'text', text: isV2 ? 'Concrete task delivered by winning v2.' : 'Draft v1 output.'}],
        usage: {totalTokens: 80, complete: true},
        modelFingerprint: snap.fingerprint,
        requestFingerprint: snap.fingerprint,
        toolCalls: [],
        elapsedMs: 20,
        evidence: {modelVerified: true, toolSetFrozen: true},
      }
    })

    // Attach readMaterial to exec for contractFile test
    const privateContractObj = {
      name: 'Private Contract JIT Bench',
      maxRounds: 2,
      patience: 1,
      timeoutMs: 120000,
      paidServices: [],
      tasks: [{
        id: 'p1',
        input: 'Write {"answer":"<val>"} to result.json.',
        outputFile: 'result.json',
        checks: [{type: 'json-field-equals', path: '/answer', value: SECRET_GOLD_FILE, role: 'quality'}],
        calibration: [
          {output: JSON.stringify({answer: SECRET_GOLD_FILE}), valid: true, quality: 1},
          {output: JSON.stringify({answer: 'NOPE'}), valid: true, quality: 0},
        ],
      }],
      evaluation: {mode: 'checks', protocol: 'rsi-v3', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first'},
    }
    const privateContractBytes = Buffer.from(JSON.stringify(privateContractObj, null, 2), 'utf8')
    const privateContractSha = createHash('sha256').update(privateContractBytes).digest('hex')
    const execWithFs = {
      ...exec,
      readMaterial: async (requestedPath) => {
        if (requestedPath === 'benchmarks/private-jit.contract.json') return privateContractBytes
        throw new Error(`Unexpected path: ${requestedPath}`)
      },
    }

    const service = new CreatorService(ctx, {root: tmp, runtime, schemaValidators: SCHEMA_VALIDATORS})
    const baseSpec = {name: 'JIT 蛋白变异助手', instructions: '初始通用版本，按要求输出 JSON。', tools: ['files']}

    // 1. Negative guards: build mode rejects optimization benchmark inputs; optimize mode rejects ambiguous combos
    await assert.rejects(
      () => service.execute({action: 'create', mode: 'build', spec: baseSpec, evaluationBrief: 'should fail', requestId: 'bad-build-1'}, execWithFs),
      /evaluationBrief and evaluationSettings are supported only/i,
    )
    await assert.rejects(
      () => service.execute({action: 'create', mode: 'build', spec: baseSpec, contractFile: 'benchmarks/private-jit.contract.json', requestId: 'bad-build-2'}, execWithFs),
      /contractFile is supported only/i,
    )
    await assert.rejects(
      () => service.execute({action: 'create', mode: 'optimize', spec: baseSpec, contractFile: 'benchmarks/private-jit.contract.json', evaluationSettings: {maxRounds: 2}, requestId: 'bad-opt-1'}, execWithFs),
      /Imported benchmark settings are frozen/i,
    )
    await assert.rejects(
      () => service.execute({action: 'create', mode: 'optimize', spec: baseSpec, evaluationBrief: 'a', contractFile: 'benchmarks/private-jit.contract.json', requestId: 'bad-opt-2'}, execWithFs),
      /Choose exactly one/i,
    )

    // 2. One-shot JIT create(mode="optimize") with evaluationBrief -> zero leakage + idempotent recovery + single v1 install -> v2 accept -> final run_task delivery
    const created = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: baseSpec,
      evaluationBrief: 'Evaluate protein sequence to ClinVar benign variant verification with deterministic JSON output.',
      evaluationSettings: {maxRounds: 2, patience: 1, repetitions: 2, timeoutMs: 120000, acceptancePolicy: 'quality-first'},
      requestId: 'jit-design-01',
    }, execWithFs)
    assert.equal(created.mode, 'optimize')
    assert.ok(created.experimentId)
    assert.ok(created.designId)
    assert.equal(service.store.get(created.experimentId).name, baseSpec.name, 'Optimize experiment must preserve the agent name instead of overwriting with Evaluator contract slug')
    assert.equal(JSON.stringify(created).includes(SECRET_GOLD_DESIGN), false, 'Private gold must not leak from create(mode="optimize", evaluationBrief)')
    assert.equal(evaluatorCalls, 1)

    // Idempotent recovery with identical requestId + spec + brief must NOT re-invoke Evaluator
    const recovered = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: baseSpec,
      evaluationBrief: 'Evaluate protein sequence to ClinVar benign variant verification with deterministic JSON output.',
      evaluationSettings: {maxRounds: 2, patience: 1, repetitions: 2, timeoutMs: 120000, acceptancePolicy: 'quality-first'},
      requestId: 'jit-design-01',
    }, execWithFs)
    assert.equal(recovered.recovered, true)
    assert.equal(recovered.experimentId, created.experimentId)
    assert.equal(evaluatorCalls, 1)

    // Reusing same requestId with a DIFFERENT spec must fail closed
    await assert.rejects(
      () => service.execute({
        action: 'create',
        mode: 'optimize',
        spec: {...baseSpec, instructions: 'Modified spec with stale requestId'},
        evaluationBrief: 'Evaluate protein sequence to ClinVar benign variant verification with deterministic JSON output.',
        evaluationSettings: {maxRounds: 2, patience: 1, repetitions: 2, timeoutMs: 120000, acceptancePolicy: 'quality-first'},
        requestId: 'jit-design-01',
      }, execWithFs),
      /different request/i,
    )

    // Single v1 install -> baseline -> stage v2 -> install v2 -> paired evaluate -> accepted v2 -> run_task concrete delivery
    await service.execute({action: 'install', experimentId: created.experimentId, versionId: 'v1'}, execWithFs)
    const baseEval = await service.execute({action: 'evaluate', experimentId: created.experimentId, versionId: 'v1'}, execWithFs)
    assert.equal(baseEval.attempt.candidateSummary.quality, 0)
    await service.execute({
      action: 'stage',
      experimentId: created.experimentId,
      spec: {...baseSpec, instructions: '改进后的通用序列反查与 ClinVar 核查协议。'},
      proposal: {hypothesis: 'Adding explicit lookup & artifact-first protocol fixes verdict accuracy', changeSummary: 'Refine instructions with general protocol', expectedEffect: 'Improve verdict quality on blind cohort'},
    }, execWithFs)
    await service.execute({action: 'install', experimentId: created.experimentId, versionId: 'v2'}, execWithFs)
    const pairedEval = await service.execute({action: 'evaluate', experimentId: created.experimentId, versionId: 'v2'}, execWithFs)
    assert.equal(pairedEval.attempt.decision.accepted, true)
    assert.equal(pairedEval.attempt.candidateSummary.quality, 1)

    // Option A concrete user task delivery using winning accepted v2 directly on the optimize experiment!
    const delivered = await service.execute({
      action: 'run_task',
      experimentId: created.experimentId,
      requestId: 'concrete-delivery-01',
      task: {input: 'Deliver the final concrete clinical variant interpretation report for the user case.'},
    }, execWithFs)
    assert.equal(delivered.versionId, 'v2')
    assert.equal(delivered.status, 'completed')
    assert.match(delivered.run.output[0].text, /winning v2/)

    // 3. One-shot JIT create(mode="optimize") with contractFile + SHA256 -> zero leakage + idempotent recovery + cross-collision rejection
    const imported = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: baseSpec,
      contractFile: 'benchmarks/private-jit.contract.json',
      contractFileSha256: privateContractSha,
      requestId: 'jit-file-01',
    }, execWithFs)
    assert.equal(imported.mode, 'optimize')
    assert.ok(imported.experimentId)
    assert.equal(imported.contractSource.sha256, privateContractSha)
    assert.equal(JSON.stringify(imported).includes(SECRET_GOLD_FILE), false, 'Private contract gold must not leak from create(mode="optimize", contractFile)')

    const importedRecovered = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: baseSpec,
      contractFile: 'benchmarks/private-jit.contract.json',
      contractFileSha256: privateContractSha,
      requestId: 'jit-file-01',
    }, execWithFs)
    assert.equal(importedRecovered.recovered, true)
    assert.equal(importedRecovered.experimentId, imported.experimentId)

    // Cross-table collision: reusing contractFile requestId for evaluationBrief must fail closed
    await assert.rejects(
      () => service.execute({
        action: 'create',
        mode: 'optimize',
        spec: baseSpec,
        evaluationBrief: 'Collision test',
        requestId: 'jit-file-01',
      }, execWithFs),
      /belongs to a supplied benchmark import/i,
    )

    // 4. Verify CREATOR_PROMPT documents both first-class modes cleanly
    assert.match(CREATOR_PROMPT, /建智能体模式/)
    assert.match(CREATOR_PROMPT, /直接执行任务模式/)
    assert.match(CREATOR_PROMPT, /create\(mode="optimize", spec, evaluationBrief\|contractFile/)
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Session optimizationPreferences deterministically enforce Evaluator settings & focus without prompt JSON', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sagemed-opt-enforce-'))
  try {
    let lastDesignPrompt = ''
    const {ctx, runtime, exec} = createMockHarness(tmp, async (opts, snap) => {
      if (opts.presetId === REVIEWER_ID) {
        lastDesignPrompt = opts.prompt
        return {
          childId: 'child-opt-design',
          status: 'completed',
          output: [{
            type: 'text',
            text: JSON.stringify({
              name: 'designed-blind-eval',
              tasks: [{
                id: 't1',
                input: 'Return {"verdict":"<val>"} to result.json.',
                outputFile: 'result.json',
                checks: [{type: 'json-field-equals', path: '/verdict', value: 'OK', role: 'quality'}],
                calibration: [
                  {output: '{"verdict":"OK"}', valid: true, quality: 1},
                  {output: '{"verdict":"NO"}', valid: true, quality: 0},
                ],
              }],
              evaluation: {protocol: 'rsi-v3', mode: 'checks', repetitions: 2, acceptancePolicy: 'quality-first'},
            }),
          }],
          modelFingerprint: snap.fingerprint,
          requestFingerprint: snap.fingerprint,
          toolCalls: [],
          elapsedMs: 10,
          usage: {complete: true, totalTokens: 50},
          evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
        }
      }
      throw new Error('Unexpected target call')
    })
    const service = new CreatorService(ctx, {root: tmp, runtime, schemaValidators: SCHEMA_VALIDATORS})
    const execOwner = {...exec, agent: {...exec.agent, session: {id: 'sess-owner'}}}
    const execOther = {...exec, agent: {...exec.agent, session: {id: 'sess-other'}}}

    service.setOptimizationPreferences({
      sessionId: 'sess-owner',
      preferences: {
        maxRounds: 5,
        patience: 2,
        timeoutMs: 300000,
        repetitions: 3,
        qualityFloor: 0.85,
        minGain: 0.05,
        acceptancePolicy: 'pareto',
        allowedChanges: ['prompts'],
        focus: '优先精简工具链路并缩短推理步数',
      },
    })

    // inspect exposes sessionOptimizationPreferences ONLY to the owning session
    const navOwner = await service.execute({action: 'inspect'}, execOwner)
    const navOther = await service.execute({action: 'inspect'}, execOther)
    assert.equal(navOwner.sessionOptimizationPreferences.maxRounds, 5)
    assert.equal(navOther.sessionOptimizationPreferences, null)

    // UI session preferences deterministically override model-guessed evaluationSettings and inject focus
    const created = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: {name: '偏好生效测试智能体', instructions: '遵循标准流程输出 JSON。', tools: ['files']},
      evaluationBrief: 'Public brief for blind evaluation.',
      evaluationSettings: {maxRounds: 1, patience: 1, repetitions: 2, timeoutMs: 60000, acceptancePolicy: 'quality-first'},
      requestId: 'opt-enforce-1',
    }, execOwner)
    const stored = service.store.get(created.experimentId)
    assert.equal(stored.contract.maxRounds, 5)
    assert.equal(stored.contract.patience, 2)
    assert.equal(stored.contract.timeoutMs, 300000)
    assert.equal(stored.contract.evaluation.repetitions, 3)
    assert.equal(stored.contract.evaluation.qualityFloor, 0.85)
    assert.equal(stored.contract.evaluation.minGain, 0.05)
    assert.equal(stored.contract.evaluation.acceptancePolicy, 'pareto')
    assert.deepEqual(stored.contract.allowedChanges, ['prompts'])
    assert.match(lastDesignPrompt, /优先精简工具链路并缩短推理步数/)

    // When UI leaves allowedChanges auto (omitted), model-supplied allowedChanges is preserved
    service.setOptimizationPreferences({
      sessionId: 'sess-owner',
      preferences: {maxRounds: 4, patience: 1, timeoutMs: null, repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first'},
    })
    const createdAuto = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: {name: '自动范围保留测试', instructions: '遵循标准流程输出 JSON。', tools: ['files']},
      evaluationBrief: 'Public brief for auto scope test.',
      evaluationSettings: {allowedChanges: ['domain-resources']},
      requestId: 'opt-enforce-2',
    }, execOwner)
    const storedAuto = service.store.get(createdAuto.experimentId)
    assert.equal(storedAuto.contract.maxRounds, 4)
    assert.equal(storedAuto.contract.timeoutMs, null)
    assert.deepEqual(storedAuto.contract.allowedChanges, ['domain-resources'])

    // Clearing preferences restores args.evaluationSettings control
    service.setOptimizationPreferences({sessionId: 'sess-owner', preferences: null})
    const createdCleared = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: {name: '清除后默认测试', instructions: '遵循标准流程输出 JSON。', tools: ['files']},
      evaluationBrief: 'Public brief after clearing.',
      evaluationSettings: {maxRounds: 2, patience: 1, repetitions: 2, timeoutMs: 120000},
      requestId: 'opt-enforce-3',
    }, execOwner)
    const storedCleared = service.store.get(createdCleared.experimentId)
    assert.equal(storedCleared.contract.maxRounds, 2)
    assert.equal(storedCleared.contract.timeoutMs, 120000)
    assert.equal(storedCleared.contract.allowedChanges, undefined)
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Pre-freeze Rubric calibration runs 1 bounded self-repair before freezing contract, preserves organizer settings, prevents double calibration, and never alters contractFile', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sagemed-prefreeze-cal-'))
  try {
    const labels = []
    let repairCalls = 0
    let calibrationCalls = 0
    const draftRubricContract = {
      name: 'initial-rubric-draft',
      tasks: [{id: 't1', input: 'Write result.json', outputFile: 'result.json', files: {'pack.json': '{"gene":"SYNG1"}'}}],
      evaluation: {
        protocol: 'rsi-v3',
        mode: 'rubric',
        rubric: 'Verify gene and canonical status.',
        criteria: [
          {id: 'gene_ok', role: 'quality', description: 'Output reports SYNG1.'},
          {id: 'numbering', role: 'quality', description: 'Output explicitly states canonical status for every candidate.'},
        ],
        calibration: [
          {taskId: 't1', output: '{"gene":"SYNG1","note":"partial"}', expected: [{id: 'gene_ok', passed: true}, {id: 'numbering', passed: true}]},
          {taskId: 't1', output: '{"gene":"WRONG","note":"missing"}', expected: [{id: 'gene_ok', passed: false}, {id: 'numbering', passed: false}]},
        ],
        repetitions: 2,
      },
    }
    const repairedRubricContract = {
      name: 'repaired-rubric-contract',
      maxRounds: 1, // Deliberately tries to weaken organizer settings; backend MUST overwrite!
      paidServices: ['unauthorized-service'], // Must be rejected if present — keep empty here and test settings override
      tasks: [{id: 't1', input: 'Write result.json', outputFile: 'result.json', files: {'pack.json': '{"gene":"SYNG1"}'}}],
      evaluation: {
        protocol: 'rsi-v3',
        mode: 'rubric',
        rubric: 'Verify gene and canonical status concisely.',
        criteria: [
          {id: 'gene_ok', role: 'quality', description: 'Output reports SYNG1.'},
          {id: 'numbering', role: 'quality', description: 'Output explicitly notes canonical status.'},
        ],
        calibration: [
          {taskId: 't1', output: '{"gene":"SYNG1","note":"canonical confirmed"}', expected: [{id: 'gene_ok', passed: true}, {id: 'numbering', passed: true}]},
          {taskId: 't1', output: '{"gene":"WRONG","note":"missing"}', expected: [{id: 'gene_ok', passed: false}, {id: 'numbering', passed: false}]},
        ],
        repetitions: 5, // Must be overwritten back to organizer setting (2)!
      },
    }
    delete repairedRubricContract.paidServices

    const {ctx, runtime, exec} = createMockHarness(tmp, async (opts, snap) => {
      labels.push(opts.label)
      if (opts.label === 'Independent evaluation design') {
        return {
          childId: 'c-design-1', status: 'completed',
          output: [{type: 'text', text: JSON.stringify(draftRubricContract)}],
          modelFingerprint: snap.fingerprint, requestFingerprint: snap.fingerprint,
          toolCalls: [], elapsedMs: 10, usage: {complete: true, totalTokens: 100},
          evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
        }
      }
      if (opts.label === 'Independent evaluation design calibration repair') {
        repairCalls++
        assert.match(opts.prompt, /numbering/, 'Repair prompt must cite the mismatched criterion')
        return {
          childId: 'c-repair-1', status: 'completed',
          output: [{type: 'text', text: JSON.stringify(repairedRubricContract)}],
          modelFingerprint: snap.fingerprint, requestFingerprint: snap.fingerprint,
          toolCalls: [], elapsedMs: 10, usage: {complete: true, totalTokens: 120},
          evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
        }
      }
      if (opts.label === 'Independent evaluator calibration') {
        calibrationCalls++
        const isPartial = opts.prompt.includes('partial')
        const isConfirmed = opts.prompt.includes('canonical confirmed')
        const criteria = isPartial
          ? [
              {id: 'gene_ok', passed: true, reason: 'SYNG1 present', evidence: ['SYNG1']},
              {id: 'numbering', passed: false, reason: 'Missing canonical status', evidence: ['partial']},
            ]
          : isConfirmed
            ? [
                {id: 'gene_ok', passed: true, reason: 'SYNG1 present', evidence: ['SYNG1']},
                {id: 'numbering', passed: true, reason: 'Canonical confirmed', evidence: ['canonical confirmed']},
              ]
            : [
                {id: 'gene_ok', passed: false, reason: 'WRONG gene', evidence: ['WRONG']},
                {id: 'numbering', passed: false, reason: 'Missing status', evidence: ['missing']},
              ]
        return {
          childId: `c-cal-${calibrationCalls}`, status: 'completed',
          output: [{type: 'text', text: JSON.stringify({criteria})}],
          modelFingerprint: snap.fingerprint, requestFingerprint: snap.fingerprint,
          toolCalls: [], elapsedMs: 10, usage: {complete: true, totalTokens: 50},
          evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
        }
      }
      if (opts.label === 'Independent rubric review') {
        return {
          childId: 'c-rubric-eval', status: 'completed',
          output: [{type: 'text', text: JSON.stringify({criteria: [
            {id: 'gene_ok', passed: true, reason: 'SYNG1 present', evidence: ['SYNG1']},
            {id: 'numbering', passed: true, reason: 'Canonical confirmed', evidence: ['canonical confirmed']},
          ]})}],
          modelFingerprint: snap.fingerprint, requestFingerprint: snap.fingerprint,
          toolCalls: [], elapsedMs: 10, usage: {complete: true, totalTokens: 40},
          evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
        }
      }
      // Target baseline run writes result.json
      fs.writeFileSync(path.join(opts.cwd, 'result.json'), '{"gene":"SYNG1","note":"canonical confirmed"}', 'utf8')
      return {
        childId: 'c-target', status: 'completed',
        output: [{type: 'text', text: 'Done'}],
        modelFingerprint: snap.fingerprint, requestFingerprint: snap.fingerprint,
        toolCalls: [], elapsedMs: 10, usage: {complete: true, totalTokens: 30},
        evidence: {modelVerified: true, toolSetFrozen: true},
      }
    })
    const service = new CreatorService(ctx, {root: tmp, runtime, schemaValidators: SCHEMA_VALIDATORS})
    const created = await service.execute({
      action: 'create',
      mode: 'optimize',
      spec: {name: '预冻结校准自修智能体', instructions: '写出 result.json。', tools: ['files']},
      evaluationBrief: 'Evaluate gene and canonical isoform reporting.',
      evaluationSettings: {maxRounds: 4, patience: 2, repetitions: 2, timeoutMs: 180000, acceptancePolicy: 'quality-first'},
      requestId: 'prefreeze-repair-01',
    }, exec)

    assert.equal(repairCalls, 1, 'Must run exactly 1 bounded calibration self-repair before creating experiment')
    assert.equal(calibrationCalls, 3, '1 failed sample + 2 repaired samples calibrated before experiment freeze')
    const exp = service.store.get(created.experimentId)
    // Organizer settings MUST override any value returned by repair call
    assert.equal(exp.contract.maxRounds, 4)
    assert.equal(exp.contract.patience, 2)
    assert.equal(exp.contract.evaluation.repetitions, 2)
    assert.equal(exp.evaluatorCalibration?.status, 'passed')
    assert.equal(exp.evaluatorCalibrationHistory?.length, 1)

    // Privacy check: publicExperiment strips calibration history & private sample outputs
    const pub = publicExperiment(exp)
    assert.equal(pub.evaluatorCalibrationHistory, undefined)
    assert.equal(JSON.stringify(pub).includes('canonical confirmed'), false)
    assert.equal(JSON.stringify(pub).includes('partial'), false)

    // Usage check before evaluate: 100 (design1) + 50 (failed cal) + 120 (repair) + 50 + 50 (passed cal) = 370 (zero double-counting!)
    const usagePre = experimentUsage(exp)
    assert.equal(usagePre.complete, true)
    assert.equal(usagePre.totalTokens, 370)

    // Installing & running evaluate MUST reuse passed pre-freeze calibration with 0 extra calibration calls!
    await service.execute({action: 'install', experimentId: created.experimentId, versionId: 'v1'}, exec)
    const calCountBeforeEval = calibrationCalls
    const baseEval = await service.execute({action: 'evaluate', experimentId: created.experimentId, versionId: 'v1'}, exec)
    assert.equal(calibrationCalls, calCountBeforeEval, 'evaluate() must reuse pre-freeze passed calibration without re-running')
    assert.equal(baseEval.attempt.candidateSummary.quality, 1)

    // 2. If BOTH initial calibration AND self-repair fail, NO experiment is created!
    const failCountBefore = Object.keys(service.store.state.experiments).length
    const {ctx: ctxFail, runtime: rtFail, exec: execFail} = createMockHarness(tmp, async (opts, snap) => {
      if (opts.label === 'Independent evaluation design' || opts.label === 'Independent evaluation design calibration repair') {
        return {
          childId: 'c-bad-design', status: 'completed',
          output: [{type: 'text', text: JSON.stringify(draftRubricContract)}],
          modelFingerprint: snap.fingerprint, requestFingerprint: snap.fingerprint,
          toolCalls: [], elapsedMs: 10, usage: {complete: true, totalTokens: 80},
          evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
        }
      }
      return {
        childId: 'c-bad-cal', status: 'completed',
        output: [{type: 'text', text: JSON.stringify({criteria: [
          {id: 'gene_ok', passed: true, reason: 'ok', evidence: ['SYNG1']},
          {id: 'numbering', passed: false, reason: 'mismatch', evidence: ['partial']},
        ]})}],
        modelFingerprint: snap.fingerprint, requestFingerprint: snap.fingerprint,
        toolCalls: [], elapsedMs: 10, usage: {complete: true, totalTokens: 40},
        evidence: {modelVerified: true, toolSetFrozen: true, readOnlyReview: true, toolSet: []},
      }
    })
    const svcFail = new CreatorService(ctxFail, {root: fs.mkdtempSync(path.join(tmp, 'fail-')), runtime: rtFail, schemaValidators: SCHEMA_VALIDATORS})
    await assert.rejects(
      () => svcFail.execute({
        action: 'create', mode: 'optimize',
        spec: {name: '双次失败不建实验', instructions: 'ok', tools: ['files']},
        evaluationBrief: 'Always failing rubric.', requestId: 'fail-both-01',
      }, execFail),
      /Evaluator did not complete/,
    )
    assert.equal(Object.keys(svcFail.store.state.experiments).length, 0, 'Failed pre-freeze calibration must not allocate an experiment')
    assert.ok(failCountBefore >= 1)
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Dual-layer DSH Schema defense: lossless type-array/nullable/anyOf downgrade passes real DSH validator, while source-contract rejects un-downgradable errors', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sagemed-schema-guard-'))
  try {
    const modFile = path.join(tmp, 'guard.mjs')
    fs.writeFileSync(modFile, TOOL_GUARD_MODULE, 'utf8')
    const {wrapToolsService} = await import(pathToFileURL(modFile).href)

    // Load real installed @deepseek-ai/dsh-tools validator when available on host; fall back to strict subset verifier
    let assertSupportedJsonSchema, assertObjectJsonSchema
    const hostSchemaPath = path.join(os.homedir(), '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'types', 'json-schema.js')
    if (fs.existsSync(hostSchemaPath)) {
      const dshSchema = await import(pathToFileURL(hostSchemaPath).href)
      assertSupportedJsonSchema = dshSchema.assertSupportedJsonSchema
      assertObjectJsonSchema = dshSchema.assertObjectJsonSchema
    } else {
      assertSupportedJsonSchema = s => {
        const walk = n => {
          if (!n || typeof n !== 'object') return
          if (Array.isArray(n.type)) throw new Error('type array unsupported')
          if (Object.hasOwn(n, 'nullable') || Object.hasOwn(n, 'anyOf')) throw new Error('nullable/anyOf unsupported')
          if (n.properties) Object.values(n.properties).forEach(walk)
          if (n.items) walk(n.items)
          if (n.oneOf) n.oneOf.forEach(walk)
        }
        walk(s)
      }
      assertObjectJsonSchema = assertSupportedJsonSchema
    }

    let registered = null
    const wrappedTools = wrapToolsService({register: def => { registered = def; return () => {} }})
    wrappedTools.register({
      name: 'protein_lookup',
      description: 'Test nullable/type-array/anyOf normalization',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {type: 'string', minLength: 1},
          upi: {type: ['string', 'null'], description: 'Optional UniParc ID'},
          limit: {type: ['integer', 'number', 'null'], minimum: 1},
          status: {type: 'string', nullable: true, enum: ['active', 'obsolete']},
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['upi', 'firstDiff', 'verdict', 'meta'],
          properties: {
            upi: {type: ['string', 'null'], description: 'UniParc accession or null'},
            firstDiff: {type: ['integer', 'null']},
            verdict: {type: ['string', 'null'], enum: ['benign', 'pathogenic', null]},
            meta: {anyOf: [{type: 'object', properties: {id: {type: 'string'}}, additionalProperties: false}, {type: 'null'}]},
          },
        },
        render: (_args, val) => JSON.stringify(val),
      },
      async execute(args) { return {upi: args.upi ?? null, firstDiff: null, verdict: null, meta: null} },
    })

    // Output schema MUST pass REAL DSH assertSupportedJsonSchema & assertObjectJsonSchema with ZERO errors!
    assert.doesNotThrow(() => assertSupportedJsonSchema(registered.output.schema))
    assert.doesNotThrow(() => assertObjectJsonSchema(registered.output.schema))
    assert.deepEqual(registered.output.schema.properties.upi.oneOf, [{type: 'string'}, {type: 'null'}])
    assert.deepEqual(registered.output.schema.properties.verdict.oneOf, [{type: 'string', enum: ['benign', 'pathogenic']}, {type: 'null'}])
    // Parameters keep minimum/minLength while downgrading type arrays to oneOf
    assert.equal(registered.parameters.properties.query.minLength, 1)
    assert.equal(registered.parameters.properties.limit.oneOf.find(b => b.type === 'number').minimum, 1)
    assert.deepEqual(registered.parameters.properties.status.oneOf, [{type: 'string', enum: ['active', 'obsolete']}, {type: 'null'}])

    // Static source-contract.js: allows downgradable type:['string','null'], rejects truly un-downgradable errors!
    assert.doesNotThrow(() => assertSourceContract({
      customPlugins: [{name: '$bundle', phase: 'agent'}],
      files: {
        'index.js': `export const inject = ['tools']; export function apply(ctx) { ctx.tools.register({ name: 'ok_tool', parameters: { type: 'object', properties: { x: { type: ['string', 'null'] } }, required: ['x'] }, output: { schema: { type: 'object', properties: { upi: { type: ['string', 'null'] } }, required: ['upi'], additionalProperties: false }, render: (_a, r) => [{ type: 'text', text: JSON.stringify(r) }] }, async execute() { return { upi: null } } }) }`,
      },
    }))
    assert.throws(() => assertSourceContract({
      customPlugins: [{name: '$bundle', phase: 'agent'}],
      files: {
        'index.js': `export const inject = ['tools']; export function apply(ctx) { ctx.tools.register({ name: 'bad_req', parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['missing_key'] }, output: { schema: { type: 'object', properties: { a: { type: 'string', pattern: '^[a-z]+$' } }, additionalProperties: { type: 'string' } }, render: (_a, r) => [] }, async execute() { return {} } }) }`,
      },
    }), /INVALID_TOOL_SCHEMA/)
    assert.throws(() => assertSourceContract({
      customPlugins: [{name: '$bundle', phase: 'agent'}],
      files: {
        'index.js': `export const inject = ['tools']; export function apply(ctx) { ctx.tools.register({ name: 'no_exec', output: { schema: { type: 'object' } } }) }`,
      },
    }), /INVALID_TOOL_DEFINITION/)
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Slim CREATOR_PROMPT and model-facing receipt projection strip internal compliance noise while keeping operational fields', () => {
  assert.ok(Buffer.byteLength(CREATOR_PROMPT, 'utf8') < 10000, `CREATOR_PROMPT should stay slim (<10KB), got ${Buffer.byteLength(CREATOR_PROMPT, 'utf8')} bytes`)
  assert.match(CREATOR_PROMPT, /面向用户的回复风格/)

  const raw = {
    experimentId: 'exp-123',
    versionId: 'v1',
    status: 'pending',
    scientificValidation: false,
    evidenceLevel: 'task-execution-not-comparative-evaluation',
    requestDigest: 'abc123',
    authorizationScope: 'scope-xyz',
    documentDigest: 'doc-1',
    bundleDigest: 'bun-1',
    contractDigest: 'con-1',
    evaluatorBoundary: 'long text',
    monetaryLimitEnforced: false,
    usage: {runs: 2, totalTokens: 500, complete: true, scope: 'long disclaimer text'},
    nested: {evidenceLevel: 'task-specific-receipt', ok: true},
    next: 'Await user Save click in plugin UI.',
  }
  const projected = projectCreatorReceiptForModel(raw)
  assert.equal(projected.experimentId, 'exp-123')
  assert.equal(projected.versionId, 'v1')
  assert.equal(projected.status, 'pending')
  assert.equal(projected.next, 'Await user Save click in plugin UI.')
  assert.equal(projected.usage.totalTokens, 500)
  assert.equal(projected.usage.scope, undefined)
  assert.equal(projected.nested.ok, true)
  assert.equal(projected.nested.evidenceLevel, undefined)
  for (const noisy of ['scientificValidation', 'evidenceLevel', 'requestDigest', 'authorizationScope', 'documentDigest', 'bundleDigest', 'contractDigest', 'evaluatorBoundary', 'monetaryLimitEnforced']) {
    assert.equal(Object.hasOwn(projected, noisy), false, `Model projection must omit ${noisy}`)
  }
  // Original stored receipt MUST remain untouched!
  assert.equal(raw.scientificValidation, false)
  assert.equal(raw.contractDigest, 'con-1')
})
