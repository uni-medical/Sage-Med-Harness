// LOCKED: false
import { test } from 'node:test';
import {
  normalizeKey, nextSequenceId, parseJsonishArg, createEmptyStore,
  recordView, recordMeasurement, recordNote, recordFinding, recordAnswer,
  findRecord, buildSummaryText, clampRecent, ensureStore
} from './index.mjs';

const fresh = () => { const s = createEmptyStore(); s.sessionId = 's1'; return s; };

test('positive', () => {
  const s = fresh();
  const v = recordView(s, { location: 'axial 270', viewingParameters: { zoom: 2 } });
  const m = recordMeasurement(s, { toolName: 'read_hu', toolArgs: '{"roi":1}', result: { mean: 312 } });
  recordNote(s, { text: 'suspicious nodule near pleura', evidenceRefs: [v.id, m.id] });
  const f = recordFinding(s, { description: 'pulmonary nodule', location: 'axial 270', measurementRefs: [m.id], confidence: 0.7 });
  recordAnswer(s, { text: 'nodule present', evidenceRefs: [m.id] });
  s.handoffs.push({ id: 'handoff-1', kind: 'handoff', text: 'Segurd progres.', createdAt: 1 });
  assertEq(v.id, 'view-1');
  assertEq(findRecord(s, v.id).location, 'axial 270');
  assertEq(findRecord(s, m.id).result.mean, 312);
  assertEq(findRecord(s, f.id).description, 'pulmonary nodule');
  const txt = buildSummaryText(s, 10000);
  assertTrue(txt.includes('Handoff'), 'summary includes handoff');
  assertTrue(txt.includes('suspicious nodule'), 'notes injected');
  assertTrue(txt.includes('pulmonary nodule'), 'findings injected');
  assertTrue(txt.includes('nodule present'), 'answer injected');
  assertTrue(txt.includes('axial 270'), 'recent image injected');
});

test('negative', () => {
  const s = fresh();
  const empty = buildSummaryText(s, 10000);
  assertEq(empty, '');
  const res = findRecord(s, 'view-1');
  assertEq(res, null);
  assertEq(clampRecent(-2), 0);
  assertEq(clampRecent(999), 50);
  assertEq(clampRecent('x'), 0);
});

test('identifier_sequence_and_recall', () => {
  const s = fresh();
  const v1 = recordView(s, { location: 'a' });
  const v2 = recordView(s, { location: 'b' });
  assertEq(v1.id, 'view-1');
  assertEq(v2.id, 'view-2');
  assertEq(findRecord(s, 'view-2').location, 'b');
  assertEq(findRecord(s, 'view-9'), null);
});

test('recent_views_are_trimmed_but_retrievable', () => {
  const s = fresh();
  for (let i = 1; i <= 6; i++) recordView(s, { location: `slice ${i}` });
  const txt = buildSummaryText(s, 100000);
  assertTrue(txt.includes('slice 6'), 'recent image present');
  assertTrue(txt.includes('slice 4'), 'third recent image present');
  assertTrue(txt.includes('earlier view'), 'omitted older view counted');
  assertEq(findRecord(s, 'view-1').location, 'slice 1');
});

test('sumary_truncation_is_marked', () => {
  const s = fresh();
  recordNote(s, { text: 'x'.repeat(5000) });
  const txt = buildSummaryText(s, 200);
  assertTrue(txt.length <= 200 + 100, 'sumary bounded');
  assertTrue(txt.includes('truncated'), 'truncation marker present');
});

test('invalid_inputs_rejected', () => {
  const s = fresh();
  assertThrow(() => recordView(s, {}));
  assertThrow(() => recordMeasurement(s, { toolName: '' , result: 1 }));
  assertThrow(() => recordMeasurement(s, { toolName: 'x' }));
  assertThrow(() => recordNote(s, { text: '   ' }));
  assertThrow(() => recordFinding(s, { description: '' }));
  assertThrow(() => parseJsonishArg('{not json', 'toolArgs'));
});

test('measurement_accepts_object_and_json_string', () => {
  const s = fresh();
  const m = recordMeasurement(s, { toolName: 'measure', toolArgs: { r: 3 }, result: '{"d":12}' });
  assertEq(m.result, '{"d":12}');
  assertEq(m.toolArgs, { r: 3 });
});

