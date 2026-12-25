// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePolicy, normalizeEvidenceGraph, selectBatch, createOrchestrator, SERVICE_NAME } from './index.mjs';

const MODS = ['cbt', 'bt', 'het', 'pdt', 'pmt'];

function makeGraph(id, modity, edgeCount) {
  const edges = [];
  for (let i = 0; i < edgeCount; i += 1) edges.push({ from: 'a', to: 'b-' + i, weight: 1 });
  return { graphId: id, clientId: 'client-one', groupId: 'group-' + id, modity, policyVersion: 'v0', edges };
}

function fullBatch(prefix) {
  const graphs = [];
  for (const mod of MODS) {
    for (let i = 0; i < 8; i += 1) graphs.push(makeGraph(prefix + '-' + mod + '-' + i, mod, 8));
  }
  return graphs;
}

test('positive', async () => {
  const calls = { optimize: [], validate: [] };
  const ctrl = createOrchestrator({
    activeAdapterId: 'v0',
    backends: {
      optimize: async (input) => { calls.optimize.push(input); return { checkpointId: 'v1' }; },
      validate: async (input) => { calls.validate.push(input); return { accepted: true }; }
    }
  });
  const live = ctrl.beginSession('positive-live');
  assert.equal(live.adapterId, 'v0');
  for (const graph of fullBatch('positive')) {
    const result = ctrl.ingestGraph(graph);
    assert.equal(result.accepted, true, result.reason);
  }
  assert.equal(ctrl.getState().bufferGraphIds.length, 40);
  for (let i = 0; i < 4; i += 1) {
    const result = await ctrl.completeSession('positive-s-' + i);
    assert.equal(result.status, 'not-eligible');
  }
  assert.equal(calls.optimize.length, 0);
  const accepted = await ctrl.completeSession('positive-s-4');
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.edgeTotal, 320);
  assert.equal(accepted.groupCount, 40);
  for (const mod of MODS) assert.equal(accepted.modityCounts[mod], 64);
  assert.equal(calls.optimize.length, 1);
  assert.equal(calls.validate.length, 1);
  assert.equal(calls.optimize[0].parentAdapterId, 'v0');
  assert.equal(calls.optimize[0].selection.edgeTotal, 320);
  assert.equal(calls.validate[0].candidateCheckpointId, 'v1');
  assert.equal(ctrl.getState().activeAdapterId, 'v1');
  assert.equal(ctrl.getState().bufferGraphIds.length, 0);
  assert.equal(ctrl.getSessionAdapter('positive-live').adapterId, 'v0');
  assert.equal(ctrl.beginSession('positive-next').adapterId, 'v1');
  const after = await ctrl.completeSession('positive-s-5');
  assert.equal(after.status, 'not-eligible');
});

test('negative', async () => {
  let optimizeCalls = 0;
  let validateCalls = 0;
  const ctrl = createOrchestrator({
    activeAdapterId: 'v0',
    backends: {
      optimize: async () => { optimizeCalls += 1; return { checkpointId: 'v1' }; },
      validate: async () => { validateCalls += 1; return { accepted: true }; }
    }
  });
  assert.equal(ctrl.beginSession('negative-live').adapterId, 'v0');
  for (const graph of fullBatch('negative')) assert.equal(ctrl.ingestGraph(graph).accepted, true);
  assert.equal(ctrl.getState().activeAdapterId, 'v0');
  assert.equal(ctrl.getState().bufferGraphIds.length, 40);
  assert.equal(ctrl.getState().completedSessions, 0);
  assert.equal(optimizeCalls, 0);
  assert.equal(validateCalls, 0);
  assert.equal(ctrl.beginSession('negative-next').adapterId, 'v0');
});

test('eligibility waits for admissible batch', async () => {
  let optimizeCalls = 0;
  const ctrl = createOrchestrator({
    activeAdapterId: 'v0',
    backends: {
      optimize: async () => { optimizeCalls += 1; return { checkpointId: 'v1' }; },
      validate: async () => ({ accepted: true })
    }
  });
  for (let i = 0; i < 5; i += 1) {
    const result = await ctrl.completeSession('wait-s-' + i);
    assert.equal(result.status, i < 4 ? 'not-eligible' : 'no-admissible-batch');
  }
  assert.equal(ctrl.getState().completedSinceAttempt, 5);
  assert.equal(ctrl.getState().bufferGraphIds.length, 0);
  assert.equal(optimizeCalls, 0);
  for (const graph of fullBatch('wait')) assert.equal(ctrl.ingestGraph(graph).accepted, true);
  assert.equal(ctrl.getState().bufferGraphIds.length, 40);
  const result = await ctrl.completeSession('wait-s-5');
  assert.equal(result.status, 'accepted');
  assert.equal(optimizeCalls, 1);
  assert.equal(ctrl.getState().activeAdapterId, 'v1');
  assert.equal(ctrl.getState().bufferGraphIds.length, 0);
});

