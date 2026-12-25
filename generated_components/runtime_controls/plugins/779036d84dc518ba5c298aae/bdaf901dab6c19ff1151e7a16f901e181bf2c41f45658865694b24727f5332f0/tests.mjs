// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createResumeState,
  saveHistory,
  getSavedHistory,
  setActiveQuestion,
  getActiveQuestion,
  clearHistory,
  resumable,
  buildResumeContext,
  formatResumeContext,
  normalizeMessages,
  normalizeQuestionKey,
  extractSavedHistory
} from './index.mjs';

test('positive', () => {
  const state = createResumeState();
  const messages = [
    { role: 'role-a', content: 'synthetic alpha note' },
    { role: 'role-b', content: 'synthetic beta note' }
  ];
  const saved = saveHistory(state, 'session-positive', 'Q-17', messages);
  assert.deepEqual(saved, messages);
  setActiveQuestion(state, 'session-positive', 'Q-17');
  const decision = resumable(state, 'session-positive', 'Q-17', true);
  assert.equal(decision.restored, true);
  assert.equal(decision.reason, 'saved-history-found');
  assert.deepEqual(decision.messages, messages);
  const text = buildResumeContext(state, 'session-positive', true);
  assert.ok(text.includes('[saved-history-resume-control]'));
  assert.ok(text.includes('Q-17'));
  assert.ok(text.includes('synthetic alpha note'));
});

test('negative', () => {
  const state = createResumeState();
  const messages = [
    { role: 'role-a', content: 'synthetic alpha note' },
    { role: 'role-b', content: 'synthetic beta note' }
  ];
  const saved = saveHistory(state, 'session-negative', 'Q-17', messages);
  assert.deepEqual(saved, messages);
  setActiveQuestion(state, 'session-negative', 'Q-17');
  const decision = resumable(state, 'session-negative', 'Q-17', false);
  assert.equal(decision.restored, false);
  assert.equal(decision.reason, 'control-disabled');
  assert.equal(decision.messages, null);
  assert.equal(buildResumeContext(state, 'session-negative', false), '');
});

test('missing saved history yields no injection', () => {
  const state = createResumeState();
  setActiveQuestion(state, 'session-missing', 'Q-none');
  const decision = resumable(state, 'session-missing', 'Q-none', true);
  assert.equal(decision.restored, false);
  assert.equal(decision.reason, 'no-saved-history');
  assert.equal(decision.messages, null);
  assert.equal(buildResumeContext(state, 'session-missing', true), '');
});

test('saved histories are isolated by session scope', () => {
  const state = createResumeState();
  saveHistory(state, 'session-1', 'Q-1', [{ role: 'role-a', content: 'only session one' }]);
  setActiveQuestion(state, 'session-1', 'Q-1');
  assert.ok(buildResumeContext(state, 'session-1', true).includes('only session one'));
  assert.equal(buildResumeContext(state, 'session-2', true), '');
  assert.equal(resumable(state, 'session-2', 'Q-1', true).reason, 'no-saved-history');
});

test('save alone does not inject and later save replaces the same slot', () => {
  const state = createResumeState();
  saveHistory(state, 'session-slot', 'Q-1', [{ role: 'role-a', content: 'old note' }]);
  assert.equal(buildResumeContext(state, 'session-slot', true), '');
  setActiveQuestion(state, 'session-slot', 'Q-1');
  assert.ok(buildResumeContext(state, 'session-slot', true).includes('old note'));
  saveHistory(state, 'session-slot', 'Q-1', [{ role: 'role-a', content: 'new note' }]);
  const text = buildResumeContext(state, 'session-slot', true);
  assert.ok(text.includes('new note'));
  assert.ok(!text.includes('old note'));
});

