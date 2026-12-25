// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODE_TASK,
  SERVICE_NAME,
  isProtectedToolName,
  validatePolicy,
  filterItems,
  createQuestionTemporalStore
} from './index.mjs';

const T = 1767227000000;
const targetEncounter = 'enc-1';

function makeItems() {
  return [
    { id: 'record-early', kind: 'record', availableAt: T - 5, encountId: targetEncounter, codes: [{ codeType: 'dx', value: 'A' }, { codeType: 'px', value: 'B' }, { codeType: 'other', value: 'C' }] },
    { id: 'record-other', kind: 'record', availableAt: T - 5, encountId: 'enc-2', codes: [{ codeType: 'dx', value: 'D' }] },
    { id: 'record-at', kind: 'record', availableAt: T, encountId: targetEncounter },
    { id: 'document-early', kind: 'document', availableAt: T - 100, finalizedAt: T - 1, encountId: targetEncounter, codes: [{ codeType: 'dx', value: 'E' }] },
    { id: 'document-by', kind: 'document', availableAt: T - 100, finalizedAt: T },
    { id: 'document-late', kind: 'document', availableAt: T - 100, finalizedAt: T + 1, encountId: targetEncounter, codes: [{ codeType: 'px', value: 'F' }] },
    { id: 'image-pre', kind: 'image', acquiredAt: T - 1 },
    { id: 'image-at', kind: 'image', acquiredAt: T },
    { id: 'report-by', kind: 'report', finalizedAt: T, linkedImageId: 'image-pre' },
    { id: 'report-late', kind: 'report', finalizedAt: T + 1, linkedImageId: 'image-pre' },
    { id: 'no-time', kind: 'record' },
    { id: 'unknown-kind', kind: 'lab-row', availableAt: T - 1 }
  ];
}

test('positive', () => {
  const items = makeItems();
  const result = filterItems(items, { cutoff: T, taskType: CODE_TASK, targetEncounterId: targetEncounter });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.items.map((x) => x.id), ['record-early', 'record-other', 'document-early', 'document-by', 'image-pre', 'report-by']);
  const early = result.items.find((x) => x.id === 'record-early');
  assert.deepEqual(early.codes, [{ codeType: 'other', value: 'C' }]);
  const docEarly = result.items.find((x) => x.id === 'document-early');
  assert.deepEqual(docEarly.codes, []);
  const other = result.items.find((x) => x.id === 'record-other');
  assert.deepEqual(other.codes, [{ codeType: 'dx', value: 'D' }]);
  assert.ok(result.items.some((x) => x.id === 'image-pre'), 'image acquired before t must remain visible');
  assert.ok(!result.items.some((x) => x.id === 'report-late'), 'report finalized after t must be withheld');
});

test('negative', () => {
  const items = makeItems();
  const filtered = filterItems(items, { cutoff: T, taskType: CODE_TASK, targetEncounterId: targetEncounter });
  assert.equal(filtered.ok, true);
  const rawLate = items.find((x) => x.id === 'document-late');
  assert.ok(rawLate && rawLate.finalizedAt === T + 1, 'raw view exposes post-cutoff document when temporal filter is not applied');
  assert.deepEqual(rawLate.codes, [{ codeType: 'px', value: 'F' }]);
  const rawTarget = items.find((x) => x.id === 'record-early');
  assert.ok(rawTarget.codes.length === 3, 'raw view exposes target encounter codes when plugin is not applied');
  assert.ok(items.some((x) => x.id === 'image-at') && items.some((x) => x.id === 'report-late'));
  assert.equal(isProtectedToolName('note.read'), false);
  assert.equal(isProtectedToolName('ui.image_review'), false);
});

test('policy validation boundaries', () => {
  assert.equal(validatePolicy(null).ok, false);
  assert.equal(validatePolicy({ cutoff: T }).ok, false);
  assert.equal(validatePolicy({ cutoff: T, taskType: 'other' }).ok, true);
  assert.equal(validatePolicy({ cutoff: T, taskType: CODE_TASK }).ok, false);
  const codePolicy = validatePolicy({ cutoff: T, taskType: CODE_TASK, targetEncounterId: targetEncounter });
  assert.equal(codePolicy.ok, true);
  const iso = validatePolicy({ cutoff: '2025-01-02T03:04:05.000Z', taskType: 'other' });
  assert.equal(iso.ok, true);
  assert.equal(iso.policy.cutoffMs, Date.parse('2025-01-02T03:04:05.000Z'));
});

