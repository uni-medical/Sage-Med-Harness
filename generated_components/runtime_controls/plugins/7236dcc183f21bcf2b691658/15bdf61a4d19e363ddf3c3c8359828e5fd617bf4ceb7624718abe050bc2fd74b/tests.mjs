// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  toolName,
  normalizeCandidate,
  normalizeUtility,
  resolvePolicy,
  retainIncumbent,
  applySubmission,
  renderIncumbentState,
  sessionStateKey
} from './index.mjs';

function latestProposal(records) {
  return records.length === 0 ? null : records[records.length - 1];
}

function collectText(value, seen) {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return '';
  const visited = seen ?? new Set();
  if (visited.has(value)) return '';
  visited.add(value);
  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) out += collectText(item, visited) + String.fromCharCode(10);
    return out;
  }
  if (value instanceof Map) {
    let out = '';
    for (const entry of value.values()) out += collectText(entry, visited) + String.fromCharCode(10);
    return out;
  }
  let out = '';
  for (const key of Object.keys(value)) {
    out += collectText(value[key], visited) + String.fromCharCode(10);
  }
  return out;
}

test('plugin-contract-and-session-keys', () => {
  assert.equal(name, 'best-validation-incumbent');
  assert.equal(toolName, 'bestValidationIncumbent_submit');
  assert.equal(inject.includes('systemPrompt'), true);
  assert.equal(inject.includes('tools'), true);
  assert.equal(sessionStateKey({ agent: { session: { id: 's-one' } } }), 'session:s-one');
  assert.equal(sessionStateKey({ agent: { session: { id: 's-two' } } }), 'session:s-two');
  assert.equal(sessionStateKey({ session: 's-three' }), 'session:s-three');
  assert.ok(sessionStateKey({}) !== sessionStateKey({ agent: { session: { id: 's-one' } } }));
});

test('positive', () => {
  const policy = { validationSet: 'val-positive', targetFunction: 'U-positive' };
  const first = applySubmission({}, {
    ...policy,
    candidate: { id: 'pos-1', rules: ['synthetic-resp'] },
    utility: 0.4
  });
  assert.equal(first.accepted, true);
  assert.equal(first.replaced, true);
  assert.equal(first.incumbent.candidate.id, 'pos-1');
  assert.equal(first.incumbent.utility, 0.4);
  const second = applySubmission(first.state, {
    ...policy,
    candidate: { id: 'pos-2', rules: ['synthetic-cardio'], semanticPreference: 0.2 },
    utility: 0.75
  });
  assert.equal(second.accepted, true);
  assert.equal(second.replaced, true);
  assert.equal(second.incumbent.candidate.id, 'pos-2');
  assert.equal(second.incumbent.utility, 0.75);
  const semanticLatest = applySubmission(second.state, {
    ...policy,
    candidate: { id: 'pos-3', rules: ['synthetic-renal'], semanticPreference: 99 },
    utility: 0.6
  });
  assert.equal(semanticLatest.replaced, false);
  assert.equal(semanticLatest.incumbent.candidate.id, 'pos-2');
  const text = renderIncumbentState(semanticLatest.state);
  assert.equal(text.includes('pos-2'), true);
  assert.equal(text.includes('pos-3'), false);
});

test('negative', () => {
  const policy = { validationSet: 'val-negative', targetFunction: 'U-negative' };
  const initial = applySubmission({}, {
    ...policy,
    candidate: { id: 'neg-1', rules: ['synthetic-a'] },
    utility: 0.86
  });
  assert.equal(initial.replaced, true);
  const latestCandidate = { id: 'neg-2', rules: ['synthetic-b'], semanticPreference: 100 };
  const after = applySubmission(initial.state, {
    ...policy,
    candidate: latestCandidate,
    utility: 0.42
  });
  assert.equal(after.replaced, false);
  assert.equal(after.incumbent.candidate.id, 'neg-1');
  const withoutControl = latestProposal([{ id: 'neg-1' }, latestCandidate]);
  assert.equal(withoutControl.id, 'neg-2');
  assert.ok(after.incumbent.candidate.id !== withoutControl.id, 'without the strict validation-best guard, latest/semantic retention gives a different result');
});

