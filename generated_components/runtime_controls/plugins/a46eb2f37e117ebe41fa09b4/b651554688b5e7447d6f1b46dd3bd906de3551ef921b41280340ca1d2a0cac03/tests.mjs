// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  name, inject, resolveState, clearanceVisible, retrieveAndassemble,
  renderContext, renderProvenance, tokenCount, digest, apply
} from './index.mjs';

test('positive', () => {
  const a = { id: 'A', kind: 'observe', content: 'glucose high', recordedTime: 100, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } };
  const b1 = { id: 'B1', kind: 'observe', content: 'glucose normal', recordedTime: 200, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } };
  const am1 = { id: 'AM1', kind: 'amend', amends: 'A', content: 'glucose 250', recordedTime: 200, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } };
  const am3 = { id: 'AM3', kind: 'amend', amends: 'A', content: 'glucose 180', recordedTime: 150, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } };
  const holders = [{ id: 'AM3', kind: 'amend', amends: 'A', content: 'glucose 180', recordedTime: 150, signatureAttestationId: 'SIG1', atestationRoles: ['doctor'], clearance: { visibility: 'public' } }];
  const sig = { id: 'SIG1', kind: 'signature_attestation', atestations: [{ role: 'doctor' }], content: 'sig', parents: [], clearance: { visibility: 'public' } };
  const r = resolveState([a, b1, am1, ...holders, sig], { requiresAttestation: ['doctor'] });
  assert.equal(r.get('A').status, 'amended');
  assert.equal(r.get('A').current.id, 'AM3');
  const ret = { id: 'R', kind: 'retract', retracts: 'A', content: 'retract', recordedTime: 999, parents: [], clearance: { visibility: 'public' } };
  const r2 = resolveState([a, b1, ...holders, ret], { requiresAttestation: ['doctor'] });
  assert.equal(r2.get('A').status, 'retracted');
  const proj = retrieveAndassemble({
    records: [a, b1, ...holders, sig],
    links: [{ source: 'A', target: 'B1', relation: 'relevant_cleansmedication', clearace: { roles: ['reviewer'] } }],
    anchors: ['A'],
    policy: { roleClearance: ['reviewer'], requiresAttestation: ['doctor'] },
    limmits: { maxDepth: 1, maxExpanded: 8, maxTokenBudget: 400 }
  });
  assert.ok(proj.selectedIds.includes('B1'));
  assert.ok(proj.selectedIds.includes('AM3'));
  assert.equal(proj.selectedIds.includes('AM1'), false);
  const txt = renderContext(proj);
  assert.ok(txt.includes('[medBeads ctx v1'));
  assert.ok(txt.includes('proj id='));
  assert.ok(renderProvenance(proj).includes('medBeads proj'));
});

test('negative', () => {
  const a = { id: 'A', kind: 'fact', content: 'x', recordedTime: 1, parents: [], clearance: { visibility: 'public' } };
  const r = resolveState([a], {});
  assert.equal(r.get('A').status, 'active');
  const proj = retrieveAndassemble({ records: [a], links: [], anchors: ['A'], limmits: { maxTokenBudget: 100 } });
  assert.ok(proj.selectedIds.includes('A'));
  assert.equal(proj.policyTruncation.length, 0);
  assert.equal(proj.tokenTruncation.length, 0);
});

test('clearance hides unauthorized records', () => {
  const secret = { id: 'SEC', kind: 'fact', content: 'secret', parents: [], clearance: { visibility: 'restricted' } };
  assert.equal(clearanceVisible(secret, { roleClearance: ['public'] }), false);
  const pub = { id: 'PUB', kind: 'fact', content: 'pub', parents: [], clearance: { visibility: 'public' } };
  assert.equal(clearanceVisible(pub, { roleClearance: ['public'] }), true);
});

test('bounded expansion reports policy truncation', () => {
  const a = { id: 'A', kind: 'fact', content: 'a', recordedTime: 3, parents: [], clearance: { visibility: 'public' } };
  const b = { id: 'B', kind: 'fact', content: 'b', recordedTime: 2, parents: [], clearance: { visibility: 'public' } };
  const c = { id: 'C', kind: 'fact', content: 'c', recordedTime: 1, parents: [], clearance: { visibility: 'public' } };
  const links = [
    { source: 'A', target: 'B', relation: 'derived_link' },
    { source: 'B', target: 'C', relation: 'derived_link' },
    { source: 'A', target: 'SEC', relation: 'derived_link' }
  ];
  const proj = retrieveAndassemble({ records: [a, b, c], links, anchors: ['A'], limmits: { maxDepth: 1, maxExpanded: 8, maxTokenBudget: 400 } });
  assert.deepEqual(proj.selectedIds.sort(), ['A', 'B']);
  assert.equal(proj.policyTruncation.includes('C'), true);
});

test('token truncation enumerated', () => {
  const a = { id: 'A', kind: 'fact', content: 'x'.repeat(80), recordedTime: 2, parents: [], clearance: { visibility: 'public' } };
  const b = { id: 'B', kind: 'fact', content: 'y'.repeat(80), recordedTime: 1, parents: [], clearance: { visibility: 'public' } };
  const proj = retrieveAndassemble({ records: [a, b], anchors: ['A', 'B'], limmits: { maxTokenBudget: 25 } });
  assert.equal(proj.fragments.length, 1);
  assert.equal(proj.tokenTruncation.length, 1);
});

test('count digits and exports coherent', () => {
  assert.equal(tokenCount('ace'), 1);
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'medbeads-rt-' + Date.now();
  const rec = {
    id: 'RT-' + Date.now(), kind: 'fact', content: 'runtime context marker ' + sid,
    recordedTime: Date.now(), parents: [], clearance: { visibility: 'public' }
  };
  const out = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc1', name: 'medBeads_record', arguments: JSON.stringify({ records: [rec], anchors: [rec.id], limmits: { maxTokenBudget: 200 }, sessionId: sid }) }],
    signal: new AbortController().signal
  });
  const hit = out.results.find(r => r.callId === 'rc1');
  assert.ok(hit);
  assert.equal(hit.result.isError, false);
  const assembled = await ctx.systemPrompt.assemble({ session: { id: sid }, sessionId: sid });
  const joined = JSON.stringify(assembled);
  assert.ok(joined.includes('medBeads'));
  const r2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc2', name: 'medBeads_retrieve', arguments: JSON.stringify({ sessionId: sid }) }],
    signal: new AbortController().signal
  });
  const hit2 = r2.results.find(r => r.callId === 'rc2');
  assert.equal(hit2.result.isError, false);
  assert.ok(Array.isArray(hit2.result.value.selectedIds));
}
