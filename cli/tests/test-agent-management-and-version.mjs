import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import {planCli} from '../../integrations/shusheng-qingnang/lib/creator/cli-policy.js'
import {entryEffects} from '../../integrations/shusheng-qingnang/lib/creator/entry-workflow.js'

test('removeAgent hides experiment from drafts and re-save restores visibility', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-agent-mgmt-'))
  try {
    const svc = new CreatorService({}, {root, runtime: {capabilities: () => ({missing: {}})}})
    const expId = 'exp-test-1'
    const next = structuredClone(svc.store.state)
    next.experiments[expId] = {
      id: expId,
      name: 'Original Name',
      mode: 'build',
      ownerSessionId: 'sess-1',
      status: 'ready',
      updatedAt: '2026-12-08T00:00:00Z',
      contract: {maxRounds: 2, evaluation: {protocol: 'rsi-v3'}},
      attempts: [],
      versions: [{id: 'v1', status: 'ready', application: 'applied', bundle: {presetId: 'qn-med:exp-test-1:v1', digest: 'a'.repeat(64), spec: {instructions: 'Test', tools: []}}}],
    }
    next.agents[expId] = {
      id: expId,
      name: 'Original Name',
      presetId: 'qn-med:exp-test-1:v1',
      version: 'v1',
      publishedAt: '2026-12-08T00:00:00Z',
    }
    svc.store.save(next)

    const renamed = await svc.renameAgent({experimentId: expId, name: 'Renamed Agent'})
    assert.equal(renamed.name, 'Renamed Agent')
    assert.equal(svc.store.state.experiments[expId].name, 'Renamed Agent')

    const removed = await svc.removeAgent({experimentId: expId})
    assert.equal(removed.ok, true)
    assert.equal(Object.hasOwn(svc.store.state.agents, expId), false)
    assert.equal(svc.store.state.experiments[expId].libraryHidden, true)
    assert.equal(svc.summary().experiments.find(e => e.id === expId).libraryHidden, true)

    // Deleting an unsaved draft removes it completely from experiments
    const delRes = await svc.hideDraft({experimentId: expId})
    assert.equal(delRes.deleted, true)
    assert.equal(Object.hasOwn(svc.store.state.experiments, expId), false)
  } finally {
    await fs.rm(root, {recursive: true, force: true})
  }
})

test('planCli and entryEffects classify --from local files vs PMCID/HTTPS URLs safely', async () => {
  const pmcidReq = planCli({args: ['create', 'draft', 'extract methods', '--from', 'PMC7094941']})
  assert.deepEqual(pmcidReq.files, [])
  assert.equal(pmcidReq.entry.paper, true)
  assert.equal(pmcidReq.entry.externalPapers, true)
  await entryEffects(pmcidReq, {inventory: os.tmpdir(), native: {}})
  assert.equal(pmcidReq.modelGeneration, true)
  assert.match(pmcidReq.approvalReason, /public HTTPS sources|open literature/i)

  const urlReq = planCli({args: ['create', 'draft', 'wrap repo', '--from', 'https://github.com/uni-medical/Sage-Med-Harness']})
  assert.deepEqual(urlReq.files, [])
  assert.equal(urlReq.entry.paper, true)
  assert.equal(urlReq.entry.externalPapers, true)
  await entryEffects(urlReq, {inventory: os.tmpdir(), native: {}})
  assert.equal(urlReq.modelGeneration, true)
  assert.ok(urlReq.approvalReason)

  const localReq = planCli({args: ['create', 'draft', 'from pdf', '--from', './method.pdf']})
  assert.deepEqual(localReq.files, [{index: 4, path: './method.pdf'}])
  assert.equal(localReq.entry.paper, true)
  assert.equal(localReq.entry.externalPapers, false)

  const queryReq = planCli({args: ['create', 'draft', 'find clinical trial component']})
  assert.equal(queryReq.research, false)
  assert.equal(queryReq.entry.paper, false)
  assert.equal(queryReq.entry.externalPapers, false)

  assert.throws(
    () => planCli({args: ['create', 'draft', 'bad url', '--from', 'http://example.com/page']}),
    /--from requires a local native-FS file, PMCID, or public HTTPS URL/,
  )
})