test('strict-boundaries-and-tie', () => {
  const policy = { validationSet: 'val-boundary', targetFunction: 'U-boundary' };
  const initial = applySubmission({}, { ...policy, candidate: { id: 'b-1' }, utility: 0.7 });
  assert.equal(initial.replaced, true);
  const tie = applySubmission(initial.state, { ...policy, candidate: { id: 'b-tie' }, utility: 0.7 });
  assert.equal(tie.replaced, false);
  assert.equal(tie.reason, 'tie_kept_incumbent');
  assert.equal(tie.incumbent.candidate.id, 'b-1');
  const lower = applySubmission(tie.state, { ...policy, candidate: { id: 'b-low' }, utility: 0.699999 });
  assert.equal(lower.replaced, false);
  assert.equal(lower.incumbent.candidate.id, 'b-1');
  const higherResult = applySubmission(lower.state, { ...policy, candidate: { id: 'b-high' }, utility: 0.700001 });
  const higher = higherResult;
  assert.equal(higher.replaced, true);
  assert.equal(higher.incumbent.candidate.id, 'b-high');
});

test('policy-buckets-are-isolated', () => {
  const a1 = applySubmission({}, { validationSet: 'val-A', targetFunction: 'U-A', candidate: { id: 'A-1' }, utility: 0.9 });
  const b1 = applySubmission(a1.state, { validationSet: 'val-B', targetFunction: 'U-A', candidate: { id: 'B-1' }, utility: 0.4 });
  assert.equal(b1.replaced, true);
  assert.equal(b1.incumbent.candidate.id, 'B-1');
  const a2 = applySubmission(b1.state, { validationSet: 'val-A', targetFunction: 'U-A', candidate: { id: 'A-2' }, utility: 0.5 });
  assert.equal(a2.replaced, false);
  assert.equal(a2.incumbent.candidate.id, 'A-1');
  const uOther = applySubmission(a2.state, { validationSet: 'val-A', targetFunction: 'U-B', candidate: { id: 'A-U2' }, utility: 0.1 });
  assert.equal(uOther.replaced, true);
  const text = renderIncumbentState(uOther.state);
  assert.equal(text.includes('validationSet=val-A; targetFunction=U-A; utility=0.9'), true);
  assert.equal(text.includes('validationSet=val-B; targetFunction=U-A; utility=0.4'), true);
  assert.equal(text.includes('validationSet=val-A; targetFunction=U-B; utility=0.1'), true);
});

test('resolve-policy', () => {
  const fromArgs = resolvePolicy({}, { validationSet: 'v1', targetFunction: 'u1' });
  assert.equal(fromArgs.policy.validationSet, 'v1');
  assert.equal(fromArgs.policy.targetFunction, 'u1');
  const pinned = resolvePolicy({ validationSet: 'v1' }, { targetFunction: 'u1' });
  assert.equal(pinned.policy.validationSet, 'v1');
  assert.equal(pinned.policy.targetFunction, 'u1');
  const wrongTarget = resolvePolicy({ targetFunction: 'fixed' }, { validationSet: 'v1', targetFunction: 'other' });
  assert.equal(wrongTarget.policy, null);
  assert.equal(wrongTarget.reason, 'policy_mismatch:targetFunction');
  const missingOne = resolvePolicy({}, { validationSet: 'v1' });
  assert.equal(missingOne.policy, null);
  assert.equal(missingOne.reason, 'missing_config:targetFunction');
  const missingBoth = resolvePolicy({}, {});
  assert.equal(missingBoth.policy, null);
  assert.equal(missingBoth.reason, 'missing_config:validationSet,targetFunction');
  const invalidConfig = resolvePolicy({ validationSet: '   ' }, { targetFunction: 'u1' });
  assert.equal(invalidConfig.policy, null);
  assert.equal(invalidConfig.reason, 'invalid_config:validationSet');
  const invalidArg = resolvePolicy({}, { validationSet: 'v1', targetFunction: 7 });
  assert.equal(invalidArg.policy, null);
  assert.equal(invalidArg.reason, 'invalid_argument:targetFunction');
});