test('validation rejection restores reserved graphs and keeps old active', async () => {
  let validateCalls = 0;
  const ctrl = createOrchestrator({
    activeAdapterId: 'v0',
    backends: {
      optimize: async () => ({ checkpointId: 'v1' }),
      validate: async () => { validateCalls += 1; return { accepted: false, reason: 'not-verified' }; }
    }
  });
  const graphs = fullBatch('reject');
  for (const graph of graphs) assert.equal(ctrl.ingestGraph(graph).accepted, true);
  let last = null;
  for (let i = 0; i < 5; i += 1) last = await ctrl.completeSession('reject-s-' + i);
  assert.equal(last.status, 'rejected');
  assert.equal(validateCalls, 1);
  assert.equal(ctrl.getState().activeAdapterId, 'v0');
  assert.equal(ctrl.getState().bufferGraphIds.length, 40);
  assert.equal(ctrl.getState().completedSinceAttempt, 0);
  for (const graph of graphs) assert.equal(ctrl.getState().bufferGraphIds.includes(graph.graphId), true);
  assert.equal(ctrl.beginSession('reject-next').adapterId, 'v0');
});

test('validation exception restores reserved graphs and keeps old active', async () => {
  const ctrl = createOrchestrator({
    activeAdapterId: 'v0',
    backends: {
      optimize: async () => ({ checkpointId: 'v1' }),
      validate: async () => { throw Error('backend-down'); }
    }
  });
  const graphs = fullBatch('except');
  for (const graph of graphs) assert.equal(ctrl.ingestGraph(graph).accepted, true);
  let last = null;
  for (let i = 0; i < 5; i += 1) last = await ctrl.completeSession('except-s-' + i);
  assert.equal(last.status, 'exception');
  assert.equal(ctrl.getState().activeAdapterId, 'v0');
  assert.equal(ctrl.getState().bufferGraphIds.length, 40);
  for (const graph of graphs) assert.equal(ctrl.getState().bufferGraphIds.includes(graph.graphId), true);
});

test('resolvePolicy uses paper defaults and validates overrides', () => {
  const def = resolvePolicy();
  assert.equal(def.eligibilitySessions, 5);
  assert.equal(def.preferencePairs, 320);
  assert.equal(def.minGroups, 32);
  assert.equal(def.modalityFloor, 0.2);
  assert.equal(def.modalities.length, 5);
  const custom = resolvePolicy({ eligibilitySessions: 2, preferencePairs: 16, minGroups: 1, modalityFloor: 0, modalities: ['cbt'] });
  assert.equal(custom.eligibilitySessions, 2);
  assert.equal(custom.preferencePairs, 16);
  assert.equal(custom.modalities.length, 1);
  let threw = false;
  try { resolvePolicy({ eligibilitySessions: 0 }); } catch (error) { threw = true; }
  assert.equal(threw, true);
});

test('selectBatch enforces exact edge total, modality quorum and group floor', () => {
  const buffer = fullBatch('sel').map((graph) => normalizeEvidenceGraph(graph).entry);
  const selected = selectBatch(buffer, undefined);
  assert.ok(selected);
  assert.equal(selected.edgeTotal, 320);
  assert.equal(selected.groupCount, 40);
  for (const mod of MODS) assert.equal(selected.modityCounts[mod], 64);
  const extra = normalizeEvidenceGraph(makeGraph('sel-extra', 'cbt', 8)).entry;
  const withExtra = selectBatch(buffer.concat([extra]), undefined);
  assert.ok(withExtra);
  assert.equal(withExtra.edgeTotal, 320);
  assert.equal(withExtra.selected.length, 40);
  assert.equal(withExtra.selected.every((entry) => entry.edgeCount === 8), true);
  const missingModality = [];
  for (const mod of ['cbt', 'bt', 'het', 'pdt']) {
    for (let i = 0; i < 8; i += 1) missingModality.push(normalizeEvidenceGraph(makeGraph('miss-' + mod + '-' + i, mod, 8)).entry);
  }
  assert.equal(selectBatch(missingModality, undefined), null);
  const tooFewGroups = [];
  for (const mod of MODS) {
    for (let i = 0; i < 2; i += 1) tooFewGroups.push(normalizeEvidenceGraph(makeGraph('few-' + mod + '-' + i, mod, 32)).entry);
  }
  assert.equal(selectBatch(tooFewGroups, undefined), null);
});

