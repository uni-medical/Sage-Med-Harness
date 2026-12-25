// LOCKED: false
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { apply, name, inject, appendTrace, mergeFacts, satF, deficiency, gapAnalysis, weakessSet, citeAnchor, loopDecision, openObligations, roundStep, parsePromptMarker, buildPromptContent, applyTurnEnd, dossierOf, resetForTest, isManaged, markManaged } from './index.mjs';

function g3() {
  return {
    root: 'r',
    nodes: [
      { id: 'r', type: 'and', op: 'and', children: ['a', 'b'] },
      { id: 'a', type: 'leaf', weight: 1 },
      { id: 'b', type: 'leaf', weight: 2 },
    ],
  };
}

test('positive-triggers', () => {
  const g = g3();
  const d0 = deficiency(g, []);
  assert.equal(d0, 3);
  const s1 = roundStep({ t: 0, budget: 3, facts: [], weaknesses: ['a', 'b'], trace: [] }, {
    facts: [{ id: 'f1', pred: 'a', source: 'doc-1' }],
    weaknesses: ['a', 'b'],
  });
  assert.equal(s1.facts.length, 1);
  assert.equal(s1.advanced, true);
  assert.equal(s1.t, 1);
  assert.equal(satF(g, s1.facts, 'a'), true);
  assert.equal(satF(g, s1.facts, 'b'), false);
  const d1 = deficiency(g, s1.facts);
  assert.ok(d1 <= d0);
  assert.equal(d1, 2);
});

test('negative-budget', () => {
  const g = g3();
  const s = roundStep({ t: 3, budget: 3, facts: [], weaknesses: ['a', 'b'], trace: [] }, {
    facts: [{ id: 'f1', pred: 'a', source: 'doc-1' }],
    weaknesses: ['a', 'b'],
  });
  assert.equal(s.advanced, false);
  assert.equal(s.fixedPoint, false);
  assert.equal(s.reason, 'budget-exhausted');
  assert.ok(openObligations(g, s.facts).length > 0);
  const n = loopDecision({ t: 0, budget: 6, weaknesses: ['a'], added: [] });
  assert.equal(n.advanced, false);
  assert.equal(n.fixedPoint, true);
});

test('append-only-merge', () => {
  const m = mergeFacts([{ id: 'f1', pred: 'a', source: 'd1' }], [
    { id: 'f1', pred: 'a' },
    { id: 'f2', pred: 'b', source: 'd2' },
    { id: 'f3', pred: 'c' },
  ]);
  assert.equal(m.length, 2);
  assert.equal(m[0].id, 'f1');
  assert.equal(m[1].id, 'f2');
});

test('gap-and-weakness', () => {
  const g = g3();
  const open = gapAnalysis(g, [{ id: 'f1', pred: 'a', source: 'd1' }]);
  assert.deepEqual(open, ['b']);
  const w = weakessSet(g, [{ id: 'f1', pred: 'a', source: 'd1' }], ['a', 'b']);
  assert.deepEqual(w, ['b']);
});

