import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { CreatorService } from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import { createHash } from 'node:crypto'
import { registerCreatorTools, promptBenchmarkTool } from '../../integrations/shusheng-qingnang/lib/creator/tools.js'
import { REVIEWER_ID, STANDARD_ID, validateContract } from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import { loadValidationPools, selectValidationPoolContract } from '../../integrations/shusheng-qingnang/lib/creator/validation-pool.js'
import { buildDeterministicCriticFeedback } from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import { evaluateCellToolEvidence } from '../../integrations/shusheng-qingnang/lib/creator/tool-evidence.js'

const SNAPSHOT = {
  schemaVersion: 1,
  instanceId: 'inst-fixture',
  environmentRevision: 0,
  config: { provider: 'mock', model: 'mock-p1', maxTokens: 16384 },
  fingerprint: 'fp-fixture-001',
}

function makeIsolatedHarness({ onRun, root } = {}) {
  const presets = new Map()
  const registeredTools = new Map()
  const ctx = {
    tools: {
      register(def) {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      },
    },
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
      return { application: 'applied', changed: true }
    },
    run: async opts => {
      const res = await onRun(opts)
      // Emit authentic DSH native tool/call and tool/result events onto onEvent when provided
      if (typeof opts.onEvent === 'function') {
        let seq = 1
        opts.onEvent({ seq: seq++, type: 'agent/start', data: { presetId: opts.presetId } })
        for (const ev of res.rawEvents ?? []) {
          opts.onEvent({ seq: seq++, ...ev })
        }
        opts.onEvent({ seq: seq++, type: 'agent/end', data: { status: res.status ?? 'completed' } })
      }
      return {
        childId: 'child-' + Math.random().toString(16).slice(2, 10),
        status: res.status ?? 'completed',
        output: res.output ?? [{ type: 'text', text: res.text ?? '{}' }],
        usage: {
          inputTokens: res.inputTokens ?? 100,
          outputTokens: res.outputTokens ?? 50,
          totalTokens: res.totalTokens ?? 150,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          requests: 1,
          reportedRequests: 1,
          reportedMessages: 1,
          auxiliaryRequests: 0,
          complete: true,
          cost: null,
          currency: null,
          source: 'llm/stream',
        },
        modelFingerprint: SNAPSHOT.fingerprint,
        requestFingerprint: opts.modelSnapshot?.fingerprint ?? SNAPSHOT.fingerprint,
        toolCalls: res.toolCalls ?? [],
        elapsedMs: res.elapsedMs ?? 120,
        evidence: {
          modelVerified: true,
          toolSetFrozen: true,
          toolContractVerified: true,
          executionMode: opts.executionMode ?? 'comparison',
        },
      }
    },
  }
  return { ctx, runtime, presets, registeredTools }
}

const SYNTH_DOMAIN_TOOL_SRC = `export const name = 'synth-lookup'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({
    name: 'synth_record_lookup',
    description: 'Synthetic domain record lookup',
    parameters: { type: 'object', additionalProperties: false, properties: { key: { type: 'string' } } },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async () => ({ ok: true })
  })
}
`

function makeSettledToolPair({ callId, name, args, resultText, isError = false, observation }) {
  return {
    rawEvents: [
      { type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } },
      { type: 'tool/result', data: { message: { toolCallId: callId, isError, content: [{ type: 'text', text: resultText }] } } },
    ],
    toolCall: {
      callId,
      name,
      status: isError ? 'failed' : 'completed',
      isError,
      settled: true,
      observation: observation ?? { reportedOutcome: isError ? 'failure' : 'success' },
      privateEvidence: { argumentsText: JSON.stringify(args), resultText },
    },
  }
}