test('empty or malformed graphs are not admitted', () => {
  assert.equal(normalizeEvidenceGraph(makeGraph('empty', 'cbt', 0)).accepted, false);
  const badCount = makeGraph('bad-count', 'cbt', 8);
  badCount.edgeCount = 7;
  assert.equal(normalizeEvidenceGraph(badCount).accepted, false);
  assert.equal(normalizeEvidenceGraph({ graphId: 'bad' }).accepted, false);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'psyevoOrchestration service is not registered');
  await service.waitIdle();
  const token = globalThis.crypto.randomUUID();
  const policy = service.getState().policy;
  const pairs = policy.preferencePairs;
  const mods = policy.modalities;
  const minPer = Math.ceil(pairs * policy.modalityFloor - 1e-9);
  const totalQuota = mods.length * minPer;
  assert.ok(totalQuota <= pairs, 'configured policy cannot form an admissible batch');
  const before = service.getState().activeAdapterId;
  const liveId = 'rt-live-' + token;
  assert.equal(service.beginSession(liveId).adapterId, before);
  const acceptedVersion = 'rt-version-' + token;
  let restorePorts = null;
  let runtimeCheckSeenParent = null;
  let runtimeCheckOptimize = 0;
  let runtimeCheckValidate = 0;
  try {
    const firstRegistration = service.registerBackends({
      optimize: async (input) => { runtimeCheckSeenParent = input.parentAdapterId; runtimeCheckOptimize += 1; return { checkpointId: acceptedVersion }; },
      validate: async (input) => { runtimeCheckValidate += 1; assert.equal(input.candidateCheckpointId, acceptedVersion); return { accepted: true }; }
    });
    restorePorts = firstRegistration.previous;
    for (let i = 0; i < pairs; i += 1) {
      let mod = mods[0];
      let offset = i;
      for (const modity of mods) {
        const c = modity === mods[0] ? minPer + (pairs - totalQuota) : minPer;
        if (offset < c) { mod = modity; break; }
        offset -= c;
      }
      const graph = { graphId: 'rt-g-' + token + '-' + i, clientId: 'rt-client-' + token, groupId: 'rt-group-' + token + '-' + i, modity: mod, policyVersion: before === null ? 'base' : before, edges: [{ from: 'a', to: 'b', weight: 1 }] };
      assert.equal(service.ingestGraph(graph).accepted, true, 'runtime evidence graph refused');
    }
    const threshold = policy.eligibilitySessions;
    const steps = Math.max(1, threshold - service.getState().completedSinceAttempt);
    let last = null;
    for (let i = 0; i < steps; i += 1) last = await service.completeSession('rt-end-' + token + '-' + i);
    assert.equal(last.status, 'accepted', last.reason || 'expected accepted');
    assert.equal(service.getState().activeAdapterId, acceptedVersion);
    assert.equal(runtimeCheckOptimize, 1);
    assert.equal(runtimeCheckValidate, 1);
    assert.equal(runtimeCheckSeenParent, before);
    assert.equal(service.getSessionAdapter(liveId).adapterId, before);
    const nextId = 'rt-next-' + token;
    assert.equal(service.beginSession(nextId).adapterId, acceptedVersion);
    const rejectedVersion = 'rt-rejected-' + token;
    const orders = [];
    service.registerBackends({
      optimize: async () => ({ checkpointId: rejectedVersion }),
      validate: async () => ({ accepted: false, reason: 'runtime-rejected' })
    });
    for (let i = 0; i < pairs; i += 1) {
      let mod = mods[0];
      let offset = i;
      for (const modity of mods) {
        const c = modity === mods[0] ? minPer + (pairs - totalQuota) : minPer;
        if (offset < c) { mod = modity; break; }
        offset -= c;
      }
      const graph = { graphId: 'rt-rej-' + token + '-' + i, clientId: 'rt-client-' + token, groupId: 'rt-rej-group-' + token + '-' + i, modity: mod, policyVersion: acceptedVersion, edges: [{ from: 'a', to: 'b', weight: 1 }] };
      const result = service.ingestGraph(graph);
      assert.equal(result.accepted, true, result.reason);
      orders.push(graph.graphId);
    }
    let lastRejected = null;
    for (let i = 0; i < threshold; i += 1) lastRejected = await service.completeSession('rt-rej-end-' + token + '-' + i);
    assert.equal(lastRejected.status, 'rejected', lastRejected.reason || 'expected rejected');
    assert.equal(service.getState().activeAdapterId, acceptedVersion);
    const retained = new Set(service.getState().bufferGraphIds);
    for (const graphId of orders) assert.equal(retained.has(graphId), true, 'reserved graph not retuned');
  } finally {
    if (restorePorts !== null) service.registerBackends({ optimize: restorePorts.optimize, validate: restorePorts.validate });
  }
}