test('citation-anchoring', () => {
  const facts = [{ id: 'f1', pred: 'a', source: 'd1' }];
  const ok = citeAnchor(facts, [{ text: 'x', ctes: ['f1'] }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.vCite, 0);
  const bad = citeAnchor(facts, [{ text: 'x', ctes: [] }, { text: 'y', ctes: ['nope'] }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.vCite, 2);
  assert.deepEqual(bad.dropped, [0, 1]);
});

test('trace-append', () => {
  const t0 = appendTrace([], { type: 'round' });
  assert.equal(t0.length, 1);
  assert.equal(t0[0].at, 0);
  const t1 = appendTrace(t0, { type: 'terminate' });
  assert.equal(t0.length, 1);
  assert.equal(t1.length, 2);
  assert.equal(t1[1].type, 'terminate');
});

test('marker-and-prompt', () => {
  const c = buildPromptContent({ t: 1, budget: 3, weaknesses: ['a'] });
  const p = parsePromptMarker(c);
  assert.ok(p);
  assert.equal(p.t, 1);
  assert.equal(p.budget, 3);
  assert.deepEqual(p.weaknesses, ['a']);
  assert.equal(parsePromptMarker([{ type: 'text', text: 'plain' }]), null);
});

test('turn-end-no-trigger', () => {
  resetForTest();
  const r = applyTurnEnd({ id: 'unknown' }, { type: 'turn/end' });
  assert.equal(r, null);
  const r2 = applyTurnEnd({ id: 'unknown-2' }, { type: 'turn/start' });
  assert.equal(r2, null);
  assert.equal(dossierOf('unknown'), null);
});

test('turn-end-managed', () => {
  resetForTest();
  markManaged('sess-1');
  const r = applyTurnEnd({ id: 'sess-1' }, { type: 'turn/end', artifact: {
    facts: [{ id: 'f1', pred: 'a', source: 'doc-1' }],
    weaknesses: ['b'],
    graph: g3(),
  } });
  assert.ok(r);
  assert.equal(r.continue, true);
  const d = dossierOf('sess-1');
  assert.equal(d.t, 1);
  assert.equal(d.trace.length, 1);
  assert.equal(d.facts.length, 1);
});

test('terminate-exposes-open', () => {
  resetForTest();
  markManaged('sess-2');
  const r = applyTurnEnd({ id: 'sess-2' }, { type: 'turn/end', artifact: {
    facts: [{ id: 'f1', pred: 'a', source: 'doc-1' }],
    weaknesses: [],
    graph: g3(),
  } });
  assert.ok(r);
  assert.equal(r.terminated, true);
  assert.deepEqual(r.openObligations, ['b']);
  const d = dossierOf('sess-2');
  assert.equal(d.terminated, true);
  assert.deepEqual(d.openObligations, ['b']);
});

test('positive', () => {
  resetForTest();
  markManaged('pos-1');
  const r = applyTurnEnd({ id: 'pos-1' }, { type: 'turn/end', artifact: {
    facts: [{ id: 'f1', pred: 'a', source: 'doc-1' }],
    weaknesses: ['b'],
  } });
  assert.ok(r);
  assert.equal(r.continue, true);
  assert.equal(dossierOf('pos-1').t, 1);
});

test('negative', () => {
  resetForTest();
  const r = applyTurnEnd({ id: 'neg-unmanaged' }, { type: 'turn/end', artifact: {
    facts: [{ id: 'f1', pred: 'a', source: 'doc-1' }],
    weaknesses: ['b'],
  } });
  assert.equal(r, null);
  assert.equal(dossierOf('neg-unmanaged'), null);
});

test('contract-exports', () => {
  assert.equal(name, 'agvf-loop-orchestration');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
  assert.equal(isManaged('no-such'), false);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx.tools, 'tools service present');
  assert.ok(ctx.agents, 'agents service present');
  const tool = 'agvfLoop_dossier';
  const uuid = globalThis.crypto.randomUUID();
  const callId = `${uuid}-dossier`;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: tool, arguments: JSON.stringify({ sessionId: `probe-${uuid}` }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'dossier tool result present');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.found, false);
  const agR = await ctx.agents.create({ sessionId: `probe-${uuid}-agent`, meta: { kind: 'agvf' } });
  try {
    assert.ok(agR?.agent?.id, 'agent created');
    const callId2 = `${uuid}-dossier-agent`;
    const batch2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId2, name: tool, arguments: JSON.stringify({ sessionId: agR.agent.id }) }],
      signal: new AbortController().signal,
    });
    const hit2 = batch2.results.find(r => r.callId === callId2);
    assert.ok(hit2, 'dossier tool result for agent present');
    const item2 = hit2.result;
    assert.equal(item2.isError, false, item2.error?.message);
    assert.ok(item2.value, 'dossier payload present');
  } finally {
    try { await agR.dispose(); } catch {}
  }
}