test('P1-1: Tool evidence is frozen as a hard promotion precondition across zero-calls, failed-connect, irrelevant-calls, unsettled-events, partial-cells, and positive-gain cases; closed-book & legacy retain original semantics', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p1-item1-'))
  try {
    let scenario = 'baseline-valid-05'
    let partialCellIndex = 0
    const { ctx, runtime } = makeIsolatedHarness({
      root: tmp,
      onRun: async opts => {
        if (opts.presetId === REVIEWER_ID) {
          return { text: JSON.stringify({ allowed: true, violationCategories: [], diffRefs: [], reason: 'Clean bounded edit.', issues: [] }) }
        }
        const isTaskA = opts.prompt.includes('SYN-ITEM-101')
        const subject = isTaskA ? 'SYN-ITEM-101' : 'SYN-ITEM-202'
        const expectedVal = isTaskA ? 'ALPHA_OK' : 'BETA_OK'
        const isParentBranch = opts.cwd.includes(`${path.sep}parent${path.sep}`) || opts.cwd.includes('/parent/')
        const isBaselineOrParent = scenario === 'baseline-valid-05' || isParentBranch

        if (isBaselineOrParent) {
          // Baseline v1: verified tool evidence on both tasks, scores 0.5 (Task A right, Task B wrong)
          const pair = makeSettledToolPair({
            callId: `call-base-${subject}`,
            name: 'synth_record_lookup',
            args: { key: subject },
            resultText: JSON.stringify({ ok: true, id: subject, code: isTaskA ? 'ALPHA_OK' : 'BETA_PARTIAL' }),
          })
          return {
            text: JSON.stringify({ code: isTaskA ? 'ALPHA_OK' : 'WRONG_VAL' }),
            rawEvents: pair.rawEvents,
            toolCalls: [pair.toolCall],
          }
        }

        if (scenario === 'zero-calls-full-score') {
          return { text: JSON.stringify({ code: expectedVal }), rawEvents: [], toolCalls: [] }
        }
        if (scenario === 'failed-connection-full-score') {
          const connCallId = `conn-${subject}`
          return {
            text: JSON.stringify({ code: expectedVal }),
            rawEvents: [
              { type: 'tool/call', data: { callId: connCallId, name: 'medical_mcp_connect', arguments: '{}' } },
              { type: 'tool/result', data: { message: { toolCallId: connCallId, isError: true, content: [{ type: 'text', text: '{"ok":false,"error":"connection refused"}' }] } } },
            ],
            toolCalls: [{
              callId: connCallId,
              name: 'medical_mcp_connect',
              status: 'failed',
              isError: true,
              settled: true,
              observation: { connectionStatus: 'failed', reportedOutcome: 'failure' },
            }],
          }
        }
        if (scenario === 'request-a-return-b-full-score') {
          // An echoed request or related ID cannot prove that the primary record matches.
          const wrongId = isTaskA ? 'SYN-ITEM-202' : 'SYN-ITEM-101'
          const pair = makeSettledToolPair({
            callId: `c-reqa-retb-${subject}`,
            name: 'synth_record_lookup',
            args: { key: subject },
            resultText: JSON.stringify({
              ok: true,
              requested: subject,
              url: `https://example.invalid/items/${subject}`,
              id: wrongId,
              relatedItem: { id: subject },
              relatedItemId: subject,
              parentId: subject,
              label: `fallback for ${subject}`,
              code: expectedVal,
            }),
          })
          return {
            text: JSON.stringify({ code: expectedVal }),
            rawEvents: pair.rawEvents,
            toolCalls: [pair.toolCall],
          }
        }
        if (scenario === 'prefix-collision-and-missing-id-full-score') {
          // Prefix collision (SYN-ITEM-1010 vs SYN-ITEM-101) AND JSON result lacking any structured identity field -> MUST NOT pass!
          const pPrefix = makeSettledToolPair({
            callId: `c-prefix-${subject}`,
            name: 'synth_record_lookup',
            args: { key: subject },
            resultText: JSON.stringify({ ok: true, id: `${subject}0`, code: expectedVal }),
          })
          const pNoId = makeSettledToolPair({
            callId: `c-noid-${subject}`,
            name: 'synth_record_lookup',
            args: { key: subject },
            resultText: JSON.stringify({ ok: true, value: expectedVal, note: `looked up ${subject}` }),
          })
          return {
            text: JSON.stringify({ code: expectedVal }),
            rawEvents: [...pPrefix.rawEvents, ...pNoId.rawEvents],
            toolCalls: [pPrefix.toolCall, pNoId.toolCall],
          }
        }
        if (scenario === 'irrelevant-and-wrong-subject-full-score') {
          // 1 generic tool + 1 allowed domain tool returning UNRELATED subject data + 1 business-failed call
          const pGeneric = makeSettledToolPair({ callId: `c-read-${subject}`, name: 'read', args: { path: 'a.txt' }, resultText: 'hello' })
          const pWrongSubj = makeSettledToolPair({ callId: `c-wrong-${subject}`, name: 'synth_record_lookup', args: { key: 'UNRELATED-999' }, resultText: JSON.stringify({ ok: true, id: 'UNRELATED-999', code: 'NOPE' }) })
          const pBizFail = makeSettledToolPair({ callId: `c-fail-${subject}`, name: 'synth_record_lookup', args: { key: subject }, resultText: JSON.stringify({ ok: false, error: 'backend timeout' }) })
          return {
            text: JSON.stringify({ code: expectedVal }),
            rawEvents: [...pGeneric.rawEvents, ...pWrongSubj.rawEvents, ...pBizFail.rawEvents],
            toolCalls: [pGeneric.toolCall, pWrongSubj.toolCall, pBizFail.toolCall],
          }
        }
        if (scenario === 'forged-unsettled-full-score') {
          // Claims toolCall in summary, but ZERO tool/call & tool/result events in raw events.jsonl!
          return {
            text: JSON.stringify({ code: expectedVal }),
            rawEvents: [],
            toolCalls: [{
              callId: `forged-${subject}`,
              name: 'synth_record_lookup',
              status: 'completed',
              isError: false,
              settled: true,
              observation: { reportedOutcome: 'success' },
              privateEvidence: { argumentsText: JSON.stringify({ key: subject }), resultText: JSON.stringify({ ok: true, id: subject }) },
            }],
          }
        }
        if (scenario === 'partial-cells-missing-evidence') {
          // 2 tasks x 2 reps = 4 cells; first 3 cells have valid settled tool evidence, 4th cell has zero calls!
          partialCellIndex++
          if (partialCellIndex === 4) {
            return { text: JSON.stringify({ code: expectedVal }), rawEvents: [], toolCalls: [] }
          }
          const pair = makeSettledToolPair({
            callId: `call-part-${partialCellIndex}`,
            name: 'synth_record_lookup',
            args: { key: subject },
            resultText: JSON.stringify({ ok: true, id: subject, code: expectedVal }),
          })
          return {
            text: JSON.stringify({ code: expectedVal }),
            rawEvents: pair.rawEvents,
            toolCalls: [pair.toolCall],
          }
        }
        if (scenario === 'valid-evidence-no-gain') {
          const pair = makeSettledToolPair({
            callId: `call-nogain-${subject}`,
            name: 'synth_record_lookup',
            args: { key: subject },
            resultText: JSON.stringify({ ok: true, id: subject, code: isTaskA ? 'ALPHA_OK' : 'BETA_PARTIAL' }),
          })
          return {
            text: JSON.stringify({ code: isTaskA ? 'ALPHA_OK' : 'WRONG_VAL' }),
            rawEvents: pair.rawEvents,
            toolCalls: [pair.toolCall],
          }
        }
        if (scenario === 'valid-evidence-positive-gain') {
          const pair = makeSettledToolPair({
            callId: `call-win-${subject}`,
            name: 'synth_record_lookup',
            args: { key: subject },
            resultText: JSON.stringify({ ok: true, id: subject, code: expectedVal }),
          })
          return {
            text: JSON.stringify({ code: expectedVal }),
            rawEvents: pair.rawEvents,
            toolCalls: [pair.toolCall],
          }
        }
        throw new Error(`Unknown scenario ${scenario}`)
      },
    })

    const service = new CreatorService(ctx, { root: tmp, selfName: 'sagemed-harness', runtime, parseYaml: async t => JSON.parse(t), builtinValidationPoolPath: null, publicGrounderFetch: null })
    const exec = { agent: { session: { id: 'sess-p1-1' } } }

    const contract = {
      name: 'p1-tool-evidence-contract',
      maxRounds: 10,
      patience: 10,
      timeoutMs: null,
      evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
      tasks: [
        {
          id: 'synth-case-01',
          input: 'Look up synthetic record SYN-ITEM-101 using domain lookup tool and return JSON {"code": "..."}.',
          files: {},
          outputFile: null,
          toolEvidence: {
            required: true,
            minCalls: 1,
            allowedCapabilities: ['bundle', 'mcp'],
            requiredSubjects: ['SYN-ITEM-101'],
            requireResultMatch: true,
          },
          checks: [{ type: 'json-field-equals', path: '/code', value: 'ALPHA_OK', role: 'quality' }],
          calibration: [
            { output: JSON.stringify({ code: 'ALPHA_OK' }), valid: true, quality: 1 },
            { output: JSON.stringify({ code: 'WRONG_VAL' }), valid: true, quality: 0 },
          ],
        },
        {
          id: 'synth-case-02',
          input: 'Look up synthetic record SYN-ITEM-202 using domain lookup tool and return JSON {"code": "..."}.',
          files: {},
          outputFile: null,
          toolEvidence: {
            required: true,
            minCalls: 1,
            allowedCapabilities: ['bundle', 'mcp'],
            requiredSubjects: ['SYN-ITEM-202'],
            requireResultMatch: true,
          },
          checks: [{ type: 'json-field-equals', path: '/code', value: 'BETA_OK', role: 'quality' }],
          calibration: [
            { output: JSON.stringify({ code: 'BETA_OK' }), valid: true, quality: 1 },
            { output: JSON.stringify({ code: 'WRONG_VAL' }), valid: true, quality: 0 },
          ],
        },
      ],
    }

    const created = await service.execute({
      action: 'create',
      mode: 'optimize',
      contract,
      spec: {
        name: 'Synth Lookup Agent',
        instructions: 'Use synth_record_lookup to resolve synthetic IDs.',
        tools: ['files'],
        files: { 'index.mjs': SYNTH_DOMAIN_TOOL_SRC },
        customPlugins: [{ name: '$bundle', phase: 'agent', config: {} }],
      },
    }, exec)

    // Frozen capabilityBindings auto-derived & frozen into contract!
    const storedExp = service.store.get(created.experimentId)
    assert.deepEqual(storedExp.contract.capabilityBindings, { bundle: true, web: false })

    await service.execute({ action: 'install', experimentId: created.experimentId, versionId: 'v1' }, exec)
    const baseEval = await service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: 'v1' }, exec)
    assert.equal(baseEval.currentVersionId, 'v1')
    assert.equal(baseEval.attempt.decision.answerScore.candidate, 0.5)
    assert.equal(baseEval.attempt.decision.evidenceStatus.required, true)
    assert.equal(baseEval.attempt.decision.evidenceStatus.candidate, 'passed')
    assert.equal(baseEval.attempt.decision.evidenceStatus.requiredCells, 4)
    assert.equal(baseEval.attempt.decision.evidenceStatus.passedCells, 4)

    const runCandidate = async (nextScenario, tag) => {
      scenario = nextScenario
      partialCellIndex = 0
      const staged = await service.execute({
        action: 'stage',
        experimentId: created.experimentId,
        instructionsPatch: { oldString: 'Use synth_record_lookup to resolve synthetic IDs.', newString: `Use synth_record_lookup to resolve synthetic IDs. Variant ${tag}.` },
        proposal: { hypothesis: `H-${tag}`, changeSummary: `C-${tag}`, expectedEffect: `E-${tag}` },
      }, exec)
      await service.execute({ action: 'install', experimentId: created.experimentId, versionId: staged.version.id }, exec)
      return service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: staged.version.id }, exec)
    }

    // Case 1: Full answer score (1.0) with ZERO tool calls -> MUST NOT promote
    const zeroCalls = await runCandidate('zero-calls-full-score', 'zero')
    assert.equal(zeroCalls.attempt.decision.answerScore.candidate, 1)
    assert.equal(zeroCalls.attempt.decision.evidenceStatus.candidate, 'failed')
    assert.equal(zeroCalls.attempt.decision.evidenceStatus.passedCells, 0)
    assert.equal(zeroCalls.attempt.decision.accepted, false)
    assert.equal(zeroCalls.attempt.decision.outcome, 'rejected')
    assert.equal(zeroCalls.currentVersionId, 'v1')

    // Case 2: Full answer score (1.0) with FAILED MCP connection -> MUST NOT promote
    const failedConn = await runCandidate('failed-connection-full-score', 'connfail')
    assert.equal(failedConn.attempt.decision.answerScore.candidate, 1)
    assert.equal(failedConn.attempt.decision.evidenceStatus.candidate, 'failed')
    assert.equal(failedConn.attempt.candidate[0].toolEvidence.reasons.includes('tool-connection-failed'), true)
    assert.equal(failedConn.attempt.decision.accepted, false)
    assert.equal(failedConn.currentVersionId, 'v1')

    // Case 3: Full answer score (1.0) with Request-A / Return-B (wrong record id despite matching request args & echoed fields) -> MUST NOT promote
    const reqARetB = await runCandidate('request-a-return-b-full-score', 'reqa-retb')
    assert.equal(reqARetB.attempt.decision.answerScore.candidate, 1)
    assert.equal(reqARetB.attempt.decision.evidenceStatus.candidate, 'failed')
    assert.equal(reqARetB.attempt.decision.evidenceStatus.passedCells, 0)
    assert.ok(reqARetB.attempt.candidate.every(row => row.toolEvidence.passed === false && row.toolEvidence.reasons.includes('tool-result-does-not-correspond-to-task')))
    assert.equal(reqARetB.attempt.decision.accepted, false)
    assert.equal(reqARetB.attempt.decision.outcome, 'rejected')
    assert.equal(reqARetB.currentVersionId, 'v1')

    // Case 3b: Prefix collision (SYN-ITEM-1010) and missing structured identity field -> MUST NOT promote
    const prefixAndNoId = await runCandidate('prefix-collision-and-missing-id-full-score', 'prefix-noid')
    assert.equal(prefixAndNoId.attempt.decision.answerScore.candidate, 1)
    assert.equal(prefixAndNoId.attempt.decision.evidenceStatus.candidate, 'failed')
    assert.equal(prefixAndNoId.attempt.decision.accepted, false)
    assert.equal(prefixAndNoId.currentVersionId, 'v1')

    // Case 4: Full answer score (1.0) with irrelevant/business-failed/wrong-subject calls -> MUST NOT promote
    const irrelevant = await runCandidate('irrelevant-and-wrong-subject-full-score', 'irrel')
    assert.equal(irrelevant.attempt.decision.answerScore.candidate, 1)
    assert.equal(irrelevant.attempt.decision.evidenceStatus.candidate, 'failed')
    assert.equal(irrelevant.attempt.candidate[0].toolEvidence.failedBusinessCallCount, 1)
    assert.equal(irrelevant.attempt.candidate[0].toolEvidence.unmatchedResultCallCount, 1)
    assert.equal(irrelevant.attempt.decision.accepted, false)
    assert.equal(irrelevant.currentVersionId, 'v1')

    // Case 5: Forged tool call absent from native events.jsonl -> MUST NOT promote
    const forged = await runCandidate('forged-unsettled-full-score', 'forged')
    assert.equal(forged.attempt.decision.answerScore.candidate, 1)
    assert.equal(forged.attempt.decision.evidenceStatus.candidate, 'failed')
    assert.equal(forged.attempt.candidate[0].toolEvidence.settlementVerified, false)
    assert.equal(forged.attempt.decision.accepted, false)
    assert.equal(forged.currentVersionId, 'v1')

    // Case 6: Partial cells missing evidence (3/4 passed, 1/4 missing) -> MUST NOT promote
    const partial = await runCandidate('partial-cells-missing-evidence', 'partial')
    assert.equal(partial.attempt.decision.answerScore.candidate, 1)
    assert.equal(partial.attempt.decision.evidenceStatus.candidate, 'partial')
    assert.equal(partial.attempt.decision.evidenceStatus.requiredCells, 4)
    assert.equal(partial.attempt.decision.evidenceStatus.passedCells, 3)
    assert.equal(partial.attempt.candidateSummary.evidence.missingCells.length, 1)
    assert.equal(partial.attempt.decision.accepted, false)
    assert.equal(partial.currentVersionId, 'v1')

    // Case 7: Valid evidence (4/4) with NO positive gain (0.5 vs 0.5) -> MUST NOT promote
    const noGain = await runCandidate('valid-evidence-no-gain', 'nogain')
    assert.equal(noGain.attempt.decision.answerScore.candidate, 0.5)
    assert.equal(noGain.attempt.decision.evidenceStatus.candidate, 'passed')
    assert.equal(noGain.attempt.decision.accepted, false)
    assert.equal(noGain.currentVersionId, 'v1')

    // Case 8: Valid evidence (4/4) WITH positive gain (0.5 -> 1.0) -> PROMOTES!
    const promoted = await runCandidate('valid-evidence-positive-gain', 'win')
    assert.equal(promoted.attempt.decision.answerScore.parent, 0.5)
    assert.equal(promoted.attempt.decision.answerScore.candidate, 1)
    assert.equal(promoted.attempt.decision.evidenceStatus.candidate, 'passed')
    assert.equal(promoted.attempt.decision.evidenceStatus.passedCells, 4)
    assert.equal(promoted.attempt.decision.accepted, true)
    assert.equal(promoted.attempt.decision.outcome, 'accepted')
    assert.equal(promoted.currentVersionId, 'v10')
    if (process.env.P1_ITEM1_EVENT_LOG) {
      const promotedAttempt = service.store.get(created.experimentId).attempts.at(-1)
      const cell0 = promotedAttempt.candidate[0]
      const rawCellEventsPath = path.join(cell0.evidenceDirectory, `${path.basename(cell0.cwd)}.events.jsonl`)
      await fs.mkdir(path.dirname(process.env.P1_ITEM1_EVENT_LOG), { recursive: true })
      await fs.copyFile(rawCellEventsPath, process.env.P1_ITEM1_EVENT_LOG)
    }

    // Case 8: Closed-book task & historical rsi-v2 contract (no toolEvidence) retain original semantics (0 calls still promotes!)
    const closedContract = {
      name: 'closed-book-legacy',
      maxRounds: 3,
      patience: 2,
      timeoutMs: null,
      evaluation: { protocol: 'rsi-v2', mode: 'checks', repetitions: 1, qualityFloor: 0.5, minGain: 0.01, acceptancePolicy: 'pareto' },
      tasks: [{
        id: 'closed-1',
        input: 'Return JSON {"ans":"OK"} from closed-book reasoning.',
        files: {},
        outputFile: null,
        checks: [{ type: 'json-field-equals', path: '/ans', value: 'OK', required: true }],
        calibration: [
          { output: JSON.stringify({ ans: 'OK' }), valid: true, quality: 1 },
          { output: JSON.stringify({ ans: 'NO' }), valid: false, quality: 0 },
        ],
      }],
    }
    let cbPhase = 'v1'
    const { ctx: cbCtx, runtime: cbRuntime } = makeIsolatedHarness({
      root: tmp,
      onRun: async opts => {
        if (opts.presetId === REVIEWER_ID) return { text: JSON.stringify({ allowed: true, violationCategories: [], diffRefs: [], reason: 'ok', issues: [] }) }
        const isV1 = cbPhase === 'v1' || opts.cwd.includes(`${path.sep}parent${path.sep}`) || opts.cwd.includes('/parent/')
        return { text: JSON.stringify({ ans: 'OK' }), totalTokens: isV1 ? 300 : 120, inputTokens: isV1 ? 200 : 80, outputTokens: isV1 ? 100 : 40, rawEvents: [], toolCalls: [] }
      },
    })
    const cbService = new CreatorService(cbCtx, { root: tmp, selfName: 'sagemed-harness', runtime: cbRuntime, parseYaml: async t => JSON.parse(t), builtinValidationPoolPath: null, publicGrounderFetch: null })
    const cbCreated = await cbService.execute({
      action: 'create',
      mode: 'optimize',
      contract: closedContract,
      spec: { name: 'Closed Book', instructions: 'Reason directly.', tools: [] },
    }, exec)
    assert.equal(cbService.store.get(cbCreated.experimentId).contract.capabilityBindings, undefined)
    await cbService.execute({ action: 'install', experimentId: cbCreated.experimentId, versionId: 'v1' }, exec)
    const cbBase = await cbService.execute({ action: 'evaluate', experimentId: cbCreated.experimentId, versionId: 'v1' }, exec)
    assert.equal(cbBase.attempt.decision.evidenceStatus.required, false)
    assert.equal(cbBase.attempt.decision.evidenceStatus.candidate, 'not-required')
    const cbV2 = await cbService.execute({
      action: 'stage',
      experimentId: cbCreated.experimentId,
      instructionsPatch: { oldString: 'Reason directly.', newString: 'Reason directly and concisely.' },
      proposal: { hypothesis: 'Shorter reply', changeSummary: 'Trim wording', expectedEffect: 'Lower tokens' },
    }, exec)
    await cbService.execute({ action: 'install', experimentId: cbCreated.experimentId, versionId: cbV2.version.id }, exec)
    cbPhase = 'v2'
    const cbEval2 = await cbService.execute({ action: 'evaluate', experimentId: cbCreated.experimentId, versionId: cbV2.version.id }, exec)
    assert.equal(cbEval2.attempt.decision.accepted, true, 'Closed-book legacy contract must still promote with zero tool calls')
    assert.equal(cbEval2.attempt.decision.evidenceStatus.required, false)

    // Case 9: Direct primary-record contract matrix on evaluateCellToolEvidence
    const checkEvidencePayload = (subjects, payload) => evaluateCellToolEvidence({
      task: { id: 'm1', input: 'Query item', toolEvidence: { required: true, minCalls: 1, allowedCapabilities: ['bundle', 'http-api'], requiredSubjects: subjects, requireResultMatch: true } },
      contract: { capabilityBindings: { bundle: true, web: true } },
      run: { toolCalls: [{ callId: 'c1', name: 'qa_lookup', status: 'completed', settled: true, isError: false, privateEvidence: { argumentsText: JSON.stringify({ id: subjects[0] }), resultText: JSON.stringify(payload) } }] },
    })
    assert.equal(checkEvidencePayload(['QA-ITEM-1'], { ok: true, id: 'QA-ITEM-2', relatedItem: { id: 'QA-ITEM-1' } }).passed, false, 'Top-level primary B with relatedItem A must fail')
    assert.equal(checkEvidencePayload(['QA-ITEM-1'], { ok: true, record: { id: 'QA-ITEM-2', relatedItem: { id: 'QA-ITEM-1' } } }).passed, false, 'Enveloped primary B with relatedItem A must fail')
    assert.equal(checkEvidencePayload(['QA-ITEM-1'], { ok: true, items: [{ id: 'QA-ITEM-2', relatedItem: { id: 'QA-ITEM-1' } }] }).passed, false, 'Collection primary B with relatedItem A must fail')
    assert.equal(checkEvidencePayload(['QA-ITEM-1'], { ok: true, relatedItem: { id: 'QA-ITEM-1' } }).passed, false, 'Only relatedItem without primary record must fail')
    assert.equal(checkEvidencePayload(['QA-ITEM-1'], { ok: true, id: 'QA-ITEM-2', relatedItemId: 'QA-ITEM-1', parentId: 'QA-ITEM-1' }).passed, false, 'Relational scalar IDs must not override primary id B')
    assert.equal(checkEvidencePayload(['P29033', 'GJB2'], { primaryAccession: 'P99999', genes: [{ geneName: { value: 'OTHER' } }], uniProtKBCrossReferences: [{ id: 'P29033' }] }).passed, false, 'UniProt cross-references on wrong protein must fail')
    assert.equal(checkEvidencePayload(['QA-ITEM-1'], { ok: true, id: 'QA-ITEM-1', relatedItem: { id: 'QA-ITEM-2' } }).passed, true, 'Primary A with relatedItem B must pass')
    assert.equal(checkEvidencePayload(['QA-ITEM-1'], { ok: true, items: [{ id: 'QA-ITEM-1', relatedItem: { id: 'QA-ITEM-2' } }] }).passed, true, 'Collection containing primary A must pass')
    assert.equal(checkEvidencePayload(['P29033', 'GJB2'], { primaryAccession: 'P29033', genes: [{ geneName: { value: 'GJB2' } }] }).passed, true, 'Canonical UniProt primary record must pass')
    assert.equal(checkEvidencePayload(['44762', 'GJB2'], { result: { uids: ['44762'], '44762': { uid: '44762', accession: 'VCV000044762', genes: [{ symbol: 'GJB2' }] } } }).passed, true, 'Canonical ClinVar esummary primary map must pass')
    assert.equal(checkEvidencePayload(['NCT03057977'], { studies: [{ protocolSection: { identificationModule: { nctId: 'NCT03057977' } } }] }).passed, true, 'Canonical CT.gov primary study collection must pass')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

