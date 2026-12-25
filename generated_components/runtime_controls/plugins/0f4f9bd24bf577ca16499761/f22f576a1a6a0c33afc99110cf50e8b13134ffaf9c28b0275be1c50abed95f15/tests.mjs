// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, routeLocationCandidates } from './index.mjs';

const baseState = {
  x: 'alpha beta gamma',
  s1: 'alpha',
  s2: 'beta',
  r1: 'trace one',
  r2: 'trace two',
  c1: 0.4,
  c2: 0.6
};

test('positive', async () => {
  const payloads = [];
  const outcome = await routeLocationCandidates(baseState, { routingEnabled: true }, async (payload) => {
    payloads.push(payload);
    return 'gamma';
  });
  assert.equal(payloads.length, 1, '定位仲裁必须仅调用一次');
  assert.deepEqual(payloads[0], {
    input: 'alpha beta gamma',
    candidateSets: { s1: 'alpha', s2: 'beta' },
    traces: { r1: 'trace one', r2: 'trace two' },
    confidenceScores: { c1: 0.4, c2: 0.6 }
  });
  assert.equal(outcome.status, 'arbitrated');
  assert.equal(outcome.arbitrationCalled, true);
  assert.equal(outcome.result, 'gamma');
});

test('negative', async () => {
  let calls = 0;
  const outcome = await routeLocationCandidates(baseState, { routingEnabled: false }, async () => {
    calls += 1;
    return 'gamma';
  });
  assert.equal(calls, 0, '门控停用时不得调用定位仲裁');
  assert.equal(outcome.status, 'disabled');
  assert.equal(outcome.arbitrationCalled, false);
  assert.equal(outcome.result, null);
});

test('exports-contract', () => {
  assert.equal(name, 'loc-conflict-route');
  assert.deepEqual(inject, ['tools']);
});

test('consensus-without-arbitration', async () => {
  let calls = 0;
  const outcome = await routeLocationCandidates({ ...baseState, s2: 'alpha' }, { routingEnabled: true }, async () => {
    calls += 1;
    return 'gamma';
  });
  assert.equal(calls, 0);
  assert.equal(outcome.status, 'consensus');
  assert.equal(outcome.result, 'alpha');
  assert.equal(outcome.arbitrationCalled, false);
});

test('consensus-candidate-sets-ignore-order', async () => {
  let calls = 0;
  const outcome = await routeLocationCandidates(
    { ...baseState, s1: ['alpha', 'gamma'], s2: ['gamma', 'alpha'] },
    {},
    async () => {
      calls += 1;
      return 'gamma';
    }
  );
  assert.equal(calls, 0);
  assert.equal(outcome.status, 'consensus');
  assert.deepEqual(outcome.result, ['alpha', 'gamma']);
});

test('gate-disabled-keeps-consensus', async () => {
  let calls = 0;
  const outcome = await routeLocationCandidates({ ...baseState, s2: 'alpha' }, { routingEnabled: false }, async () => {
    calls += 1;
    return 'gamma';
  });
  assert.equal(calls, 0);
  assert.equal(outcome.status, 'consensus');
  assert.equal(outcome.result, 'alpha');
});

test('missing-arbitrate-blocks-conflict', async () => {
  const outcome = await routeLocationCandidates(baseState, {}, null);
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'missing-arbitrate');
  assert.equal(outcome.result, null);
  assert.equal(outcome.arbitrationCalled, false);
});

test('invalid-arbitration-candidate-blocks', async () => {
  let calls = 0;
  const outcome = await routeLocationCandidates(baseState, {}, async () => {
    calls += 1;
    return '';
  });
  assert.equal(calls, 1);
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'arbitration-invalid-candidate');
  assert.equal(outcome.result, null);
  assert.equal(outcome.arbitrationCalled, true);
});

test('arbitration-failure-blocks', async () => {
  let calls = 0;
  const outcome = await routeLocationCandidates(baseState, {}, async () => {
    calls += 1;
    throw new Error('arbitration-x');
  });
  assert.equal(calls, 1);
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'arbitration-failed');
  assert.equal(outcome.detail, 'arbitration-x');
  assert.equal(outcome.result, null);
  assert.equal(outcome.arbitrationCalled, true);
});

test('invalid-confidence-rejects', async () => {
  let threw = false;
  try {
    await routeLocationCandidates({ ...baseState, c1: 1.01 }, {}, async () => 'gamma');
  } catch (error) {
    threw = error instanceof Error;
  }
  assert.equal(threw, true);
});

test('empty-candidate-rejects', async () => {
  let threw = false;
  try {
    await routeLocationCandidates({ ...baseState, s1: '' }, {}, async () => 'gamma');
  } catch (error) {
    threw = error instanceof Error;
  }
  assert.equal(threw, true);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('locConflictRoute');
  assert.ok(service && typeof service.stage === 'function' && typeof service.resolve === 'function', 'locConflictRoute 服务未注册');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() 应返回数组');
  assert.ok(definitions.some((definition) => definition?.name === 'locConflictRoute'), 'locConflictRoute 工具未注册');
  assert.ok(definitions.some((definition) => definition?.name === 'locConflictRouteOutcome'), 'locConflictRouteOutcome 工具未注册');

  const unique = globalThis.crypto.randomUUID();
  const conflictSession = `loc-conflict-route-runtime-conflict-${unique}`;
  const consensusSession = `loc-conflict-route-runtime-consensus-${unique}`;
  const calls = [];
  const normal = {
    x: 'alpha beta gamma',
    s1: 'alpha',
    s2: 'alpha',
    r1: 'trace one',
    r2: 'trace two',
    c1: 0.4,
    c2: 0.6
  };
  const conflict = { ...normal, s2: 'beta' };
  const previous = service.setArbiter(async (payload) => {
    calls.push(payload);
    return 'gamma';
  });
  try {
    const accepted = service.stage(conflictSession, conflict);
    assert.equal(accepted.accepted, true);
    const outcom = await service.resolve(conflictSession);
    assert.equal(calls.length, 1, '冲突路径应仅调用一次定位仲裁');
    assert.deepEqual(calls[0], {
      input: 'alpha beta gamma',
      candidateSets: { s1: 'alpha', s2: 'beta' },
      traces: { r1: 'trace one', r2: 'trace two' },
      confidenceScores: { c1: 0.4, c2: 0.6 }
    });
    assert.equal(outcom.status, 'arbitrated');
    assert.equal(outcom.arbitrationCalled, true);
    assert.equal(outcom.result, 'gamma');
    assert.equal(service.getOutcome(conflictSession).result, 'gamma');

    const repeated = await service.resolve(conflictSession);
    assert.equal(calls.length, 1, '重复触发不得再次发起定位仲裁');
    assert.equal(repeated.result, 'gamma');

    const acceptedConsensus = service.stage(consensusSession, normal);
    assert.equal(acceptedConsensus.accepted, true);
    const consensus = await service.resolve(consensusSession);
    assert.equal(consensus.status, 'consensus');
    assert.equal(consensus.result, 'alpha');
    assert.equal(consensus.arbitrationCalled, false);
    assert.equal(calls.length, 1);
  } finally {
    service.setArbiter(previous);
    service.clear(conflictSession);
    service.clear(consensusSession);
  }
}