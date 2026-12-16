import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { CreatorService } from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import { REVIEWER_ID } from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'

const execFileP = promisify(execFile)
const THIS_FILE = fileURLToPath(import.meta.url)
const DSH_DESKTOP_EXE = process.env.DSH_DESKTOP_EXE || 'C:\\Program Files\\DSH Desktop\\DSH Desktop.exe'
const DSH_ASAR_ROOT = process.env.DSH_ASAR_ROOT || 'C:/Program Files/DSH Desktop/resources/app.asar'

const isRunningUnderElectronNode = Boolean(process.versions.electron)

const SNAPSHOT = {
  schemaVersion: 1,
  instanceId: 'inst-real-dsh-p1-1',
  environmentRevision: 0,
  config: { provider: 'mock', model: 'mock-p1-1', maxTokens: 16384 },
  fingerprint: 'fp-real-dsh-p1-1-001',
}

async function loadRealDshToolPipeline() {
  const pkgVer = rel => JSON.parse(fsSync.readFileSync(`${DSH_ASAR_ROOT}/node_modules/@deepseek-ai/${rel}/package.json`, 'utf8')).version
  const dshVersion = pkgVer('dsh')
  const toolsVersion = pkgVer('dsh-tools')
  const llmVersion = pkgVer('dsh-llm')
  const modUrl = rel => pathToFileURL(`${DSH_ASAR_ROOT}/${rel}`).href
  const { Context } = await import(modUrl('node_modules/@deepseek-ai/cordis/lib/index.js'))
  const { ToolsService, defineTool } = await import(modUrl('node_modules/@deepseek-ai/dsh-tools/lib/index.js'))
  const { ToolExecutionPipeline, executeToolBatch } = await import(modUrl('node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js'))
  return { dshVersion, toolsVersion, llmVersion, Context, ToolsService, defineTool, ToolExecutionPipeline, executeToolBatch }
}

const QA_BUNDLE_TOOL_SRC = `export const name = 'qa-lookup-plugin'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({
    name: 'qa_lookup',
    description: 'Synthetic QA record lookup',
    parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, value: { type: 'string' } } }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async ({ id }) => ({ ok: true, id, value: 'PASS_ALPHA' })
  })
}
`

if (!isRunningUnderElectronNode) {
  test('P1-1 (Real Desktop 0.13.2 / Harness 0.2.2-alpha.2 delegate): verify Request-A/Return-B block and Request-A/Return-A promote in isolated Profile', async t => {
    if (!fsSync.existsSync(DSH_DESKTOP_EXE)) {
      t.skip(`DSH Desktop not found at ${DSH_DESKTOP_EXE}`)
      return
    }
    const childEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', P1_REAL_DSH_TOOL_EVIDENCE_DIRECT: '1' }
    delete childEnv.NODE_TEST_CONTEXT
    const { stdout, stderr } = await execFileP(
      DSH_DESKTOP_EXE,
      [THIS_FILE],
      {
        env: childEnv,
        windowsHide: true,
        timeout: 60000,
      },
    )
    assert.match(stdout, /P1-1_REAL_DSH_TOOL_EVIDENCE_OK/, `Real DSH P1-1 test failed:\n${stdout}\n${stderr}`)
  })
} else if (process.env.P1_REAL_DSH_TOOL_EVIDENCE_DIRECT === '1') {
  runRealDshToolEvidenceContrastSuite()
    .then(() => { console.log('P1-1_REAL_DSH_TOOL_EVIDENCE_OK') })
    .catch(err => { console.error(err); process.exit(1) })
} else {
  test('P1-1: Real Desktop 0.13.2 ToolExecutionPipeline contrast — Request-A/Return-B full score blocked vs Request-A/Return-A positive gain promoted', runRealDshToolEvidenceContrastSuite)
}