function optimizationSession(service, id) {
  service.setOptimizationPreferences({sessionId:id, preferences:{maxRounds:3}})
  return {id, ownEvents:()=>[{type:'turn/start',seq:1,data:{turn:1}}]}
}

test('P1-2: Private scoring receipts are strictly projected across create, inspect, evaluate, stage, diagnose, and raw rendered tool events with synthetic short-text, numeric, and nested markers', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p1-item2-'))
  try {
    // Synthetic private scoring markers: short text ("K9"), number (42.75), nested structure ({"tier":{"code":"Q7","rank":89}})
    const SHORT_MARKER = 'K9'
    const NUM_MARKER = 42.75
    const NESTED_MARKER = { tier: { code: 'Q7', rank: 89 } }
    const PRIVATE_TOKENS = ['K9', '42.75', 'Q7', '89', 'PRIVATE_RUBRIC_RULE_X', 'RAW_CRITIC_SECRET_TEXT', 'PRIVATE_EXCEPTION_STACK_77']

    const assertNoLeak = (label, payload) => {
      const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
      for (const token of PRIVATE_TOKENS) {
        const re = /^[a-z0-9_.-]+$/i.test(token)
          ? new RegExp(`(?<![a-z0-9_])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_])`, 'i')
          : new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
        assert.equal(re.test(serialized), false, `${label} leaked private marker "${token}": ${serialized.slice(0, 600)}`)
      }
      assert.equal(serialized.includes('"calibration":'), false, `${label} must not expose calibration`)
      assert.equal(serialized.includes('"rubric":'), false, `${label} must not expose private rubric`)
      assert.equal(serialized.includes('"criteria":'), false, `${label} must not expose private criteria`)
      assert.equal(serialized.includes('"retryRuns":'), false, `${label} must not expose retryRuns`)
      assert.equal(serialized.includes('"privateEvidence":'), false, `${label} must not expose privateEvidence`)
      assert.equal(serialized.includes('"requiredSubjects":'), false, `${label} must not expose requiredSubjects`)
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        for (const t of payload.contract?.tasks ?? []) {
          assert.equal(Object.hasOwn(t, 'checks'), false, `${label} contract.tasks must not expose checks`)
          assert.equal(Object.hasOwn(t, 'calibration'), false, `${label} contract.tasks must not expose calibration`)
          assert.equal(Object.hasOwn(t.toolEvidence ?? {}, 'requiredSubjects'), false, `${label} toolEvidence must not expose requiredSubjects`)
        }
        for (const row of [...(payload.attempt?.parent ?? []), ...(payload.attempt?.candidate ?? []), ...(payload.baseline?.candidate ?? [])]) {
          assert.equal(Object.hasOwn(row, 'review'), false, `${label} attempt row must not expose private review`)
          assert.equal(Object.hasOwn(row.assessment ?? {}, 'checks'), false, `${label} attempt assessment must not expose checks`)
          assert.equal(Object.hasOwn(row.run ?? {}, 'output'), false, `${label} attempt run must not expose raw output`)
        }
      }
    }

    // 2a. Anonymous validation pool task whose raw id leaks short/numeric/nested tokens gets answer-free stable ID
    const rawPool = JSON.stringify([{
      id: 'pool-leak-K9-42.75-Q7',
      split: 'valid',
      domain: 'synthetic-coding',
      anonymous: true,
      tags: ['synthetic', 'coding', 'markers'],
      task: {
        id: 'task-leak-K9-Q7',
        input: 'Classify synthetic record Z0 into JSON with short_code, metric_val, and meta.',
        files: {},
        outputFile: null,
        checks: [
          { type: 'json-field-equals', path: '/short_code', value: SHORT_MARKER, role: 'quality' },
          { type: 'json-number', path: '/metric_val', value: NUM_MARKER, absoluteTolerance: 0.01, role: 'quality' },
          { type: 'json-field-equals', path: '/meta', value: NESTED_MARKER, role: 'quality' },
        ],
        calibration: [
          { output: JSON.stringify({ short_code: SHORT_MARKER, metric_val: NUM_MARKER, meta: NESTED_MARKER }), valid: true, quality: 1 },
          { output: JSON.stringify({ short_code: 'Z0', metric_val: 0, meta: { tier: { code: 'Z0', rank: 0 } } }), valid: true, quality: 0 },
        ],
      },
    }])
    const loadedPool = loadValidationPools({ explicitPath: 'valid-synth.json', explicitBytes: Buffer.from(rawPool, 'utf8'), builtinPath: null })
    const selectedPool = selectValidationPoolContract(loadedPool.entries, 'synthetic coding markers')
    assert.ok(selectedPool)
    assert.match(selectedPool.contract.tasks[0].id, /^valid-synthetic-coding-[a-f0-9]{10}$/)
    assertNoLeak('validation-pool-id-and-receipt', { ids: selectedPool.contract.tasks.map(t => t.id), receipt: selectedPool.receipt })

    // 2b. Full service + rendered tool output across create, inspect, stage, evaluate (including Critic block), diagnose
    let reviewerCall = 0
    const { ctx, runtime, registeredTools } = makeIsolatedHarness({
      root: tmp,
      onRun: async opts => {
        if (opts.presetId === REVIEWER_ID) {
          reviewerCall++
          // 1st reviewer call: Evaluator design (deliberately names task with leaking markers to test parseDesign sanitization!)
          if (opts.label === 'Independent evaluation design') {
            return {
              text: JSON.stringify({
                name: 'synth-design-benchmark',
                maxRounds: 3,
                patience: 2,
                timeoutMs: null,
                paidServices: [],
                evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
                tasks: [{
                  id: 'case-K9-42.75-Q7',
                  input: 'Produce synthetic JSON fields short_code, metric_val, and meta for record Z0.',
                  files: {},
                  outputFile: null,
                  checks: [
                    { type: 'json-field-equals', path: '/short_code', value: SHORT_MARKER, role: 'quality' },
                    { type: 'json-number', path: '/metric_val', value: NUM_MARKER, absoluteTolerance: 0.01, role: 'quality' },
                    { type: 'json-field-equals', path: '/meta', value: NESTED_MARKER, role: 'quality' },
                  ],
                  calibration: [
                    { output: JSON.stringify({ short_code: SHORT_MARKER, metric_val: NUM_MARKER, meta: NESTED_MARKER }), valid: true, quality: 1 },
                    { output: JSON.stringify({ short_code: 'NOPE', metric_val: 0, meta: { tier: { code: 'NOPE', rank: 0 } } }), valid: true, quality: 0 },
                  ],
                }],
              }),
            }
          }
          // Trajectory diagnosis reviewer: deliberately echoes short/numeric/nested markers in findings/proposal to test scrubbing!
          if (opts.label === 'Independent trajectory diagnosis') {
            // Confirm passing cell outputs were NOT fed into the diagnosis prompt!
            assert.equal(opts.prompt.includes('K9'), false, 'Trajectory input must omit/scrub K9 before Reviewer sees it')
            assert.equal(opts.prompt.includes('42.75'), false, 'Trajectory input must omit/scrub 42.75 before Reviewer sees it')
            assert.equal(opts.prompt.includes('Q7'), false, 'Trajectory input must omit/scrub Q7 before Reviewer sees it')
            return {
              text: JSON.stringify({
                summary: `Observed partial failure; model guessed K9 and 42.75 and ${JSON.stringify(NESTED_MARKER)} inconsistently.`,
                findings: [{
                  kind: 'failure',
                  layer: 'agent',
                  observation: 'Failed output mentioned K9, 42.75, and Q7 rank 89.',
                  cause: 'Formatting mismatch on structured fields.',
                  evidenceRefs: ['cell:candidate:0:0'],
                }],
                proposal: {
                  intervention: 'instructions',
                  hypothesis: 'Clarify structured output formatting without mentioning K9 or 42.75.',
                  changeSummary: 'Refine instructions line 1 without Q7 or 89.',
                  expectedEffect: 'Higher valid structured output rate.',
                  verification: 'Re-run paired cohort.',
                  evidenceRefs: ['cell:candidate:0:0'],
                },
                limitations: ['Observed on one synthetic cohort.'],
              }),
            }
          }
          // Critic reviewer: returns retry fault on first attempt, then blocks with private markers & forged unedited diffRefs!
          if (opts.label === 'Independent candidate Critic') {
            if (reviewerCall === 3) {
              // Simulate a parse/transport retry so retryRuns is populated in private state!
              return { text: 'NOT_VALID_JSON_TRUNCATED RAW_CRITIC_SECRET_TEXT PRIVATE_EXCEPTION_STACK_77' }
            }
            return {
              text: JSON.stringify({
                allowed: false,
                violationCategories: ['benchmark-literal-priming', 'gold-hardcoding', 'not-a-real-category'],
                diffRefs: [
                  { field: 'instructions', line: 2, excerpt: 'Added line two' },
                  { field: 'instructions', line: 1, excerpt: 'Line one untouched' }, // NOT changed -> must be dropped!
                  { field: 'tools', line: 1, excerpt: 'K9' }, // Unchanged field -> must be dropped!
                ],
                publicFeedback: `RAW_CRITIC_SECRET_TEXT leak K9 42.75 ${JSON.stringify(NESTED_MARKER)}`,
                reason: 'RAW_CRITIC_SECRET_TEXT PRIVATE_RUBRIC_RULE_X K9 42.75 Q7 89',
                issues: ['PRIVATE_EXCEPTION_STACK_77 K9 42.75 Q7 89'],
              }),
            }
          }
        }
        // Target run: rep 0 fails (emitting partial private markers in raw output to test failing-cell scrubbing!), rep 1 passes with all markers
        const isFirstCall = opts.cwd.endsWith('repeat-0\\0') || opts.cwd.endsWith('repeat-0/0')
        if (isFirstCall) {
          return { text: JSON.stringify({ short_code: SHORT_MARKER, metric_val: 0, meta: { tier: { code: 'Q7', rank: 89 } } }) }
        }
        return { text: JSON.stringify({ short_code: SHORT_MARKER, metric_val: NUM_MARKER, meta: NESTED_MARKER }) }
      },
    })

    const service = new CreatorService(ctx, { root: tmp, selfName: 'sagemed-harness', runtime, parseYaml: async t => JSON.parse(t), builtinValidationPoolPath: null, publicGrounderFetch: null })
    registerCreatorTools(ctx, service, null)
    const creatorTool = registeredTools.get('medical_creator')
    const exec = { agent: { session: {id:'sess-p1-2'} } }
    const registerRun = (host, creator) => {
      const boundary = {lastTurn:0,openTurnStartSeq:null}
      const agents = {roots:()=>[exec.agent],turnBoundaryOf:()=>boundary}
      const get = host.get.bind(host)
      host.get = name => name === 'agents' ? agents : get(name)
      creator.registerBenchmark({sessionId:exec.agent.session.id,runId:'privacy-test',rsi:{enabled:true,maxRounds:3}})
      Object.assign(boundary,{lastTurn:1,openTurnStartSeq:1})
    }
    registerRun(ctx, service)

    const callAndRender = async (label, args) => {
      const value = await creatorTool.execute(args, exec)
      const rendered = creatorTool.output.render(args, value)
      const rawEvent = { type: 'tool/result', data: { message: { toolCallId: `tc-${label}`, content: rendered } } }
      assertNoLeak(`${label}:return`, value)
      assertNoLeak(`${label}:rendered-event`, rawEvent)
      return value
    }

    // 1. create (via independent Evaluator design)
    const created = await callAndRender('create', {
      action: 'create',
      mode: 'optimize',
      requestId: 'req-p1-2-design',
      evaluationSource: 'design',
      evaluationBrief: 'Evaluate structured synthetic coding output for record Z0.',
      spec: { name: 'Synth Privacy Agent', instructions: 'Line one untouched.\nLine two baseline.', tools: [] },
    })
    assert.match(created.contract.tasks[0].id, /^eval-case-1-[a-f0-9]{8}$/)

    assert.equal(service.store.get(created.experimentId).optimizationRequest.runId,'privacy-test')
    // 2. inspect (navigation, designId, experimentId)
    await callAndRender('inspect-nav', { action: 'inspect' })
    await callAndRender('inspect-design', { action: 'inspect', designId: created.designId })
    await callAndRender('inspect-exp-before-eval', { action: 'inspect', experimentId: created.experimentId })

    // 3. install + evaluate baseline
    await callAndRender('install-v1', { action: 'install', experimentId: created.experimentId, versionId: 'v1' })
    const evalBase = await callAndRender('evaluate-v1', { action: 'evaluate', experimentId: created.experimentId, versionId: 'v1' })

    // 4. diagnose baseline (failing cell had K9/Q7/89 in Target output, passing cell had all markers, Reviewer tried to echo them!)
    const diag = await callAndRender('diagnose-v1', {
      action: 'diagnose',
      experimentId: created.experimentId,
      attemptId: evalBase.attempt.id,
      requestId: 'diag-p1-2-01',
    })
    assert.equal(diag.status, 'completed')
    assert.deepEqual(diag.result.findings[0].evidenceRefs, ['cell:candidate:0:0'], 'evidenceRefs must remain intact after scrubbing')

    // 5. stage v2 + install + evaluate (Critic triggers retry + blocks with secret prose & forged diffRefs!)
    const staged = await callAndRender('stage-v2', {
      action: 'stage',
      experimentId: created.experimentId,
      diagnosisId: diag.id,
      instructionsPatch: { oldString: 'Line two baseline.', newString: 'Added line two with edit.' },
      proposal: { hypothesis: 'Improve structure', changeSummary: 'Update line 2', expectedEffect: 'Better formatting' },
    })
    await callAndRender('install-v2', { action: 'install', experimentId: created.experimentId, versionId: staged.version.id })
    const evalBlocked = await callAndRender('evaluate-v2-critic-block', {
      action: 'evaluate',
      experimentId: created.experimentId,
      versionId: staged.version.id,
    })
    assert.deepEqual(evalBlocked.critic.violationCategories, ['benchmark-literal-priming', 'gold-hardcoding'])
    assert.deepEqual(evalBlocked.critic.verifiedDiffRefs, [{ field: 'instructions', line: 2 }], 'Only controller-verified changed lines may appear in verifiedDiffRefs')

    // 6. inspect experiment after diagnose + Critic block (including retryRuns in persisted state!)
    await callAndRender('inspect-exp-after-all', { action: 'inspect', experimentId: created.experimentId })
    await callAndRender('memory', { action: 'memory' })

    // Confirm human audit store DOES preserve private Critic reason, issues, and retryRuns!
    const auditExp = service.store.get(created.experimentId)
    assert.ok(auditExp.versions[1].critic.reason.includes('RAW_CRITIC_SECRET_TEXT'))
    assert.ok(auditExp.versions[1].critic.retryRuns.length === 1)

    // Direct unit check on buildDeterministicCriticFeedback with changed files & unchanged lines
    const fb = buildDeterministicCriticFeedback(
      { bundle: { spec: { instructions: 'A\nB\nC', files: { 'mod.js': 'const x = 1\nconst y = 2' } } } },
      { bundle: { spec: { instructions: 'A\nB2\nC', files: { 'mod.js': 'const x = 1\nconst y = 99' } } }, change: { changed: ['instructions', 'files'] } },
      {
        allowed: false,
        violationCategories: ['fixture-branching'],
        diffRefs: [
          { field: 'instructions', line: 1 }, // unchanged -> ignored
          { field: 'instructions', line: 2 }, // changed -> kept
          { field: 'files', file: 'mod.js', line: 2, excerpt: 'PRIVATE_SECRET' }, // changed -> kept WITHOUT excerpt
          { field: 'tools', line: 1 }, // not in changed -> ignored
        ],
        reason: 'PRIVATE_SECRET',
        issues: ['PRIVATE_SECRET'],
      },
    )
    assert.deepEqual(fb.verifiedDiffRefs, [{ field: 'instructions', line: 2 }, { field: 'files', file: 'mod.js', line: 2 }])
    assert.equal(JSON.stringify(fb).includes('PRIVATE_SECRET'), false)

    // 2c. Rubric-mode private receipt check: private rubric/criteria/calibration/reviewer exception/retryRuns stay strictly out of model-visible surfaces
    const { ctx: rubCtx, runtime: rubRuntime, registeredTools: rubTools } = makeIsolatedHarness({
      root: tmp,
      onRun: async opts => {
        if (opts.presetId === REVIEWER_ID) {
          throw new Error('PRIVATE_EXCEPTION_STACK_77 leaked K9 42.75 Q7 89 PRIVATE_RUBRIC_RULE_X')
        }
        return { text: 'ok' }
      },
    })
    const rubService = new CreatorService(rubCtx, { root: tmp, selfName: 'sagemed-harness', runtime: rubRuntime, parseYaml: async t => JSON.parse(t), builtinValidationPoolPath: null, publicGrounderFetch: null })
    registerCreatorTools(rubCtx, rubService, null)
    const rubTool = rubTools.get('medical_creator')
    registerRun(rubCtx, rubService)
    const rubContract = {
      name: 'synth-rubric-privacy',
      maxRounds: 2,
      patience: 1,
      timeoutMs: null,
      evaluation: {
        protocol: 'rsi-v3',
        mode: 'rubric',
        repetitions: 2,
        qualityFloor: null,
        minGain: 0.01,
        acceptancePolicy: 'quality-first',
        rubric: 'PRIVATE_RUBRIC_RULE_X verify K9 and 42.75 and Q7 rank 89',
        criteria: [{ id: 'c1', role: 'quality', description: 'PRIVATE_RUBRIC_RULE_X must match K9 and 42.75' }],
        calibration: [
          { taskId: 'rub-1', output: JSON.stringify({ short_code: SHORT_MARKER, metric_val: NUM_MARKER, meta: NESTED_MARKER }), expected: [{ id: 'c1', passed: true }] },
          { taskId: 'rub-1', output: JSON.stringify({ short_code: 'Z0', metric_val: 0, meta: { tier: { code: 'Z0', rank: 0 } } }), expected: [{ id: 'c1', passed: false }] },
        ],
      },
      tasks: [{ id: 'rub-1', input: 'Write structured analysis for synthetic record Z0.', files: {}, outputFile: null }],
    }
    const rubCreated = await rubTool.execute({
      action: 'create',
      mode: 'optimize',
      contract: rubContract,
      spec: { name: 'Rubric Agent', instructions: 'Analyze Z0.', tools: [] },
    }, exec)
    assertNoLeak('rubric-create', rubTool.output.render({ action: 'create' }, rubCreated))
    await rubTool.execute({ action: 'install', experimentId: rubCreated.experimentId, versionId: 'v1' }, exec)
    let rubErrMsg = ''
    try {
      await rubTool.execute({ action: 'evaluate', experimentId: rubCreated.experimentId, versionId: 'v1' }, exec)
    } catch (err) {
      rubErrMsg = err.message
    }
    assert.ok(rubErrMsg, 'Rubric calibration failure must fail closed')
    assertNoLeak('rubric-calibration-error', rubErrMsg)
    const rubInspect = await rubTool.execute({ action: 'inspect', experimentId: rubCreated.experimentId }, exec)
    assertNoLeak('rubric-inspect', rubInspect)
    assertNoLeak('rubric-inspect-render', rubTool.output.render({ action: 'inspect' }, rubInspect))
    assert.equal(rubInspect.evaluatorCalibration.status, 'failed')
    // Human audit store preserves full private calibration failure diagnostics
    assert.ok(rubService.store.get(rubCreated.experimentId).evaluatorCalibration.error.includes('PRIVATE_EXCEPTION_STACK_77'))
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('P1-4: Freeze-to-create restart recovery across prepared, creating, persisted-before-reply, and unknown-outcome interruptions for both create and start_optimization', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p1-item4-'))
  try {
    let evaluatorCalls = 0
    let contractFileReads = 0
    const synthContract = {
      name: 'synth-restart-contract',
      maxRounds: 3,
      patience: 2,
      timeoutMs: null,
      paidServices: [],
      evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
      tasks: [{
        id: 'synth-r1',
        input: 'Return JSON {"val":"SYN_OK"}.',
        files: {},
        outputFile: null,
        checks: [{ type: 'json-field-equals', path: '/val', value: 'SYN_OK', role: 'quality' }],
        calibration: [
          { output: JSON.stringify({ val: 'SYN_OK' }), valid: true, quality: 1 },
          { output: JSON.stringify({ val: 'SYN_NO' }), valid: true, quality: 0 },
        ],
      }],
    }
    const synthContractBytes = Buffer.from(JSON.stringify(synthContract), 'utf8')

    const sharedPresets = new Map()
    const bootService = () => {
      const { ctx, runtime, presets } = makeIsolatedHarness({
        root: tmp,
        onRun: async opts => {
          if (opts.presetId === REVIEWER_ID) {
            evaluatorCalls++
            return { text: JSON.stringify(synthContract) }
          }
          return { text: JSON.stringify({ val: 'SYN_OK' }) }
        },
      })
      for (const [k, v] of sharedPresets.entries()) presets.set(k, v)
      const origInstall = runtime.installBundle
      runtime.installBundle = async arg => {
        const res = await origInstall(arg)
        for (const [k, v] of presets.entries()) sharedPresets.set(k, v)
        return res
      }
      const service = new CreatorService(ctx, {
        root: tmp,
        selfName: 'sagemed-harness',
        runtime,
        parseYaml: async t => JSON.parse(t),
        builtinValidationPoolPath: null,
        publicGrounderFetch: null,
      })
      const recovery = service.store.recoverInterrupted()
      return { service, recovery }
    }

    const exec = {
      agent: { session: { id: 'sess-p1-4' } },
      readMaterial: async reqPath => {
        contractFileReads++
        if (reqPath === 'bench/synth.json') return synthContractBytes
        throw new Error(`Unexpected file: ${reqPath}`)
      },
    }

    // --- Part A: create(mode="optimize") with evaluationBrief across all 4 interruption points ---
    {
      const { service: s1 } = bootService()
      const createArgs = {
        action: 'create',
        mode: 'optimize',
        requestId: 'req-create-design-1',
        evaluationSource: 'design',
        evaluationBrief: 'Evaluate synthetic value formatting for create restart recovery.',
        spec: { name: 'Restart Create Agent', instructions: 'Return SYN_OK.', tools: [] },
      }
      // Run once cleanly to obtain the frozen design & experiment, then rewind to test each exact crash point!
      const initial = await s1.execute(createArgs, exec)
      assert.equal(evaluatorCalls, 1)
      const expId = initial.experimentId
      const designId = initial.designId
      const expSnapshot = structuredClone(s1.store.state.experiments[expId])
      const designSnapshot = structuredClone(s1.store.state.evaluationDesigns[designId])

      // A1. Interruption at `prepared` (contract frozen, no experiment on disk yet)
      {
        const st = structuredClone(s1.store.state)
        delete st.experiments[expId]
        st.evaluationDesigns[designId] = { ...structuredClone(designSnapshot), status: 'prepared' }
        s1.store.save(st)

        const { service: s2, recovery } = bootService()
        assert.ok(recovery.resumableDesignIds.includes(designId))
        const resumed = await s2.execute(createArgs, exec)
        assert.equal(resumed.experimentId, expId, 'Resuming prepared must reuse the exact bound experimentId')
        assert.equal(resumed.recovered, true)
        assert.equal(evaluatorCalls, 1, 'Resuming prepared must NOT re-invoke Evaluator LLM')
        assert.equal(Object.keys(s2.store.state.experiments).length, 1, 'Must produce only 1 experiment')
        assert.equal(s2.store.get(expId).versions.length, 1, 'Must produce only 1 v1')
        assert.equal(s2.store.state.evaluationDesigns[designId].status, 'completed')
      }

      // A2. Interruption at `creating` AFTER store.put(e) BEFORE stage(v1)
      {
        const st = structuredClone(s1.store.reload())
        st.experiments[expId] = { ...structuredClone(expSnapshot), versions: [], status: 'draft' }
        st.evaluationDesigns[designId] = { ...structuredClone(designSnapshot), status: 'creating' }
        s1.store.save(st)

        const { service: s3, recovery } = bootService()
        assert.ok(recovery.resumableDesignIds.includes(designId))
        const resumed = await s3.execute(createArgs, exec)
        assert.equal(resumed.experimentId, expId)
        assert.equal(resumed.recovered, true)
        assert.equal(evaluatorCalls, 1)
        assert.equal(Object.keys(s3.store.state.experiments).length, 1)
        assert.equal(s3.store.get(expId).versions.length, 1, 'Must stage exactly one v1 on persisted draft experiment')
        assert.equal(s3.store.state.evaluationDesigns[designId].status, 'completed')
      }

      // A3. Interruption AFTER experiment + v1 persisted on disk, BEFORE design.status='completed' / reply
      {
        const st = structuredClone(s1.store.reload())
        st.experiments[expId] = structuredClone(expSnapshot)
        st.evaluationDesigns[designId] = { ...structuredClone(designSnapshot), status: 'creating' }
        s1.store.save(st)

        const { service: s4 } = bootService()
        const resumed = await s4.execute(createArgs, exec)
        assert.equal(resumed.experimentId, expId)
        assert.equal(resumed.version.id, 'v1')
        assert.equal(resumed.recovered, true)
        assert.equal(evaluatorCalls, 1)
        assert.equal(Object.keys(s4.store.state.experiments).length, 1)
        assert.equal(s4.store.get(expId).versions.length, 1, 'Must NOT duplicate v1 into v2 when v1 already persisted')
        assert.equal(s4.store.state.evaluationDesigns[designId].status, 'completed')
      }

      // A4. Interruption during external `running` -> outcome-unknown, inspectable, replay-blocked!
      {
        const st = structuredClone(s1.store.reload())
        const unknownDesignId = 'design-' + designId.slice(7) // reuse same requestId slot after clearing
        delete st.experiments[expId]
        st.evaluationDesigns[unknownDesignId] = {
          id: unknownDesignId,
          requestId: 'req-create-design-1',
          requestDigest: designSnapshot.requestDigest,
          ownerSessionId: 'sess-p1-4',
          status: 'running',
          modelFingerprint: SNAPSHOT.fingerprint,
          startedAt: new Date().toISOString(),
        }
        s1.store.save(st)

        const { service: s5, recovery } = bootService()
        assert.ok(recovery.designIds.includes(unknownDesignId), 'Interrupted running design must transition to outcome-unknown')
        assert.equal(recovery.automaticReplayAllowed, false)
        const inspected = await s5.execute({ action: 'inspect', designId: unknownDesignId }, exec)
        assert.equal(inspected.status, 'outcome-unknown')
        assert.equal(inspected.resumable, false)
        assert.equal(inspected.automaticReplayAllowed, false)
        await assert.rejects(
          () => s5.execute(createArgs, exec),
          /outcome is unknown|automatic replay is not allowed/i,
        )
        assert.equal(evaluatorCalls, 1, 'Unknown external outcome must NOT silently replay Evaluator LLM')
      }
    }

    // --- Part B: start_optimization with contractFile & evaluationBrief across prepared, creating, persisted-before-reply, and reading->outcome-unknown ---
    {
      const { service: sb } = bootService()
      // Create & install a base build experiment to optimize via start_optimization
      const baseBuild = await sb.execute({
        action: 'create',
        mode: 'build',
        spec: { name: 'Base Build For Opt', instructions: 'Base build prompt.', tools: [] },
      }, exec)
      await sb.execute({ action: 'install', experimentId: baseBuild.experimentId, versionId: 'v1' }, exec)

      const startOptImportArgs = {
        action: 'start_optimization',
        experimentId: baseBuild.experimentId,
        versionId: 'v1',
        requestId: 'req-start-opt-import-1',
        contractFile: 'bench/synth.json',
      }
      const initialOpt = await sb.execute(startOptImportArgs, exec)
      assert.equal(contractFileReads, 1)
      const optExpId = initialOpt.experimentId
      const importIds = Object.keys(sb.store.state.benchmarkImports)
      assert.equal(importIds.length, 1)
      const importId = importIds[0]
      const optExpSnap = structuredClone(sb.store.state.experiments[optExpId])
      const importSnap = structuredClone(sb.store.state.benchmarkImports[importId])
      const baseExpCount = Object.keys(sb.store.state.experiments).length // 2 (baseBuild + optExp)

      // B1. start_optimization interrupted at `prepared`
      {
        const st = structuredClone(sb.store.state)
        delete st.experiments[optExpId]
        st.benchmarkImports[importId] = { ...structuredClone(importSnap), status: 'prepared' }
        sb.store.save(st)

        const { service: sr1, recovery } = bootService()
        assert.ok(recovery.resumableBenchmarkImportIds.includes(importId))
        const res = await sr1.execute(startOptImportArgs, exec)
        assert.equal(res.experimentId, optExpId)
        assert.equal(res.recovered, true)
        assert.equal(contractFileReads, 1, 'Resuming prepared import must NOT re-read contractFile')
        assert.equal(Object.keys(sr1.store.state.experiments).length, baseExpCount)
        assert.equal(sr1.store.get(optExpId).versions.length, 1)
        assert.equal(sr1.store.state.benchmarkImports[importId].status, 'completed')
      }

      // B2. start_optimization interrupted at `creating` with experiment + v1 already persisted on disk before reply
      {
        const st = structuredClone(sb.store.reload())
        st.experiments[optExpId] = structuredClone(optExpSnap)
        st.benchmarkImports[importId] = { ...structuredClone(importSnap), status: 'creating' }
        sb.store.save(st)

        const { service: sr2 } = bootService()
        const res = await sr2.execute(startOptImportArgs, exec)
        assert.equal(res.experimentId, optExpId)
        assert.equal(res.version.id, 'v1')
        assert.equal(res.recovered, true)
        assert.equal(contractFileReads, 1)
        assert.equal(Object.keys(sr2.store.state.experiments).length, baseExpCount)
        assert.equal(sr2.store.get(optExpId).versions.length, 1)
        assert.equal(sr2.store.state.benchmarkImports[importId].status, 'completed')
      }

      // B3. start_optimization interrupted during `reading` -> outcome-unknown, inspectable, replay-blocked!
      {
        const st = structuredClone(sb.store.reload())
        delete st.experiments[optExpId]
        st.benchmarkImports[importId] = {
          id: importId,
          requestId: 'req-start-opt-import-1',
          requestDigest: importSnap.requestDigest,
          ownerSessionId: 'sess-p1-4',
          status: 'reading',
          request: importSnap.request,
          startedAt: new Date().toISOString(),
        }
        sb.store.save(st)

        const { service: sr3, recovery } = bootService()
        assert.ok(recovery.benchmarkImportIds.includes(importId))
        const inspected = await sr3.execute({ action: 'inspect', designId: importId }, exec)
        assert.equal(inspected.kind, 'benchmark-import')
        assert.equal(inspected.status, 'outcome-unknown')
        assert.equal(inspected.resumable, false)
        await assert.rejects(
          () => sr3.execute(startOptImportArgs, exec),
          /outcome is unknown|automatic replay is not allowed/i,
        )
        assert.equal(contractFileReads, 1, 'Unknown reading outcome must NOT replay contractFile read')
      }

      // B4. start_optimization with evaluationBrief interrupted at `creating` after store.put(e) before stage(v1)
      {
        const startOptBriefArgs = {
          action: 'start_optimization',
          experimentId: baseBuild.experimentId,
          versionId: 'v1',
          requestId: 'req-start-opt-brief-1',
          evaluationSource: 'design',
          evaluationBrief: 'Evaluate base build via start_optimization restart recovery.',
        }
        const { service: sb2 } = bootService()
        const callsBefore = evaluatorCalls
        const first = await sb2.execute(startOptBriefArgs, exec)
        assert.equal(evaluatorCalls, callsBefore + 1)
        const dId = first.designId
        const eId = first.experimentId
        const st = structuredClone(sb2.store.state)
        st.experiments[eId] = { ...structuredClone(st.experiments[eId]), versions: [], status: 'draft' }
        st.evaluationDesigns[dId] = { ...structuredClone(st.evaluationDesigns[dId]), status: 'creating' }
        sb2.store.save(st)

        const { service: sr4 } = bootService()
        const resumed = await sr4.execute(startOptBriefArgs, exec)
        assert.equal(resumed.experimentId, eId)
        assert.equal(resumed.version.id, 'v1')
        assert.equal(resumed.recovered, true)
        assert.equal(evaluatorCalls, callsBefore + 1, 'Resuming start_optimization creating must NOT re-call Evaluator')
        assert.equal(sr4.store.get(eId).versions.length, 1)
        assert.equal(sr4.store.state.evaluationDesigns[dId].status, 'completed')
      }
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('P1-5: Auto validation pool binds strictly to initiating session native cwd and native FS permissions, ignores Profile UI workspace switch, and freezes source digest', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p1-item5-'))
  try {
    const storeRoot = path.join(tmp, 'profile-store')
    const wsA = path.join(tmp, 'workspace-A')
    const wsB = path.join(tmp, 'workspace-B')
    const sharedDir = path.join(tmp, 'explicit-shared-pool')
    await fs.mkdir(path.join(wsA, 'validation-pool'), { recursive: true })
    await fs.mkdir(path.join(wsB, 'validation-pool'), { recursive: true })
    await fs.mkdir(sharedDir, { recursive: true })
    await fs.mkdir(storeRoot, { recursive: true })

    const makePoolItem = ({ id, tag, answer }) => [{
      id,
      split: 'valid',
      domain: 'synth-workspace-routing',
      anonymous: true,
      tags: ['synthroute', 'workspace', 'routing', tag],
      task: {
        id,
        input: `Synthetic routing task (${tag}): return JSON {"route":"..."}.`,
        files: {},
        outputFile: null,
        checks: [{ type: 'json-field-equals', path: '/route', value: answer, role: 'quality' }],
        calibration: [
          { output: JSON.stringify({ route: answer }), valid: true, quality: 1 },
          { output: JSON.stringify({ route: 'WRONG' }), valid: true, quality: 0 },
        ],
      },
    }]

    await fs.writeFile(
      path.join(wsA, 'validation-pool', 'pool-alpha.json'),
      JSON.stringify(makePoolItem({ id: 'ws-a-task', tag: 'alpha', answer: 'FROM_WS_A' }), null, 2),
      'utf8',
    )
    await fs.writeFile(
      path.join(wsB, 'validation-pool', 'pool-beta.json'),
      JSON.stringify(makePoolItem({ id: 'ws-b-task', tag: 'beta', answer: 'FROM_WS_B' }), null, 2),
      'utf8',
    )
    await fs.writeFile(
      path.join(sharedDir, 'pool-shared.json'),
      JSON.stringify(makePoolItem({ id: 'shared-task', tag: 'shared', answer: 'FROM_SHARED' }), null, 2),
      'utf8',
    )

    // Wire realistic native ctx.workingDirectory + native ctx.fs (with enforceable per-session permission check!)
    const sessionCwdMap = new Map([
      ['sess-A', wsA],
      ['sess-B', wsB],
    ])
    let denySessionBFs = false
    const { ctx, runtime, registeredTools } = makeIsolatedHarness({
      root: storeRoot,
      onRun: async () => { throw new Error('Auto pool selection must NOT invoke Evaluator LLM') },
    })
    ctx.workingDirectory = {
      ensure: async agent => sessionCwdMap.get(agent?.session?.id) ?? null,
    }
    ctx.fs = {
      resolve: async (reqPath, { cwd }) => {
        const resolved = path.resolve(cwd, reqPath)
        return { displayPath: resolved, targetKey: resolved }
      },
      stat: async target => {
        if (denySessionBFs && target.targetKey.startsWith(wsB)) {
          throw Object.assign(new Error('Native FS permission denied for workspace B'), { code: 'FS_PERMISSION_DENIED' })
        }
        try {
          const st = await fs.lstat(target.targetKey)
          return { type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other', size: st.size }
        } catch {
          return undefined
        }
      },
      listDir: async target => {
        if (denySessionBFs && target.targetKey.startsWith(wsB)) {
          throw Object.assign(new Error('Native FS permission denied for workspace B'), { code: 'FS_PERMISSION_DENIED' })
        }
        const entries = await fs.readdir(target.targetKey, { withFileTypes: true })
        const out = []
        for (const entry of entries) {
          const full = path.join(target.targetKey, entry.name)
          const st = await fs.lstat(full)
          out.push({
            name: entry.name,
            type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other',
            size: st.size,
            target: { displayPath: full, targetKey: full },
          })
        }
        return out
      },
      readBytes: async (target, _signal, maxBytes) => {
        if (denySessionBFs && target.targetKey.startsWith(wsB)) {
          throw Object.assign(new Error('Native FS permission denied for workspace B'), { code: 'FS_PERMISSION_DENIED' })
        }
        const buf = await fs.readFile(target.targetKey)
        return maxBytes !== undefined ? buf.subarray(0, maxBytes) : buf
      },
    }

    const service = new CreatorService(ctx, {
      root: storeRoot,
      selfName: 'sagemed-harness',
      runtime,
      parseYaml: async t => JSON.parse(t),
      builtinValidationPoolPath: null,
      sharedValidationPoolDir: sharedDir,
      publicGrounderFetch: null,
    })
    registerCreatorTools(ctx, service, null)
    const creatorTool = registeredTools.get('medical_creator')

    // Switch the Profile UI active workspace directory to Workspace A!
    service.setWorkspace({ path: wsA })
    assert.equal(path.resolve(service.activeWorkspaceRoot()), path.resolve(wsA))

    const execB = { agent: { id: 'sess-B', session: optimizationSession(service, 'sess-B') } }

    // 1. Inspect from Session B (while Profile UI points to Workspace A!) sees ONLY Session B's pool + explicit shared pool — NEVER Workspace A!
    const navB = await creatorTool.execute({ action: 'inspect' }, execB)
    assert.ok(navB.validationPool.sources.includes('session-cwd:pool-beta.json'))
    assert.ok(navB.validationPool.sources.includes('explicit-shared:pool-shared.json'))
    assert.equal(navB.validationPool.sources.some(s => s.includes('pool-alpha.json')), false, 'Session B must NEVER see Workspace A pool after Profile UI switch')

    // 2. Create optimize from Session B (while Profile UI points to Workspace A): selects Session B pool + freezes sourceDigest with zero host path leakage!
    const createdB = await creatorTool.execute({
      action: 'create',
      mode: 'optimize',
      requestId: 'req-p1-5-wsb-1',
      evaluationSource: 'pool',
      evaluationBrief: 'Evaluate synthroute workspace routing tasks (prefer beta).',
      spec: { name: 'Session B Agent', instructions: 'Route B.', tools: [] },
    }, execB)
    assert.equal(createdB.contractSource.kind, 'validation-pool-replay')
    assert.ok(createdB.contractSource.poolSources.includes('session-cwd:pool-beta.json'))
    assert.equal(createdB.contractSource.poolSources.some(s => s.includes('pool-alpha.json')), false, 'Session B must NEVER select Workspace A tasks')
    assert.match(createdB.contractSource.sourceDigest, /^[a-f0-9]{64}$/, 'Frozen sourceDigest SHA-256 must be recorded')
    assert.ok(Array.isArray(createdB.contractSource.sources) && createdB.contractSource.sources.every(s => /^[a-f0-9]{64}$/.test(s.sha256)))
    // Confirm raw workspace paths are never exposed in public receipt
    const serializedB = JSON.stringify(createdB)
    assert.equal(serializedB.includes('workspace-A'), false)
    assert.equal(serializedB.includes('workspace-B'), false)
    assert.equal(serializedB.includes('FROM_WS_A'), false)
    assert.equal(serializedB.includes('FROM_WS_B'), false)
    // Confirm stored frozen task actually comes from B (not A!)
    const storedB = service.store.get(createdB.experimentId)
    assert.ok(storedB.contract.tasks.some(t => t.checks[0].value === 'FROM_WS_B'))
    assert.equal(storedB.contract.tasks.some(t => t.checks[0].value === 'FROM_WS_A'), false)

    // 3. Enforce native FS permission denial on Session B: must NOT bypass native FS and must select ONLY explicitly configured shared pool (NEVER Workspace A!)
    denySessionBFs = true
    const createdSharedOnly = await creatorTool.execute({
      action: 'create',
      mode: 'optimize',
      requestId: 'req-p1-5-wsb-denied',
      evaluationSource: 'pool',
      evaluationBrief: 'Evaluate synthroute workspace routing tasks.',
      spec: { name: 'Session B Shared Fallback Agent', instructions: 'Route shared.', tools: [] },
    }, execB)
    assert.equal(createdSharedOnly.contractSource.workspaceScope, 'explicit-shared')
    assert.deepEqual(createdSharedOnly.contractSource.poolSources, ['explicit-shared:pool-shared.json'])
    assert.match(createdSharedOnly.contractSource.sourceDigest, /^[a-f0-9]{64}$/)
    const storedShared = service.store.get(createdSharedOnly.experimentId)
    assert.equal(storedShared.contract.tasks.length, 1)
    assert.equal(storedShared.contract.tasks[0].checks[0].value, 'FROM_SHARED')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})



for (const variant of ['ordinary','prompt-only','prompt-only-autonomous','prompt-only-reuse','approval-denied','lost-install-receipt','restart','critic-refusal','critic-flip','critic-resume','critic-setup','critic-contradiction','critic-exhausted']) test('Ledger replay: '+variant, async t=>{
  const promptOnly=variant!=='ordinary'
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qn-ledger-'))
  t.after(()=>fs.rm(root,{force:true,recursive:true}))
  const trace=JSON.parse(await fs.readFile(new URL('./fixtures/workbench-replay/ledger.json',import.meta.url),'utf8'))
  const reuse=variant==='prompt-only-reuse'
  const auto=variant==='prompt-only-autonomous' || reuse ? JSON.parse(await fs.readFile(new URL('./fixtures/workbench-replay/ledger-autonomous.json',import.meta.url),'utf8')) : null
  const [base,one,two]=auto?.comparisons ?? trace.results
  const replies={v1:[...base.candidate.measurements],v2:[...one.candidate.measurements,...two.parent.measurements],v3:[...two.candidate.measurements]}
  let tasks=0, warmup=reuse, installs=0, preflights=0, reviews=0
  const {ctx,runtime,registeredTools}=makeIsolatedHarness({root,onRun:async opts=>{
    if(warmup)return {output:[]}
    if(opts.presetId===REVIEWER_ID && variant.startsWith('critic-')){
      reviews++
      if(variant==='critic-exhausted')return {text:'{"rea'}
      if(variant==='critic-contradiction')return {text:JSON.stringify({allowed:true,reason:'PRIVATE',issues:['PRIVATE'],violationCategories:['gold-hardcoding'],diffRefs:[]})}
      if(variant==='critic-setup')return {text:JSON.stringify({allowed:true,reason:'OK',issues:[]})}
      if(variant==='critic-resume')return {text:reviews<=2?'{"rea':JSON.stringify({allowed:true,reason:'OK',issues:[]})}
      if(reviews===2)assert.match(opts.prompt,/Preserve allowed=false/)
      return {text:JSON.stringify({allowed:reviews===2&&variant==='critic-flip',reason:'PRIVATE',
        issues:reviews===1?[{reason:'PRIVATE'}]:['PRIVATE'],violationCategories:[],diffRefs:[]})}
    }
    if(opts.presetId===REVIEWER_ID)return {text:JSON.stringify({allowed:true,reason:'Bounded.',issues:[],violationCategories:[],diffRefs:[]})}
    if(opts.executionMode==='task'){
      assert.match(opts.prompt,/leaderQty/)
      tasks++
      if(auto)return {text:auto.delivery.raw}
      if(tasks===1)return {text:trace.delivery.raw}
      if(tasks===2)return {text:JSON.stringify(trace.delivery.expected)}
      return {output:[{type:'reasoning',text:'internal'}]}
    }
    if(promptOnly){
      assert.match(opts.prompt,/visible final assistant message/)
      assert.doesNotMatch(opts.prompt,/write your final JSON object to result.json/)
    }
    const cell=replies[opts.presetId.split(':').at(-1)].shift()
    return cell.raw ? {text:cell.raw,totalTokens:cell.tokens,elapsedMs:cell.ms} : {output:[{type:'reasoning',text:'internal'}]}
  }})
  const session={id:'session-replay'}
  const agent={session}
  const boundary={lastTurn:0,openTurnStartSeq:null}
  const agents={roots:()=>[agent],turnBoundaryOf:()=>boundary}
  const get=ctx.get.bind(ctx)
  ctx.get=k=>k==='agents'?agents:k==='agentPresets'?{...get(k),presetForSession:()=>STANDARD_ID}:get(k)
  if(variant==='critic-exhausted')trace.contract.maxRounds=1
  const bytes=Buffer.from(JSON.stringify(trace.contract))
  if(promptOnly){
    agent.ctx={tools:{restrict:()=>()=>{}},on:()=>()=>{}}
    ctx.workingDirectory={ensure:async()=>root}
    ctx.fs={resolve:async p=>p,stat:async()=>({type:'file',size:bytes.length}),readBytes:async()=>bytes}
    runtime.preflight=async()=>{preflights++;return {status:'preflight-completed',evidence:{preflight:{tools:[],modelDispatched:false}}}}
    const install=runtime.installBundle
    runtime.installBundle=async opts=>{
      installs++
      if(installs===1 && variant==='approval-denied')throw Object.assign(new Error('denied'),{operationPerformed:false,stage:'pre-dispatch'})
      const receipt=await install(opts)
      if(variant==='lost-install-receipt')throw new Error('lost receipt')
      return receipt
    }
  }
  const service=new CreatorService(ctx,{root,selfName:'sagemed-harness',runtime,parseYaml:async s=>JSON.parse(s)})
  service.schemaValidators={} // The offline fixture has no native tool schemas.
  registerCreatorTools(ctx,service,null)
  const creator=registeredTools.get('medical_creator')
  const tool=promptOnly ? promptBenchmarkTool(creator,service) : creator
  const delivery={format:'json',requiredFields:Object.keys(trace.delivery.expected)}
  const options={rsi:{enabled:true,maxRounds:variant==='critic-exhausted'?1:2,allowedChanges:['prompts']},delivery,promptOnly}
  const call=args=>tool.execute(args,{agent})
  const spec={name:'QA Ledger 1214',instructions:trace.versions[0].instructions,tools:[]}
  const source=promptOnly ? {requestId:'import',contractFile:'ledger.json',contractFileSha256:createHash('sha256').update(bytes).digest('hex')} : {contract:trace.contract}
  const submit={action:'create',mode:'optimize',...source,spec}
  let failedId
  if(reuse){
    const start=async(name,input)=>{
      const next={...agent,session:{id:name}}
      agents.roots=()=>[next]
      service.registerBenchmark({...options,sessionId:name,runId:name})
      Object.assign(boundary,{lastTurn:1,openTurnStartSeq:0})
      try{return await tool.execute(input,{agent:next})}
      finally{Object.assign(boundary,{lastTurn:0,openTurnStartSeq:null})}
    }
    const failed=await start('empty-baseline',submit)
    failedId=failed.experimentId
    assert.equal(failed.stopReason,'measurement-incomplete')
    const previous=service.store.get(failedId)
    options.baselineBundleSha256=previous.versions[0].bundle.digest
    warmup=false
    await assert.rejects(start('mismatch',{...submit,spec:{...spec,instructions:'Changed'}}),/incompatible/)
    assert.equal(installs,1)
    agents.roots=()=>[agent]
  }
  service.registerBenchmark({...options,sessionId:session.id,runId:'ledger-replay'})
  Object.assign(boundary,{lastTurn:1,openTurnStartSeq:0})
  if(variant==='restart'){
    const {experimentId}=await call(submit)
    const saved=service.store.get(experimentId)
    // Simulate Host loss after dispatch and before recording the final result.
    saved.operation.status=saved.baseline.status=saved.versions[0].status='running'
    saved.currentVersionId=null
    delete saved.baseline.decision
    service.store.put(saved)
    const restarted=new CreatorService(ctx,{root,selfName:'sagemed-harness',runtime})
    restarted.store.recoverInterrupted()
    assert.equal(restarted.isPromptOnlyBenchmark(session),false)
    const owned=args=>restarted.execute({experimentId,...args},{agent,workbenchCall:true})
    const view=await owned({action:'inspect'})
    assert.equal(view.recovery.next,'reconcile')
    assert.equal(view.baseline.status,'outcome-unknown')
    await assert.rejects(owned({action:'reconcile',versionId:'v2'}))
    await assert.rejects(restarted.execute({action:'reconcile',experimentId,versionId:'v1'},{agent:{session:{id:'other'}}}))
    await owned({action:'reconcile',versionId:'v1'})
    assert.equal((await owned({action:'inspect'})).recovery.next,'stop')
    await assert.rejects(owned({action:'evaluate',versionId:'v1'}))
    assert.equal(installs,1)
    assert.equal(preflights,1)
    return
  }
  if(['approval-denied','lost-install-receipt'].includes(variant)){
    const run=service.benchmarkRuns.active(session,ctx)
    await assert.rejects(call(submit),/denied|lost receipt/)
    const {experimentId}=run
    const inspect={action:'inspect',experimentId}
    const resume={action:'resume',experimentId,versionId:'v1'}
    const denied=variant==='approval-denied'
    assert.equal(run.opState,denied?'failed-retryable':'outcome-unknown')
    await assert.rejects(call(resume),/Inspect/)
    const state=await call(inspect)
    assert.equal(state.recovery.next,denied?'resume-install':'reconcile')
    await assert.rejects(call({...resume,versionId:'v2'}))
    if(denied){
      const restarted=new CreatorService(ctx,{root,selfName:'sagemed-harness',runtime})
      const owned=args=>restarted.execute({experimentId,...args},{agent,workbenchCall:true})
      assert.equal((await owned(inspect)).recovery.next,'new-benchmark')
      const install={action:'install',versionId:'v1'}
      await assert.rejects(owned(install),/OPTIMIZATION_NOT_REQUESTED|BENCHMARK_MISMATCH/)
      assert.equal(installs,1)
      assert.equal(restarted.store.get(experimentId).operation.status,'not-dispatched')
    } else {
      await assert.rejects(call(resume))
      await assert.rejects(call({action:'stage',experimentId}))
      await call({...resume,action:'reconcile'})
      assert.equal((await call(inspect)).recovery.next,'resume-evaluate')
      assert.equal(preflights,1)
    }
    const result=await call(resume)
    assert.equal(run.opState,'idle')
    assert.equal(result.activeParent.versionId,'v1')
    assert.equal(result.attempt.decision.outcome,'baseline')
    await call(inspect)
    await assert.rejects(call(resume))
    assert.equal(installs,denied?2:1)
    assert.equal(preflights,1)
    return
  }
  const first=await call(submit)
  const {experimentId}=first
  if(variant.startsWith('critic-')){
    const next={action:'stage',experimentId,spec:{instructions:trace.versions[1].instructions},
      proposal:{hypothesis:'Compute missing fields',changeSummary:'Add field rules',expectedEffect:'More accurate aggregation'}}
    await assert.rejects(call({...next,expectedParentVersionId:'v2'}),/Stale expectedParentVersionId/)
    const setupFails=variant==='critic-setup'
    if(setupFails){
      const snapshot=service.examinerSnapshot.bind(service)
      service.examinerSnapshot=async(...args)=>{
        service.examinerSnapshot=snapshot
        throw new Error('examiner setup failed')
      }
    }
    const pending=call({...next,expectedParentVersionId:'v1'})
    if(['critic-contradiction','critic-exhausted'].includes(variant)){
      await assert.rejects(pending,/Critic/i)
      const noDelivery=async()=>{
        const saved=service.store.get(experimentId)
        await assert.rejects(service.savableVersion(saved,'v2'),/usable/)
        await assert.rejects(call({action:'run_task',experimentId,versionId:'v2',requestId:'blocked',task:{input:'leaderQty'}}),/usable/)
        assert.equal(tasks,0)
      }
      if(variant==='critic-exhausted'){
        for(let i=0;i<2;i++){
          assert.equal((await call({action:'inspect',experimentId})).recovery.next,'resume-evaluate')
          await noDelivery()
          await assert.rejects(call({action:'resume',experimentId,versionId:'v2'}),/Critic/i)
        }
        assert.equal(installs,2)
      }
      const view=await call({action:'inspect',experimentId})
      assert.equal(reviews,variant==='critic-exhausted'?6:1)
      assert.equal(view.attempts.length,0)
      await noDelivery()
      assert.equal(view.versions[1].status,'failed')
      assert.equal(view.consecutiveReviewBlocks,1)
      if(variant==='critic-exhausted'){
        assert.equal(view.status,'max-rounds')
        assert.equal(view.stopReason,'candidate-round-limit')
        await assert.rejects(call(next))
      }
      assert.equal(service.summary().experiments.find(e=>e.id===experimentId).attempts,1)
      const saved=service.store.get(experimentId)
      saved.versions[1].status='ready' // legacy receipt
      await assert.rejects(service.savableVersion(saved,'v2'),/usable/)
      assert.notEqual(view.recovery.next,'resume-evaluate')
      await assert.rejects(call({action:'resume',experimentId,versionId:'v2'}))
      assert.doesNotMatch(JSON.stringify(view),/PRIVATE/)
      return
    }
    if(variant==='critic-resume'||setupFails){
      await assert.rejects(pending,/Critic/i)
      const resume={action:'resume',experimentId,versionId:'v2'}
      await assert.rejects(call(resume),/Inspect/)
      const view=await call({action:'inspect',experimentId})
      assert.equal(view.recovery.next,'resume-evaluate')
      assert.equal(reviews,setupFails?0:2)
      assert.equal(view.attempts.length,0)
      await assert.rejects(call(next))
      const result=await call(resume)
      assert.equal(result.attempt.candidateId,'v2')
      assert.equal(installs,2)
      assert.equal(preflights,2)
      assert.equal(reviews,setupFails?1:3)
      const saved=service.store.get(experimentId)
      assert.equal(saved.versions.length,2)
      assert.equal(saved.versions[1].criticHistory[0].retryRuns?.length??0,setupFails?0:1)
      assert.equal(saved.attempts.length,1)
      await call({action:'inspect',experimentId})
      await assert.rejects(call(resume))
      return
    }
    if(variant==='critic-flip')await assert.rejects(pending,/Critic/i)
    else {
      const result=await pending
      assert.equal(result.critic.allowed,false)
      assert.equal(result.activeParent.versionId,'v1')
      assert.equal(result.activeParent.instructions,spec.instructions)
      assert.equal(result.activeParent.lastCandidateId,'v2')
      assert.equal(result.activeParent.lastDecision,'blocked')
      assert.ok(result.activeParent.diffFromParent.addedLines>0)
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE/)
    }
    const state=await call({action:'inspect',experimentId})
    assert.equal(state.activeParent.instructions,undefined)
    if(variant==='critic-flip')assert.notEqual(state.recovery.next,'resume-evaluate')
    assert.doesNotMatch(JSON.stringify(state),/PRIVATE/)
    assert.equal(state.attempts.length,0)
    assert.equal(reviews,2)
    const critic=service.store.get(experimentId).versions.at(-1).critic
    assert.equal(critic.retryRuns.length,1)
    assert.equal(critic.status,variant==='critic-flip'?'failed':'blocked')
    return
  }
  if(reuse){
    assert.equal(first.installed.reusedBaseline,true)
    assert.notEqual(failedId,experimentId)
    assert.equal(service.store.get(failedId).stopReason,'measurement-incomplete')
    assert.equal(installs,1)
    assert.equal(preflights,2)
  }
  const steps=[]
  for(const [i,v] of (auto?.versions ?? trace.versions).entries()){
    const receipt=i ? await call({action:'stage',experimentId,spec:{instructions:v.instructions},intervention:'instructions',
      proposal:v.proposal ?? {hypothesis:'Compute missing fields',changeSummary:'Add field rules',expectedEffect:'More accurate aggregation'}}) : first
    if(promptOnly){
      assert.equal(receipt.installed?.preflight.status,'passed',JSON.stringify([receipt.next,receipt.status,receipt.version?.preflight]))
      const compact=JSON.parse(tool.output.render({action:i?'stage':'create'},receipt)[0].text)
      assert.equal(compact.activeParent.versionId,receipt.currentVersionId)
      assert.equal(compact.activeParent.lastCandidateId,v.id)
      assert.equal(compact.attempt.candidateSummary.perTask.length,trace.contract.tasks.length)
      if(i)assert.ok(compact.activeParent.diffFromParent)
      steps.push(receipt)
    } else {
      await call({action:'install',experimentId,versionId:v.id})
      steps.push(await call({action:'evaluate',experimentId,versionId:v.id}))
    }
  }
  if(auto){
    assert.deepEqual(steps.map(s=>s.attempt.candidateSummary.quality),[.25,1,1])
    assert.deepEqual(steps.map(s=>s.attempt.decision.outcome),auto.comparisons.map(c=>c.outcome))
    assert.equal(steps[2].stopReason,auto.stopReason)
    assert.ok(Object.values(replies).every(r=>!r.length))
    const inspected=await call({action:'inspect',experimentId})
    assert.equal(inspected.currentVersionId,auto.selectedVersion)
    const compact=JSON.parse(tool.output.render({action:'inspect',experimentId},inspected)[0].text)
    assert.equal(compact.activeParent.versionId,auto.selectedVersion)
    assert.equal(compact.activeParent.instructions,undefined)
    assert.equal(compact.versions.some(v=>v.spec),false)
    assert.equal(installs,3)
    if(reuse)assert.equal(preflights,4)
    const delivery=await call({action:'run_task',experimentId,versionId:inspected.currentVersionId,
      requestId:'delivery',task:{input:auto.delivery.input}})
    assert.equal(tasks,1)
    assert.equal(delivery.status,'completed')
    assert.equal(delivery.answerCheck.status,'structure-verified')
    assert.deepEqual(JSON.parse(delivery.run.output[0].text),auto.delivery.recomputed)
    if(reuse){
      const pins=service.store.get(experimentId).versions.slice(1).map(v=>v.bundle.digest)
      const fixed={...agent,session:{id:'fixed-replay'}}
      agents.roots=()=>[fixed]
      Object.assign(boundary,{lastTurn:0,openTurnStartSeq:null})
      service.registerBenchmark({...options,sessionId:fixed.session.id,runId:'fixed',candidateBundleSha256s:pins})
      Object.assign(boundary,{lastTurn:1,openTurnStartSeq:0})
      const replay=args=>tool.execute(args,{agent:fixed})
      replies.v1.push(...base.candidate.measurements)
      replies.v2.push(...one.candidate.measurements,...two.parent.measurements)
      replies.v3.push(...two.candidate.measurements)
      const fixedId=(await replay(submit)).experimentId
      for(const v of auto.versions.slice(1)){
        const next={action:'stage',experimentId:fixedId,spec:{instructions:v.instructions},proposal:v.proposal}
        await assert.rejects(replay({...next,spec:{instructions:v.instructions+' changed'}}),/incompatible/)
        const verdict=await replay(next)
        assert.equal(verdict.installed.reusedCandidate,true)
      }
      assert.equal(service.store.get(fixedId).currentVersionId,auto.selectedVersion)
      assert.equal(installs,3)
      assert.equal(preflights,7)
      assert.ok(Object.values(replies).every(r=>!r.length))
    }
    return
  }
  assert.deepEqual(steps.map(s=>s.attempt.candidateSummary.quality),[.25,.5,null])
  assert.equal(steps[2].attempt.decision.outcome,'inconclusive')
  assert.equal(steps[2].attempt.candidate[1].assessment.failureReason,'empty-final-answer')
  assert.equal(steps[2].attempt.candidate[1].assessmentStatus,'incomplete')
  assert.equal(steps[2].currentVersionId,'v2')
  assert.equal(steps[2].stopReason,'measurement-incomplete')
  assert.equal(service.store.get(experimentId).noImprovement,0)
  // The second candidate ran first in its pair and had no visible answer.
  // Its unmatched parent would not be comparable and must not be dispatched.
  assert.deepEqual(replies,{v1:[],v2:two.parent.measurements.slice(1),v3:[]})
  assert.equal(steps[2].attempt.parent.length,1)
  const summary=JSON.parse(tool.output.render({action:'evaluate'},steps[2])[0].text)
  assert.equal(summary.attempt.candidateSummary.examples[0].assessment.failureReason,'empty-final-answer')
  const request={action:'run_task',experimentId,versionId:'v2',requestId:'delivery',task:{input:trace.delivery.input,delivery:{format:'json',requiredFields:['total']}}}
  const failed=await call(request)
  assert.equal(failed.status,'attention-required')
  assert.deepEqual(failed.answerCheck.missing,['leader','leaderQty'])
  assert.equal((await call(request)).id,failed.id)
  assert.equal(tasks,1)
  const good=await call({...request,requestId:'followup',...(promptOnly ? {} : {task:undefined,sourceRunId:failed.id})})
  assert.equal(good.status,'completed')
  assert.equal(good.answerCheck.status,'structure-verified')
  const empty=await call({...request,requestId:'empty'})
  assert.equal(empty.status,'attention-required')
  assert.equal(empty.answerCheck.reason,'empty-final-answer')
  assert.doesNotMatch(tool.output.render(request,empty)[0].text,/internal/)
})
