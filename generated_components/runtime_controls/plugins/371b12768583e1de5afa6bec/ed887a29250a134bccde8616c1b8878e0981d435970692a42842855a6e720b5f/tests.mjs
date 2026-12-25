// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert';
import {
  clampLevel,
  normalizePolicies,
  resolveRoleLevel,
  endpointAllowed,
  isObjectAccessible,
  isObjectSelected,
  filterCandidates,
  filterLinks,
  evaluateFetch,
  signPayload,
  verifyPayload,
  verifyActiveManifest,
  checkCall,
} from './index.mjs';

test('positive', () => {
  const res = evaluateFetch({
    requiredLevel: 3,
    policyVersion: 'v1',
    objects: [
      { id: 'a', minClearance: 1, statement: 'dialysis plan' },
      { id: 'b', minClearance: 3, statement: 'HIV status' },
    ],
    links: [{ sourceId: 'a', targetId: 'b', relation: 'relevant' }],
    callerLevel: 2,
    callerRole: 'clinician',
  });
  assert.deepEqual(res.output, ['a']);
  assert.deepEqual(res.links, []);
  assert.equal(res.denid, 0);
});

test('negative', () => {
  const res = evaluateFetch({
    requiredLevel: 3,
    policyVersion: 'v1',
    objects: [
      { id: 'a', minClearance: 1, statement: 'dialysis plan' },
      { id: 'b', minClearance: 3, statement: 'HIV status' },
    ],
    links: [{ sourceId: 'a', targetId: 'b', relation: 'relevant' }],
    callerLevel: 4,
    callerRole: 'physician',
  });
  assert.deepEqual(res.output, ['a', 'b']);
  assert.deepEqual(res.links, [{ sourceId: 'a', targetId: 'b', relation: 'relevant' }]);
});

test('link with restricted endpoint is removed whole', () => {
  const res = evaluateFetch({
    requiredLevel: 3,
    objects: [
      { id: 'a', minClearance: 1, statement: 'creatinine' },
      { id: 'b', minClearance: 4, statement: 'restricted' },
    ],
    links: [{ sourceId: 'a', targetId: 'b' }],
    callerLevel: 2,
  });
  assert.deepEqual(res.output, ['a']);
  assert.equal(res.links.length, 0);
});

test('restricted object is not surfaced in hidden list', () => {
  const res = evaluateFetch({
    requiredLevel: 3,
    objects: [{ id: 'x', minClearance: 4, statement: 'secret' }],
    links: [],
    callerLevel: 1,
  });
  assert.deepEqual(res.output, []);
  assert.equal(res.output.includes('x'), false);
  assert.equal(JSON.stringify(res).includes('secret'), false);
});

test('policy version mismatch denies with no object data', () => {
  const res = evaluateFetch({
    requiredLevel: 3,
    policyVersion: 'v2',
    answerPolicyVersion: 'v1',
    objects: [{ id: 'a', minClearance: 0, statement: 'x' }],
    callerLevel: 5,
  });
  assert.equal(res.deny, true);
  assert.equal(res.reason, 'policy-version-stale');
  assert.deepEqual(res.output, []);
});

test('maxLines limit is reported as policy truncation', () => {
  const res = evaluateFetch({
    requiredLevel: 0,
    objects: [
      { id: 'a', minClearance: 0, statement: 'a' },
      { id: 'b', minClearance: 0, statement: 'b' },
    ],
    links: [{ sourceId: 'a', targetId: 'b' }],
    callerLevel: 0,
    maxLinks: 0,
  });
  assert.deepEqual(res.output, ['a', 'b']);
  assert.equal(res.links.length, 0);
});

test('role level resolution with default', () => {
  const p = normalizePolicies({ orgA: { default: 1, clinician: 3 } });
  assert.equal(resolveRoleLevel(p.orgA, 'clinician'), 3);
  assert.equal(resolveRoleLevel(p.orgA, 'patient'), 1);
  assert.equal(resolveRoleLevel(p.orgA, 'unknown'), 1);
  assert.equal(resolveRoleLevel({}, 'clinician'), 0);
});

test('deprecated aliases keep semantics', () => {
  const obj = { id: 'a', minClearance: 2 };
  assert.equal(endpointAllowed(obj, 2), true);
  assert.equal(endpointAllowed(obj, 1), false);
  assert.equal(isObjectAccessible(obj, 2), true);
  assert.equal(isObjectSelected(obj, 1), false);
});

test('denid candidates filter by clearance', () => {
  const candidates = [[ { minClearance: 0 } ], [ { minClearance: 5 } ]];
  assert.equal(filterCandidates(candidates, 1).length, 1);
  assert.equal(filterCandidates(candidates, 5).length, 2);
  assert.equal(filterCandidates(candidates, 0).length, 1);
});

test('manifest signing round trip and failure closed', () => {
  const secret = 'local-test-secret';
  const payload = 'v1|active';
  const sig = signPayload(secret, payload);
  assert.equal(verifyPayload(secret, payload, sig), true);
  assert.equal(verifyPayload('other', payload, sig), false);
  assert.equal(verifyActiveManifest({ payload, signature: sig }, secret).ok, true);
  assert.equal(verifyActiveManifest({ payload, signature: 'bad' }, secret).ok, false);
  assert.equal(verifyActiveManifest(null, secret).ok, false);
});

test('checkCall rejects revoked and unclearance', () => {
  const policy = { clinician: 2 };
  const ok = checkCall({ minClearance: 1, revoked: false }, 'clinician', policy);
  assert.equal(ok.allowed, true);
  const rev = checkCall({ minClearance: 1, revoked: true }, 'clinician', policy);
  assert.equal(rev.allowed, false);
  const low = checkCall({ minClearance: 4, revoked: false }, 'clinician', policy);
  assert.equal(low.allowed, false);
});

export async function runtimeCheck(ctx, assert) {    const uniqId = 'medgate-' + Date.now();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-cal',
        id: uniqId,
        name: 'medGate.fetchContext',
        arguments: JSON.stringify({
          role: 'clinician',
          tenant: 'hospitala',
          requiredLevel: 3,
          policyVersion: 'v1',
          objects: [
            { id: 'a', minClearance: 0, statement: 'dialysis plan for patient' },
            { id: 'b', minClearance: 4, statement: 'restricted note' },
          ],
          links: [{ sourceId: 'a', targetId: 'b', relation: 'relevant' }],
        }),
      }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find(r => r.callId === uniqId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.deny, undefined);
    assert.deepEqual(item.value.output, ['a']);
    assert.deepEqual(item.value.links, []);
  }