test('temporal and code boundaries', () => {
  const items = [
    { id: 'r-before', kind: 'record', availableAt: T - 1 },
    { id: 'r-at', kind: 'record', availableAt: T },
    { id: 'd-before', kind: 'document', finalizedAt: T - 1 },
    { id: 'd-at', kind: 'document', finalizedAt: T },
    { id: 'd-after', kind: 'document', finalizedAt: T + 1, availableAt: T - 100 },
    { id: 'i-before', kind: 'image', acquiredAt: T - 1 },
    { id: 'i-at', kind: 'image', acquiredAt: T },
    { id: 'rep-at', kind: 'report', finalizedAt: T },
    { id: 'rep-after', kind: 'report', finalizedAt: T + 1 }
  ];
  const res = filterItems(items, { cutoff: T, taskType: 'other' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items.map((x) => x.id), ['r-before', 'd-before', 'd-at', 'i-before', 'rep-at']);
});

test('protected tool classification', () => {
  assert.equal(isProtectedToolName('ehr.load_ehr'), true);
  assert.equal(isProtectedToolName('ehr.run_sql_query'), true);
  assert.equal(isProtectedToolName('image.classify'), true);
  assert.equal(isProtectedToolName('img.report_generation'), true);
  assert.equal(isProtectedToolName('xray.classify'), true);
  assert.equal(isProtectedToolName('file.read'), false);
  assert.equal(isProtectedToolName('note.read'), false);
  assert.equal(isProtectedToolName('ui.image_review'), false);
});

test('question view isolation and revocation', () => {
  let n = 0;
  const store = createQuestionTemporalStore(() => 'view-' + (++n));
  const invalid = store.setQuestionPolicy({ sessionId: 's1', questionId: 'q-bad', cutoff: T, taskType: CODE_TASK });
  assert.equal(invalid.ok, false);
  const first = store.setQuestionPolicy({ sessionId: 's1', questionId: 'q1', cutoff: T, taskType: 'other' });
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.viewId, 'view-1');
  assert.equal(store.checkToolCall({ sessionId: 's1', questionId: 'q1', viewId: first.viewId }).ok, true);
  assert.equal(store.checkToolCall({ sessionId: 's1', questionId: 'q1' }).ok, false);
  assert.equal(store.checkToolCall({ sessionId: 's2', questionId: 'q1', viewId: first.viewId }).ok, false);
  const viewRes = store.filterView({ sessionId: 's1', viewId: first.viewId, items: [{ id: 'keep', kind: 'record', availableAt: T - 1 }, { id: 'drop', kind: 'document', finalizedAt: T + 1 }] });
  assert.equal(viewRes.ok, true, viewRes.reason);
  assert.deepEqual(viewRes.items.map((x) => x.id), ['keep']);
  const second = store.setQuestionPolicy({ sessionId: 's1', questionId: 'q1', cutoff: T + 10, taskType: 'other' });
  assert.equal(second.ok, true);
  assert.ok(second.viewId !== first.viewId, 'new policy must issue a new view id');
  assert.equal(store.checkToolCall({ sessionId: 's1', questionId: 'q1', viewId: first.viewId }).ok, false);
  assert.equal(store.checkToolCall({ sessionId: 's1', questionId: 'q1', viewId: second.viewId }).ok, true);
  const cleared = store.clearQuestionPolicy({ sessionId: 's1', questionId: 'q1' });
  assert.equal(cleared.ok, true);
  assert.equal(store.checkToolCall({ sessionId: 's1', questionId: 'q1', viewId: second.viewId }).ok, false);
});