test('clear removes saved history and active key can be reset', () => {
  const state = createResumeState();
  saveHistory(state, 'session-clear', 'Q-1', [{ role: 'role-a', content: 'to clear' }]);
  setActiveQuestion(state, 'session-clear', 'Q-1');
  assert.equal(clearHistory(state, 'session-clear', 'Q-1'), true);
  assert.equal(getSavedHistory(state, 'session-clear', 'Q-1'), null);
  assert.equal(buildResumeContext(state, 'session-clear', true), '');
  setActiveQuestion(state, 'session-clear', null);
  assert.equal(getActiveQuestion(state, 'session-clear'), null);
  assert.equal(clearHistory(state, 'session-clear', 'Q-1'), false);
});

test('invalid inputs are rejected or not restored', () => {
  assert.equal(normalizeQuestionKey('   '), null);
  assert.equal(normalizeQuestionKey(7), null);
  assert.equal(normalizeMessages(null), null);
  assert.equal(normalizeMessages([{ role: '', content: 'x' }]), null);
  assert.equal(normalizeMessages([{ role: 'role-a', content: '' }]), null);
  assert.equal(normalizeMessages([{ role: 'role-a' }]), null);
  const state = createResumeState();
  const decision = resumable(state, 'session-invalid', null, true);
  assert.equal(decision.restored, false);
  assert.equal(decision.reason, 'missing-key');
  assert.equal(decision.messages, null);
  assert.equal(formatResumeContext('Q-1', []), '');
});

test('saved history extraction selects the latest matching record', () => {
  const read = [
    { type: 'plugin-record', data: { kind: 'medSavedHistory', questionKey: 'Q-9', messages: [{ role: 'role-a', content: 'old' }] } },
    { type: 'plugin-record', data: { kind: 'medSavedHistory', questionKey: 'Q-8', messages: [{ role: 'role-a', content: 'other' }] } },
    { type: 'plugin-record', data: { kind: 'medSavedHistory', questionKey: 'Q-9', messages: [{ role: 'role-a', content: 'new' }] } }
  ];
  assert.deepEqual(extractSavedHistory(read, 'Q-9'), [{ role: 'role-a', content: 'new' }]);
  assert.equal(extractSavedHistory(read, 'Q-missing'), null);
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const qKey = 'runtime-saved-history-' + uid;
  const missingKey = 'runtime-missing-' + globalThis.crypto.randomUUID();
  const invoke = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medSavedHistoryResume', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool call must have a result');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? 'tool call failed');
    return item.value;
  };
  try {
    const before = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(!before.includes(qKey), 'fresh question must not already be injected');
    const messages = [
      { role: 'role-a', content: 'synthetic alpha ' + uid },
      { role: 'role-b', content: 'synthetic beta ' + uid }
    ];
    const rec = await invoke({ action: 'record', questionKey: qKey, messages });
    assert.equal(rec.ok, true);
    assert.equal(rec.savedCount, 2);
    const afterRecord = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterRecord.includes(qKey), 'saving alone must not inject before revisit');
    const res = await invoke({ action: 'restore', questionKey: qKey });
    assert.equal(res.ok, true);
    assert.equal(res.restored, true, 'saved history should restore when control is enabled');
    assert.equal(res.messages.length, 2);
    const afterRestore = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(afterRestore.includes('[saved-history-resume-control]'), 'dynamic resume section must be present');
    assert.ok(afterRestore.includes(qKey), 'question key must be in assembled prompt');
    assert.ok(afterRestore.includes(messages[0].content), 'saved history content must be in assembled prompt');
    const miss = await invoke({ action: 'restore', questionKey: missingKey });
    assert.equal(miss.ok, true);
    assert.equal(miss.restored, false, 'missing history must not restore');
    assert.equal(miss.reason, 'no-saved-history');
    const afterMiss = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterMiss.includes(missingKey), 'missing key must not be in assembled prompt');
  } finally {
    await invoke({ action: 'clear', questionKey: qKey }).catch(() => {});
    await invoke({ action: 'clear', questionKey: missingKey }).catch(() => {});
  }
}
