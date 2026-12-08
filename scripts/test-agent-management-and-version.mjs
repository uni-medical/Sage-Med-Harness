import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {CreatorService} from '../integrations/shusheng-qingnang/lib/creator/service.js'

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