test('sessionless calls stay isolated from named sessions', () => {
  let n = 0;
  const store = createQuestionTemporalStore(() => 'dv-' + (++n));
  const set = store.setQuestionPolicy({ questionId: 'q-default', cutoff: T, taskType: 'other' });
  assert.equal(set.ok, true, set.reason);
  assert.equal(store.checkToolCall({ questionId: 'q-default', viewId: set.viewId }).ok, true);
  assert.equal(store.checkToolCall({ sessionId: 'named', questionId: 'q-default', viewId: set.viewId }).ok, false);
  store.clearQuestionPolicy({ questionId: 'q-default' });
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, 'qstfAccess service is not registered');
  const uid = globalThis.crypto.randomUUID();
  const compact = uid.split('-').join('');
  const toolName = 'ehr.qstfProbe_' + compact;
  const qid = 'qstf-runtime-' + compact;
  let executions = 0;
  const registration = ctx.tools.register({
    name: toolName,
    description: 'qstf runtime permission probe',
    parameters: {
      type: 'object',
      properties: {
        value: { type: 'string' },
        questionId: { type: 'string' },
        qstfViewId: { type: 'string' }
      },
      required: ['value']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      executions += 1;
      return { ok: true, received: args.value };
    }
  });
  function isBlockedResult(item) {
    if (!item) return false;
    if (item.isError === true) return true;
    const value = item.value;
    if (value && typeof value === 'object' && (value.allowed === false || value.blocked === true || typeof value.reason === 'string')) return true;
    if (typeof item.error?.message === 'string' && item.error.message.length > 0) return true;
    return false;
  }
  function reasonText(item) {
    const parts = [];
    if (item && typeof item.error?.message === 'string') parts.push(item.error.message);
    if (item && item.value && typeof item.value === 'object') {
      if (typeof item.value.reason === 'string') parts.push(item.value.reason);
      if (typeof item.value.message === 'string') parts.push(item.value.message);
    }
    if (item && typeof item.value === 'string') parts.push(item.value);
    return parts.join(' | ');
  }
  try {
    const time = 1767227045000;
    const set = svc.setQuestionPolicy({ questionId: qid, cutoff: time, taskType: 'other', activate: false });
    assert.equal(set.ok, true, set.reason);
    assert.ok(typeof set.viewId === 'string' && set.viewId.length > 0, 'qstf view id missing');
    const signal = new AbortController().signal;
    const blockedId = compact + '-blocked';
    const b1 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: blockedId, name: toolName, arguments: JSON.stringify({ value: 'raw', questionId: qid }) }],
      signal
    });
    const hit1 = b1.results.find((r) => r.callId === blockedId);
    assert.ok(hit1, 'blocked probe call missing in batch');
    const item1 = hit1.result;
    assert.ok(isBlockedResult(item1), 'protected call without qstfViewId was not blocked');
    assert.ok(reasonText(item1).includes('qstf:'), 'block reason not exposed: ' + reasonText(item1));
    assert.equal(executions, 0, 'blocked protected call executed the tool');
    const allowedId = compact + '-allowed';
    const b2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: allowedId, name: toolName, arguments: JSON.stringify({ value: 'allowed', questionId: qid, qstfViewId: set.viewId }) }],
      signal
    });
    const hit2 = b2.results.find((r) => r.callId === allowedId);
    assert.ok(hit2, 'allowed probe call missing in batch');
    const item2 = hit2.result;
    assert.equal(item2.isError, false, item2.error && item2.error.message);
    assert.equal(item2.value && item2.value.ok, true);
    assert.equal(item2.value && item2.value.received, 'allowed');
    assert.equal(executions, 1, 'allowed protected call did not execute exactly once');
    const filtered = svc.filterView({
      viewId: set.viewId,
      items: [
        { id: 'record-before', kind: 'record', availableAt: time - 1 },
        { id: 'document-after', kind: 'document', finalizedAt: time + 1 },
        { id: 'image-before', kind: 'image', acquiredAt: time - 1 },
        { id: 'image-at', kind: 'image', acquiredAt: time },
        { id: 'report-by', kind: 'report', finalizedAt: time }
      ]
    });
    assert.equal(filtered.ok, true, filtered.reason);
    assert.deepEqual(filtered.items.map((x) => x.id), ['record-before', 'image-before', 'report-by']);
    const renewed = svc.setQuestionPolicy({ questionId: qid, cutoff: time, taskType: 'other', activate: false });
    assert.equal(renewed.ok, true, renewed.reason);
    const staleId = compact + '-stale';
    const b3 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: staleId, name: toolName, arguments: JSON.stringify({ value: 'stale', questionId: qid, qstfViewId: set.viewId }) }],
      signal
    });
    const hit3 = b3.results.find((r) => r.callId === staleId);
    assert.ok(hit3, 'stale probe call missing in batch');
    const item3 = hit3.result;
    assert.ok(isBlockedResult(item3), 'stale qstfViewId was not blocked');
    assert.ok(reasonText(item3).includes('qstf:'), 'stale block reason not exposed: ' + reasonText(item3));
    assert.equal(executions, 1, 'stale-view protected call executed the tool');
  } finally {
    try { svc.clearQuestionPolicy({ questionId: qid }); } catch (err) {}
    try {
      if (typeof registration === 'function') registration();
      else if (registration && typeof registration.dispose === 'function') registration.dispose();
    } catch (err) {}
  }
}