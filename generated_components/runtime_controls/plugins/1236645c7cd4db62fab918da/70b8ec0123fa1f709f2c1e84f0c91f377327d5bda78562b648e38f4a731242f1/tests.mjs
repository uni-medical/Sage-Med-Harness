// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { SERVICE_NAME, DEFAULT_SESSION_ID, REMINDER_TAG, createInitialState, reduceObservation, renderRecheckText, evaluateObservation, createMemoryStore, normalizeSessionId, isTruncatedMarker, extractObservationFromHostEvent, isUserQuestionEvent, resolveAssembleSessionId } from './index.mjs';
test('positive', () => {
  const initial = createInitialState();
  const state = reduceObservation(initial, { toolName: 'query_events', n_rows_returned: 2, n_rows_total: 9, _truncated: '_truncated', max_rows: 100 });
  assert.equal(state.pendingTruncation, true);
  const text = renderRecheckText(state);
  assert.ok(text.includes('n_rows_returned=2 < n_rows_total=9'));
  assert.ok(text.includes('_truncated'));
  assert.ok(text.includes('缩窄过滤条件或时间窗'));
  assert.ok(text.includes('提高 max_rows'));
  assert.equal(renderRecheckText(initial), '');
});
test('negative', () => {
  const initial = createInitialState();
  const state = reduceObservation(initial, { toolName: 'query_events', n_rows_returned: 9, n_rows_total: 9, n_events_returned: 4, n_events_total: 4 });
  assert.equal(state.pendingTruncation, false);
  assert.equal(state.pendingNone, false);
  assert.equal(renderRecheckText(state), '');
  assert.equal(renderRecheckText(initial), '');
});
test('strict count rules', () => {
  const equal = reduceObservation(createInitialState(), { toolName: 'query_events', n_rows_returned: 9, n_rows_total: 9 });
  assert.equal(equal.pendingTruncation, false);
  assert.equal(renderRecheckText(equal), '');
  const eventsOnly = evaluateObservation({ n_events_returned: 1, n_events_total: 3 });
  assert.equal(eventsOnly.truncated, true);
  assert.equal(eventsOnly.empty, false);
  assert.equal(evaluateObservation({ n_rows_returned: 5, n_rows_total: 3 }).truncated, false);
  assert.equal(evaluateObservation({ n_rows_returned: 0, n_rows_total: 0 }).truncated, false);
  assert.equal(evaluateObservation({ n_rows_returned: 0, n_rows_total: 0 }).empty, true);
  assert.equal(isTruncatedMarker(true), true);
  assert.equal(isTruncatedMarker('_truncated'), true);
  assert.equal(isTruncatedMarker(false), false);
  assert.equal(isTruncatedMarker(''), false);
  const invalid = reduceObservation(createInitialState(), { n_rows_returned: NaN, n_rows_total: -1, _truncated: false });
  assert.equal(invalid.pendingTruncation, false);
  assert.equal(invalid.pendingNone, false);
});
test('none recheck uses patient window', () => {
  const withWindow = reduceObservation(createInitialState(), { patientWindow: { start: '2024-01-01 00:00', end: '2024-01-02 00:00' } });
  assert.equal(withWindow.pendingNone, false);
  const empty = reduceObservation(withWindow, { toolName: 'query_events', n_rows_returned: 0, n_rows_total: 0 });
  assert.equal(empty.pendingNone, true);
  assert.equal(empty.pendingTruncation, false);
  const text = renderRecheckText(empty);
  assert.ok(text.includes('回答“none”前'));
  assert.ok(text.includes('患者上下文观察窗 2024-01-01 00:00 至 2024-01-02 00:00'));
  assert.ok(text.includes('移除过滤条件'));
  assert.ok(text.includes('放宽时间窗'));
  assert.ok(text.includes('更短子串'));
  const resolved = reduceObservation(empty, { toolName: 'query_events', n_rows_returned: 3, n_rows_total: 3 });
  assert.equal(resolved.pendingNone, false);
  assert.equal(renderRecheckText(resolved), '');
  const emptyButPartial = reduceObservation(withWindow, { toolName: 'query_events', n_rows_returned: 0, n_rows_total: 5 });
  assert.equal(emptyButPartial.pendingNone, true);
  assert.equal(emptyButPartial.pendingTruncation, true);
  assert.ok(renderRecheckText(emptyButPartial).includes('n_rows_returned=0 < n_rows_total=5'));
});
test('flowsheet discovery and verified filter', () => {
  const pending = reduceObservation(createInitialState(), { toolName: 'query_flowsheet', disp_name_filter: 'Al', n_rows_returned: 2, n_rows_total: 2 });
  assert.equal(pending.pendingFlowsheet, true);
  assert.ok(renderRecheckText(pending).includes('不传 disp_name_filter'));
  const discovered = reduceObservation(pending, { toolName: 'query_flowsheet', discoveredNames: ['Alpha', 'Beta'], n_rows_returned: 2, n_rows_total: 2 });
  assert.equal(discovered.pendingFlowsheet, false);
  assert.equal(renderRecheckText(discovered), '');
  const verified = reduceObservation(discovered, { toolName: 'query_flowsheet', disp_name_filter: 'Al', n_rows_returned: 1, n_rows_total: 1 });
  assert.equal(verified.pendingFlowsheet, false);
  assert.equal(renderRecheckText(verified), '');
  const badFilter = reduceObservation(verified, { toolName: 'query_flowsheet', disp_name_filter: 'Zz', n_rows_returned: 1, n_rows_total: 1 });
  assert.equal(badFilter.pendingFlowsheet, true);
  assert.ok(renderRecheckText(badFilter).includes('已发现名称：Alpha、Beta'));
});
test('session isolation and reset', () => {
  const store = createMemoryStore();
  store.observe('sess-a', { n_rows_returned: 1, n_rows_total: 3 });
  assert.equal(store.snapshot('sess-a').pendingTruncation, true);
  assert.equal(store.snapshot('sess-b'), null);
  assert.equal(store.snapshot(undefined), null);
  store.observe('sess-b', { n_rows_returned: 3, n_rows_total: 3 });
  assert.equal(store.snapshot('sess-a').pendingTruncation, true);
  assert.equal(store.snapshot('sess-b').pendingTruncation, false);
  assert.equal(isUserQuestionEvent({ event: { type: 'user/message' } }), true);
  assert.equal(isUserQuestionEvent({ event: { type: 'tool/result' } }), false);
  assert.equal(normalizeSessionId('   '), DEFAULT_SESSION_ID);
  store.reset('sess-a');
  assert.equal(store.snapshot('sess-a'), null);
  store.observe('sess-b', { n_rows_returned: 1, n_rows_total: 4 });
  store.reset();
  assert.equal(store.snapshot('sess-b'), null);
});
test('host event extraction', () => {
  const obs = extractObservationFromHostEvent({ sessionId: 'sess-host', event: { type: 'tool/result', toolName: 'query_flowsheet', arguments: { disp_name_filter: 'Al', max_rows: 50 }, result: { n_rows_returned: 0, n_rows_total: 5, rows: [] } } });
  assert.ok(obs);
  assert.equal(obs.toolName, 'query_flowsheet');
  assert.equal(obs.n_rows_returned, 0);
  assert.equal(obs.n_rows_total, 5);
  assert.equal(obs.disp_name_filter, 'Al');
  assert.equal(obs.max_rows, 50);
  const store = createMemoryStore();
  store.observe('sess-host', obs);
  const st = store.snapshot('sess-host');
  assert.equal(st.pendingNone, true);
  assert.equal(st.pendingTruncation, true);
  assert.equal(st.pendingFlowsheet, true);
  const text = renderRecheckText(st);
  assert.ok(text.includes('n_rows_returned=0 < n_rows_total=5'));
  assert.ok(text.includes('不传 disp_name_filter'));
  const disc = extractObservationFromHostEvent({ event: { type: 'tool/result', tool: { name: 'query_flowsheet' }, arguments: {}, result: { n_rows_returned: 2, n_rows_total: 2, rows: [{ disp_name: 'Alpha' }, { disp_name: 'Beta' }] } } });
  assert.equal(disc.discoveredNames.length, 2);
  assert.equal(disc.discoveredNames[0], 'Alpha');
  assert.equal(disc.discoveredNames[1], 'Beta');
  assert.equal(extractObservationFromHostEvent({ event: { type: 'assistant/message', text: 'hello' } }), null);
});
test('assemble resolution and malformed inputs', () => {
  assert.equal(resolveAssembleSessionId({}), DEFAULT_SESSION_ID);
  assert.equal(resolveAssembleSessionId({ sessionId: 's1' }), 's1');
  assert.equal(resolveAssembleSessionId({ session: { id: 's2' } }), 's2');
  assert.equal(resolveAssembleSessionId({ agent: { session: { id: 's3' } } }), 's3');
  assert.equal(renderRecheckText(null), '');
  assert.equal(extractObservationFromHostEvent(null), null);
  assert.equal(evaluateObservation(null).truncated, false);
});
function collectStrings(value, out = [], seen = new Set(), depth = 0) {
  if (depth > 10 || value == null) return out;
  if (typeof value === 'string') { out.push(value); return out; }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  const vals = Array.isArray(value) ? value : Object.keys(value).map(k => value[k]);
  for (const v of vals) collectStrings(v, out, seen, depth + 1);
  return out;
}
function assembledText(assembled) { return collectStrings(assembled).join('\n'); }
export async function runtimeCheck(ctx, assert) {
  let svc;
  try { if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') svc = ctx.reflect.get(SERVICE_NAME); } catch (e) { svc = undefined; }
  if (!svc && ctx) svc = ctx[SERVICE_NAME];
  assert.ok(svc && typeof svc.observe === 'function' && typeof svc.reset === 'function', 'medCtxMemory service unavailable');
  const cryptoObj = typeof globalThis !== 'undefined' && globalThis ? globalThis.crypto : undefined;
  const uid = cryptoObj && typeof cryptoObj.randomUUID === 'function' ? String(cryptoObj.randomUUID()) : String(Date.now());
  let seed = 0;
  for (let i = 0; i < uid.length; i++) seed = (seed * 31 + uid.charCodeAt(i)) % 8000;
  const total = 10000 + seed;
  const returned = 1 + (seed % 97);
  const maxRows = total + 5;
  try {
    svc.reset(undefined);
    svc.observe(undefined, { toolName: 'query_events', n_rows_returned: returned, n_rows_total: total, _truncated: '_truncated', max_rows: maxRows });
    const first = await ctx.systemPrompt.assemble({});
    const text1 = assembledText(first);
    assert.ok(text1.includes('n_rows_returned=' + returned + ' < n_rows_total=' + total), 'truncated remider missing counts');
    assert.ok(text1.includes(REMINDER_TAG), 'truncated remider missing');
    assert.ok(text1.includes('缩窄过滤条件或时间窗'), 'search rule missing');
    svc.observe(undefined, { toolName: 'query_events', n_rows_returned: total, n_rows_total: total });
    const second = await ctx.systemPrompt.assemble({});
    const text2 = assembledText(second);
    assert.equal(text2.includes(REMINDER_TAG), false, 'complete result should not inject remider');
    svc.observe(undefined, { toolName: 'query_flowsheet', disp_name_filter: 'Al', n_rows_returned: 4, n_rows_total: 4 });
    const third = await ctx.systemPrompt.assemble({});
    const text3 = assembledText(third);
    assert.ok(text3.includes('不传 disp_name_filter'), 'flowsheet discovery rule missing');
    assert.equal(text3.includes('已发现名称'), false, 'unexpected discovered names');
  } finally {
    svc.reset(undefined);
  }
}