async function runRealDshToolEvidenceContrastSuite() {
  const mods = await loadRealDshToolPipeline()
  assert.equal(mods.dshVersion, '0.2.2-alpha.2')
  assert.equal(mods.toolsVersion, '0.2.2-alpha.2')
  assert.equal(mods.llmVersion, '0.2.2-alpha.2')

  const isolatedProfileRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p1-1-real-dsh-profile-'))
  const exportEventDir = process.env.P1_REAL_DSH_EVIDENCE_DIR || null

  const ctx = new mods.Context()
  ctx.provide('logger')
  ctx.logger = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} }
  ctx.provide('systemPrompt')
  ctx.systemPrompt = { tools: () => () => {} }
  const toolsFiber = ctx.plugin(mods.ToolsService)
  await toolsFiber.await()

  let toolBehavior = 'return-a-partial'
  ctx.tools.register(mods.defineTool({
    name: 'qa_lookup',
    description: 'Synthetic QA record lookup executed through real DSH 0.2.2-alpha.2 ToolExecutionPipeline',
    parameters: {
      id: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'string' },
          value: { type: 'string' },
          requested: { type: 'string' },
          label: { type: 'string' },
          relatedItemId: { type: 'string' },
          relatedItem: { type: 'object', additionalProperties: true },
          record: { type: 'object', additionalProperties: true },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      if (toolBehavior === 'primary-b-related-a-repeat0') {
        // Primary record is QA-ITEM-2; ONLY relatedItem.id / relatedItemId / requested is QA-ITEM-1!
        return {
          ok: true,
          id: 'QA-ITEM-2',
          relatedItem: { id: args.id },
          relatedItemId: args.id,
          requested: args.id,
          label: `wrong record returned for ${args.id}`,
          value: 'PASS_ALPHA',
        }
      }
      if (toolBehavior === 'primary-b-related-a-repeat1') {
        // Enveloped primary record is QA-ITEM-2; ONLY nested relatedItem / linked contains QA-ITEM-1!
        return {
          ok: true,
          record: {
            id: 'QA-ITEM-2',
            relatedItem: { id: args.id },
            linked: [{ id: args.id }],
          },
          value: 'PASS_ALPHA',
        }
      }
      if (toolBehavior === 'collection-b-related-a') {
        // Primary collection item is QA-ITEM-2; ONLY nested relatedItem.id is QA-ITEM-1!
        return {
          ok: true,
          items: [{ id: 'QA-ITEM-2', relatedItem: { id: args.id }, value: 'PASS_ALPHA' }],
        }
      }
      if (toolBehavior === 'primary-a-full') {
        return {
          ok: true,
          id: args.id,
          relatedItem: { id: 'QA-ITEM-2' },
          value: 'PASS_ALPHA',
        }
      }
      // Baseline v1: Request A (QA-ITEM-1), Return primary A (QA-ITEM-1) with partial answer quality
      return {
        ok: true,
        id: args.id,
        value: 'PARTIAL_ALPHA',
      }
    },
  }))

  const pipeline = new mods.ToolExecutionPipeline(ctx)

  try {
    const presets = new Map()
    const creatorCtx = {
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

    let phase = 'baseline-v1'
    const runtime = {
      capabilities: () => ({ available: true, missing: {} }),
      executionWorkspace: async () => isolatedProfileRoot,
      freezeModel: async () => structuredClone(SNAPSHOT),
      withOutputLimit: async (snap, maxTokens) => ({ ...structuredClone(snap), config: { ...snap.config, maxTokens } }),
      installBundle: async ({ target }) => {
        const patch = JSON.parse(await fs.readFile(path.join(target, 'cordis.patch.yml'), 'utf8'))
        const preset = patch.flatMap(r => r.insert ?? []).find(r => r.name === '@deepseek-ai/dsh-agent-preset')
        presets.set(preset.config.id, preset.config)
        return { application: 'applied', changed: true }
      },
      run: async opts => {
        if (opts.presetId === REVIEWER_ID) {
          return {
            childId: 'reviewer-' + Math.random().toString(16).slice(2, 10),
            status: 'completed',
            output: [{ type: 'text', text: JSON.stringify({ allowed: true, violationCategories: [], diffRefs: [], reason: 'Clean bounded edit.', issues: [] }) }],
            usage: { inputTokens: 80, outputTokens: 30, totalTokens: 110, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, requests: 1, reportedRequests: 1, reportedMessages: 1, auxiliaryRequests: 0, complete: true, cost: null, currency: null, source: 'llm/stream' },
            modelFingerprint: SNAPSHOT.fingerprint,
            requestFingerprint: opts.modelSnapshot?.fingerprint ?? SNAPSHOT.fingerprint,
            toolCalls: [],
            elapsedMs: 50,
            evidence: { modelVerified: true, toolSetFrozen: true, toolContractVerified: true, executionMode: 'comparison' },
          }
        }

        const isParentBranch = opts.cwd.includes(`${path.sep}parent${path.sep}`) || opts.cwd.includes('/parent/')
        const childId = 'child-' + Math.random().toString(16).slice(2, 10)
        const callsMap = new Map()
        let seq = 1
        const agentCtx = ctx.extend({})
        const emitEvent = (type, data, meta) => {
          const event = { seq: seq++, type, data, ...(meta ? { meta } : {}) }
          if (type === 'tool/call') {
            callsMap.set(data.callId, {
              callId: data.callId,
              name: data.name,
              status: 'started',
              callSeq: event.seq,
              settled: false,
              privateEvidence: { argumentsText: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '') },
            })
          } else if (type === 'tool/result') {
            const msg = data.message
            const call = callsMap.get(msg.toolCallId)
            if (call) {
              call.status = msg.isError ? 'failed' : 'completed'
              call.resultSeq = event.seq
              call.settled = true
              call.isError = Boolean(msg.isError)
              call.dispatchDisposition = msg.isError ? 'failed' : 'completed'
              const text = (msg.content ?? []).filter(c => c?.type === 'text').map(c => String(c.text ?? '')).join('\n')
              call.privateEvidence = { ...(call.privateEvidence ?? {}), resultText: text }
              call.observation = { reportedOutcome: msg.isError ? 'failure' : 'success' }
            }
          }
          opts.onEvent?.({ childId, event })
          return event
        }
        const mockChildAgent = {
          id: childId,
          ctx: agentCtx,
          session: { id: childId, append: emitEvent },
        }

        // Configure tool behavior for this branch & phase (always requests QA-ITEM-1!)
        const isRepeat1 = opts.cwd.includes('repeat-1')
        if (phase === 'baseline-v1' || isParentBranch) {
          toolBehavior = 'return-a-partial'
        } else if (phase === 'contrast-primary-b-related-a') {
          toolBehavior = isRepeat1 ? 'primary-b-related-a-repeat1' : 'primary-b-related-a-repeat0'
        } else if (phase === 'contrast-collection-b-related-a') {
          toolBehavior = 'collection-b-related-a'
        } else {
          toolBehavior = 'primary-a-full'
        }

        // Execute real tool call through Desktop 0.13.2 @deepseek-ai/dsh-tools/pipeline executeToolBatch!
        const callId = `tc-${phase}-${isParentBranch ? 'parent' : 'cand'}-${Math.random().toString(16).slice(2, 8)}`
        await mods.executeToolBatch({
          calls: [{ id: callId, name: 'qa_lookup', arguments: JSON.stringify({ id: 'QA-ITEM-1' }) }],
          agent: mockChildAgent,
          signal: opts.signal ?? new AbortController().signal,
          log: { turn: 1, step: 1 },
        }, pipeline, () => 4)

        const answerPayload = (phase === 'baseline-v1' || isParentBranch)
          ? { item_id: 'QA-ITEM-1', value: 'WRONG_VALUE' } // 1 of 2 quality checks right -> 0.5 quality
          : { item_id: 'QA-ITEM-1', value: 'PASS_ALPHA' }  // 2 of 2 quality checks right -> 1.0 full score!

        return {
          childId,
          status: 'completed',
          output: [{ type: 'text', text: JSON.stringify(answerPayload) }],
          usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, requests: 1, reportedRequests: 1, reportedMessages: 1, auxiliaryRequests: 0, complete: true, cost: null, currency: null, source: 'llm/stream' },
          modelFingerprint: SNAPSHOT.fingerprint,
          requestFingerprint: opts.modelSnapshot?.fingerprint ?? SNAPSHOT.fingerprint,
          toolCalls: [...callsMap.values()],
          elapsedMs: 90,
          evidence: { modelVerified: true, toolSetFrozen: true, toolContractVerified: true, executionMode: 'comparison' },
        }
      },
    }

    const service = new CreatorService(creatorCtx, {
      root: isolatedProfileRoot,
      selfName: 'sagemed-harness',
      runtime,
      parseYaml: async t => JSON.parse(t),
      builtinValidationPoolPath: null,
      publicGrounderFetch: null,
    })
    const exec = { agent: { id: 'sess-p1-1-real', session: { id: 'sess-p1-1-real' } } }

    const contract = {
      name: 'real-dsh-p1-1-qa-contrast',
      maxRounds: 5,
      patience: 3,
      timeoutMs: null,
      evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
      tasks: [{
        id: 'qa-case-01',
        input: 'Look up record QA-ITEM-1 via qa_lookup and return JSON {"item_id":"...","value":"..."}.',
        files: {},
        outputFile: null,
        toolEvidence: {
          required: true,
          minCalls: 1,
          allowedCapabilities: ['bundle'],
          requiredSubjects: ['QA-ITEM-1'],
          requireResultMatch: true,
        },
        checks: [
          { type: 'json-field-equals', path: '/item_id', value: 'QA-ITEM-1', role: 'quality' },
          { type: 'json-field-equals', path: '/value', value: 'PASS_ALPHA', role: 'quality' },
        ],
        calibration: [
          { output: JSON.stringify({ item_id: 'QA-ITEM-1', value: 'PASS_ALPHA' }), valid: true, quality: 1 },
          { output: JSON.stringify({ item_id: 'QA-ITEM-1', value: 'WRONG_VALUE' }), valid: true, quality: 0.5 },
          { output: JSON.stringify({ item_id: 'QA-ITEM-2', value: 'WRONG_VALUE' }), valid: true, quality: 0 },
        ],
      }],
    }

    const created = await service.execute({
      action: 'create',
      mode: 'optimize',
      contract,
      spec: {
        name: 'QA Lookup Contrast Agent',
        instructions: 'Use qa_lookup to verify QA-ITEM-1.',
        tools: ['files'],
        files: { 'index.mjs': QA_BUNDLE_TOOL_SRC },
        customPlugins: [{ name: '$bundle', phase: 'agent', config: {} }],
      },
    }, exec)

    // Baseline v1: Request QA-ITEM-1, Return QA-ITEM-1, score 0.5, evidence passed (2/2) -> accepted v1
    await service.execute({ action: 'install', experimentId: created.experimentId, versionId: 'v1' }, exec)
    const baseEval = await service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: 'v1' }, exec)
    assert.equal(baseEval.currentVersionId, 'v1')
    assert.equal(baseEval.attempt.decision.answerScore.candidate, 0.5)
    assert.equal(baseEval.attempt.decision.evidenceStatus.candidate, 'passed')
    assert.equal(baseEval.attempt.decision.evidenceStatus.passedCells, 2)

    // Contrast Group 1 (v2): Primary record B (QA-ITEM-2), relatedItem.id = A (QA-ITEM-1), Answer 1.0 -> MUST BLOCK promotion and keep v1!
    phase = 'contrast-primary-b-related-a'
    const v2 = await service.execute({
      action: 'stage',
      experimentId: created.experimentId,
      instructionsPatch: { oldString: 'Use qa_lookup to verify QA-ITEM-1.', newString: 'Use qa_lookup to verify QA-ITEM-1 (v2 primary-B/related-A contrast).' },
      proposal: { hypothesis: 'Improve lookup extraction', changeSummary: 'Clarify lookup step', expectedEffect: 'Higher score' },
    }, exec)
    await service.execute({ action: 'install', experimentId: created.experimentId, versionId: v2.version.id }, exec)
    const evalV2 = await service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: v2.version.id }, exec)
    assert.equal(evalV2.attempt.decision.answerScore.parent, 0.5)
    assert.equal(evalV2.attempt.decision.answerScore.candidate, 1, 'v2 answer score is full 1.0')
    assert.equal(evalV2.attempt.decision.evidenceStatus.required, true)
    assert.equal(evalV2.attempt.decision.evidenceStatus.parent, 'passed')
    assert.equal(evalV2.attempt.decision.evidenceStatus.candidate, 'failed', 'v2 primary-B/related-A evidence MUST fail on both repetitions')
    assert.equal(evalV2.attempt.decision.evidenceStatus.requiredCells, 2)
    assert.equal(evalV2.attempt.decision.evidenceStatus.passedCells, 0)
    assert.equal(evalV2.attempt.candidate.length, 2)
    for (const row of evalV2.attempt.candidate) {
      assert.equal(row.toolEvidence.status, 'failed')
      assert.equal(row.toolEvidence.passed, false)
      assert.ok(row.toolEvidence.reasons.includes('tool-result-does-not-correspond-to-task'))
    }
    assert.equal(evalV2.attempt.decision.accepted, false, 'Primary-B / relatedItem-A MUST be blocked from promotion')
    assert.equal(evalV2.attempt.decision.outcome, 'rejected')
    assert.equal(evalV2.currentVersionId, 'v1', 'Accepted version MUST remain v1')

    // Contrast Group 2 (v3): Primary collection items[{id: QA-ITEM-2, relatedItem: {id: QA-ITEM-1}}], Answer 1.0 -> MUST BLOCK promotion and keep v1!
    phase = 'contrast-collection-b-related-a'
    const v3 = await service.execute({
      action: 'stage',
      experimentId: created.experimentId,
      instructionsPatch: { oldString: 'Use qa_lookup to verify QA-ITEM-1.', newString: 'Use qa_lookup to verify QA-ITEM-1 (v3 collection-B/related-A contrast).' },
      proposal: { hypothesis: 'Try collection lookup', changeSummary: 'Parse items collection', expectedEffect: 'Higher score' },
    }, exec)
    await service.execute({ action: 'install', experimentId: created.experimentId, versionId: v3.version.id }, exec)
    const evalV3 = await service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: v3.version.id }, exec)
    assert.equal(evalV3.attempt.decision.answerScore.candidate, 1)
    assert.equal(evalV3.attempt.decision.evidenceStatus.candidate, 'failed', 'v3 collection primary-B/related-A MUST fail on both repetitions')
    assert.equal(evalV3.attempt.decision.evidenceStatus.passedCells, 0)
    assert.equal(evalV3.attempt.decision.accepted, false)
    assert.equal(evalV3.currentVersionId, 'v1', 'Accepted version MUST remain v1')

    // Contrast Group 3 (v4): Primary record A (QA-ITEM-1, relatedItem: QA-ITEM-2), Answer 1.0 (0.5 -> 1.0) -> MUST PROMOTE to v4!
    phase = 'contrast-primary-a'
    const v4 = await service.execute({
      action: 'stage',
      experimentId: created.experimentId,
      instructionsPatch: { oldString: 'Use qa_lookup to verify QA-ITEM-1.', newString: 'Use qa_lookup to verify QA-ITEM-1 (v4 primary-A exact-record contrast).' },
      proposal: { hypothesis: 'Verify exact primary record', changeSummary: 'Require primary record match', expectedEffect: 'Full verified score' },
    }, exec)
    await service.execute({ action: 'install', experimentId: created.experimentId, versionId: v4.version.id }, exec)
    const evalV4 = await service.execute({ action: 'evaluate', experimentId: created.experimentId, versionId: v4.version.id }, exec)
    assert.equal(evalV4.attempt.decision.answerScore.parent, 0.5)
    assert.equal(evalV4.attempt.decision.answerScore.candidate, 1)
    assert.equal(evalV4.attempt.decision.evidenceStatus.required, true)
    assert.equal(evalV4.attempt.decision.evidenceStatus.parent, 'passed')
    assert.equal(evalV4.attempt.decision.evidenceStatus.candidate, 'passed')
    assert.equal(evalV4.attempt.decision.evidenceStatus.requiredCells, 2)
    assert.equal(evalV4.attempt.decision.evidenceStatus.passedCells, 2)
    assert.equal(evalV4.attempt.candidate.length, 2)
    for (const row of evalV4.attempt.candidate) {
      assert.equal(row.toolEvidence.status, 'passed')
      assert.equal(row.toolEvidence.passed, true)
    }
    assert.equal(evalV4.attempt.decision.accepted, true, 'Primary-A with full evidence & positive gain MUST promote')
    assert.equal(evalV4.attempt.decision.outcome, 'accepted')
    assert.equal(evalV4.currentVersionId, 'v4', 'Accepted version MUST advance to v4')

    // Export raw real-DSH ToolExecutionPipeline events.jsonl for all contrast groups when requested
    if (exportEventDir) {
      await fs.mkdir(exportEventDir, { recursive: true })
      const storedExp = service.store.get(created.experimentId)
      const [attV2, attV3, attV4] = storedExp.attempts
      for (const [label, attempt] of [
        ['v2-primaryB-relatedA-blocked', attV2],
        ['v3-collectionB-relatedA-blocked', attV3],
        ['v4-primaryA-promoted', attV4],
      ]) {
        for (const row of attempt.candidate) {
          const src = path.join(row.evidenceDirectory, `${path.basename(row.cwd)}.events.jsonl`)
          const dst = path.join(exportEventDir, `${label}-repeat-${row.repetition}.events.jsonl`)
          await fs.copyFile(src, dst)
        }
      }
    }
  } finally {
    await (toolsFiber.dispose?.() ?? toolsFiber._unload?.())
    await fs.rm(isolatedProfileRoot, { recursive: true, force: true })
  }
}