test('normalization-and-invalid-inputs', () => {
  const parsed = normalizeCandidate('[1,2]');
  assert.equal(Array.isArray(parsed), true);
  assert.equal(parsed.length, 2);
  assert.equal(normalizeCandidate('{broken'), null);
  assert.equal(normalizeCandidate(null), null);
  assert.equal(normalizeCandidate(42), null);
  assert.equal(normalizeUtility(0), 0);
  assert.equal(normalizeUtility(-2.5), -2.5);
  assert.equal(normalizeUtility(NaN), null);
  assert.equal(normalizeUtility(Infinity), null);
  assert.equal(normalizeUtility('0.5'), null);
  const bad = applySubmission({}, { validationSet: 'v', targetFunction: 'u', candidate: { id: 'x' }, utility: NaN });
  assert.equal(bad.accepted, false);
  assert.equal(bad.replaced, false);
  assert.equal(Object.keys(bad.state).length, 0);
  const wrongPolicy = applySubmission({}, { validationSet: '', targetFunction: 'u', candidate: { id: 'x' }, utility: 0.5 });
  assert.equal(wrongPolicy.accepted, false);
  assert.equal(wrongPolicy.reason, 'invalid_submission');
  const ret = retainIncumbent(null, null, 0.5);
  assert.equal(ret.replaced, false);
  const retnan = retainIncumbent(null, { id: 'x' }, NaN);
  assert.equal(retnan.replaced, false);
});

test('render-updates-with-incumbent', () => {
  assert.equal(renderIncumbentState({}), '');
  const policy = { validationSet: 'val-render', targetFunction: 'U-render' };
  const first = applySubmission({}, { ...policy, candidate: { id: 'r-1', rules: ['a'] }, utility: 0.31 });
  const text1 = renderIncumbentState(first.state);
  assert.equal(text1.includes('validationSet=val-render'), true);
  assert.equal(text1.includes('utility=0.31'), true);
  assert.equal(text1.includes('r-1'), true);
  const second = applySubmission(first.state, { ...policy, candidate: { id: 'r-2', rules: ['b'] }, utility: 0.82 });
  const text2 = renderIncumbentState(second.state);
  assert.equal(text2.includes('utility=0.82'), true);
  assert.equal(text2.includes('r-2'), true);
  assert.equal(text2.includes('r-1'), false);
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const validationSet = 'synthetic-val-' + runId;
  const targetFunction = 'synthetic-U-' + runId;
  const invoke = async (args) => {
    const callId = 'call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result missing for call ' + callId);
    return hit.result;
  };
  const c1 = { id: 'cand-1-' + runId, rules: ['synthetic-resp-a'], semanticPreference: 0.1 };
  const c2 = { id: 'cand-2-' + runId, rules: ['synthetic-cardio-b'], semanticPreference: 0.2 };
  const c3 = { id: 'cand-3-' + runId, rules: ['synthetic-renal-c'], semanticPreference: 99 };
  const c4 = { id: 'cand-4-' + runId, rules: ['synthetic-tie-d'], semanticPreference: 100 };
  const first = await invoke({ candidate: c1, utility: 0.4, validationSet, targetFunction });
  assert.equal(first.isError, false, first.error?.message);
  assert.equal(first.value.accepted, true);
  assert.equal(first.value.replaced, true);
  assert.equal(first.value.incumbent.candidate.id, c1.id);
  const second = await invoke({ candidate: c2, utility: 0.72, validationSet, targetFunction });
  assert.equal(second.isError, false, second.error?.message);
  assert.equal(second.value.replaced, true);
  assert.equal(second.value.incumbent.candidate.id, c2.id);
  assert.equal(second.value.incumbent.utility, 0.72);
  const notBetter = await invoke({ candidate: c3, utility: 0.5, validationSet, targetFunction });
  assert.equal(notBetter.isError, false, notBetter.error?.message);
  assert.equal(notBetter.value.accepted, true);
  assert.equal(notBetter.value.replaced, false);
  assert.equal(notBetter.value.incumbent.candidate.id, c2.id);
  const tie = await invoke({ candidate: c4, utility: 0.72, validationSet, targetFunction });
  assert.equal(tie.isError, false, tie.error?.message);
  assert.equal(tie.value.replaced, false);
  assert.equal(tie.value.incumbent.candidate.id, c2.id);
  const assembled = await ctx.systemPrompt.assemble({});
  const text = collectText(assembled);
  assert.ok(text.includes('validationSet=' + validationSet), 'assembled prompt must include the updated incumbent section');
  assert.ok(text.includes(c2.id), 'assembled prompt must contain the validation-best candidate');
  assert.ok(text.includes('utility=0.72'), 'assembled prompt must contain the incumbent utility');
  assert.ok(!text.includes(c1.id), 'replaced candidate must not remain the incumbent');
  assert.ok(!text.includes(c3.id), 'lower-utility candidate must not appear as incumbent');
  assert.ok(!text.includes(c4.id), 'tied candidate must not replace the incumbent');
}