test('ensureStore_separates_sessions', () => {
  const map = new Map();
  const a = ensureStore(map, 'x');
  const b = ensureStore(map, 'y');
  recordNote(a, { text: 'A' });
  assertEq(b.notes.length, 0);
});

function assertEq(actual, expected) {
  const equal = actual === expected || (actual && expected && typeof actual === 'object' && typeof expected === 'object' && JSON.stringify(actual) === JSON.stringify(expected));
  if (!equal) throw new Error(`expec ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
}
function assertTrue(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function assertThrow(fn) {
  let threw = false;
  try { fn(); } catch (e) { threw = true; }
  if (!threw) throw new Error('expected throw');
}

export async function runtimeCheck(ctx, assert) {
  const before = await ctx.systemPrompt.assemble({});
  const baseText = (before && (before.sections || []).filter((s) => s.name === 'medMemory-context').map((s) => s.text || '').join(''));
  const mk = ctx.tools.definitions();
  const names = (mk || []).map((d) => d && d.name);
  ['medMemoryView', 'medMemoryMeasure', 'medMemoryNote', 'medMemoryFinding', 'medMemoryAnswer', 'medMemoryHistory', 'medMemoryRecall', 'medMemoryHandoff'].forEach((n) => assert.ok(names.includes(n), `tool ${n} registered`));
  const rid = 'rc-' + Date.now();
  const viewCallId = 'c1-' + rid;
  const vr = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: viewCallId, name: 'medMemoryView', arguments: JSON.stringify({ location: `axial ${rid}`, viewingParameters: { zoom: 3 } }) }],
    signal: { aborted: false }
  });
  const viewHit = vr.results.find((r) => r.callId === viewCallId);
  assert.ok(viewHit, 'view result present');
  const viewItem = viewHit.result;
  assert.equal(viewItem.isError, false, viewItem.error && viewItem.error.message);
  const viewOut = viewItem.value;
  assert.ok(viewOut && viewOut.id, 'view id returned');
  await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'c2', name: 'medMemoryMeasure', arguments: JSON.stringify({ toolName: 'read_hu', result: { mean: 312, rid } }) }],
    signal: { aborted: false }
  });
  await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'c3', name: 'medMemoryNote', arguments: JSON.stringify({ text: 'pending check ' + rid }) }],
    signal: { aborted: false }
  });
  await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'c4', name: 'medMemoryHandoff', arguments: JSON.stringify({ progress: 'halfway ' + rid, remainingTasks: 'verify' }) }],
    signal: { aborted: false }
  });
  const after = await ctx.systemPrompt.assemble({});
  const afterText = (after && (after.sections || []).filter((s) => s.name === 'medMemory-context').map((s) => s.text || '').join(''));
  assert.ok(afterText.includes('pending check ' + rid), 'note injected into assembled prompt');
  assert.ok(afterText.includes('halfway ' + rid), 'handoff injected into assembled prompt');
  assert.ok(afterText !== baseText, 'assembled prompt changed after memory write');
  const recCallId = 'c5-' + rid;
  const rec = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: recCallId, name: 'medMemoryRecall', arguments: JSON.stringify({ ids: [viewOut.id] }) }],
    signal: { aborted: false }
  });
  const recHit = rec.results.find((r) => r.callId === recCallId);
  assert.ok(recHit, 'recall result present');
  const recItem = recHit.result;
  assert.equal(recItem.isError, false, recItem.error && recItem.error.message);
  const recOut = recItem.value;
  assert.ok(Array.isArray(recOut.found) && recOut.found.length === 1, 'recall retrieves view by id');
  assert.ok(String(recOut.found[0].location).includes(rid), 'recalled view carries location');
}

function unwrap(res) {
  if (!res) return res;
  if (Array.isArray(res)) {
    const t = res[0] && (res[0].text ?? res[0].content);
    if (typeof t === 'string') { try { return JSON.stringify(t); } catch { return t; } }
    return res;
  }
  if (res.content !== undefined) {
    let c = res.content;
    if (Array.isArray(c)) c = c[0] && (c[0].text ?? c[0].content);
    if (typeof c === 'string') { try { return JSON.stringify(c); } catch { return c; } }
    if (c && typeof c === 'object') return c;
  }
  return res;
}
