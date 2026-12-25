// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideGate, applyApproval } from './index.mjs';

export async function runtimeCheck(ctx, assert) {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const threshold = 0.25;
  const lowScore = 0.1;
  const highScore = 0.9;
  const agent = { session: { id: `medgate-probe-${unique}` } };
  const defs = ctx.tools.definitions(agent);
  assert.ok(Array.isArray(defs) && defs.some(d => d.name === 'medGate_taskDecision'), 'tool not registered');
  const run = async (name, input, id) => {
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(input) }], signal: new AbortController().signal });
    const hit = batch.results.find(r => r.callId === id);
    assert.ok(hit, 'call result missing');
    return hit.result;
  };
  const id1 = `set-${unique}`;
  const setRes = await run('medGate_setThreshold', { threshold }, id1);
  assert.equal(setRes.isError, false, setRes.error?.message);
  assert.equal(setRes.value.updated, true, 'threshold update failed');

  const id2 = `pass-${unique}`;
  const passRes = await run('medGate_taskDecision', { prelim: 'prescribe-aspirin', chain: ['no-contraindication'], uncertainty: lowScore }, id2);
  assert.equal(passRes.isError, false, passRes.error?.message);
  assert.equal(passRes.value.status, 'pass', `expected pass for low uncertainty, got ${JSON.stringify(passRes.value)}`);
  assert.equal(passRes.value.fromApproval, false, 'unexpected approval for low uncertainty');

  const id3 = `high-${unique}`;
  const highRes = await run('medGate_taskDecision', { prelim: 'prescribe-warfarin', chain: ['bleeding-risk-unclear'], uncertainty: highScore }, id3);
  assert.equal(highRes.isError, false, highRes.error?.message);
  assert.ok(highRes.value.status === 'pending-approval' || highRes.value.status === 'rejected', `unexpected high-uncertainty status ${highRes.value.status}`);
  if (highRes.value.status === 'pending-approval') {
    assert.equal(highRes.value.prelim, 'prescribe-warfarin');
    assert.deepEqual(highRes.value.chain, ['bleeding-risk-unclear']);
  }
}

test('positive', () => {
  const low = decideGate({ prelim: 'D', chain: ['R'], uncertainty: 0.1, threshold: 0.5 });
  assert.equal(low.status, 'pass');
  assert.equal(low.final, 'D');
  const high = decideGate({ prelim: 'D2', chain: ['R2'], uncertainty: 0.9, threshold: 0.5 });
  assert.equal(high.status, 'pending-approval');
  assert.deepEqual(high.chain, ['R2']);
  assert.equal(high.prelim, 'D2');
});

test('negative', () => {
  const gate = decideGate({ prelim: 'D', chain: [], uncertainty: 0.1, threshold: 0.5 });
  assert.equal(gate.status, 'pass');
  assert.equal(gate.final, 'D');
});

test('boundary-equal', () => {
  const gate = decideGate({ prelim: 'D', chain: [], uncertainty: 0.5, threshold: 0.5 });
  assert.equal(gate.status, 'pass');
  const gate2 = decideGate({ prelim: 'D', chain: [], uncertainty: 0.500001, threshold: 0.5 });
  assert.equal(gate2.status, 'pending-approval');
});

test('approval-override', () => {
  const gate = decideGate({ prelim: 'A', chain: ['R'], uncertainty: 0.8, threshold: 0.5 });
  const out = applyApproval(gate, { approved: true, override: true, doctorDecision: 'B' });
  assert.equal(out.status, 'pass');
  assert.equal(out.final, 'B');
  assert.equal(out.fromApproval, true);
  const denied = applyApproval(gate, { approved: false, override: false });
  assert.equal(denied.status, 'rejected');
});

test('invalid-input', () => {
  const gate = decideGate({ prelim: 'D', chain: [], uncertainty: 'nan', threshold: 0.5 });
  assert.equal(gate.status, 'rejected');
  assert.equal(gate.reason, 'missing-uncertainty');
});

test('exports-check', () => {
  assert.equal(typeof decideGate, 'function');
});
