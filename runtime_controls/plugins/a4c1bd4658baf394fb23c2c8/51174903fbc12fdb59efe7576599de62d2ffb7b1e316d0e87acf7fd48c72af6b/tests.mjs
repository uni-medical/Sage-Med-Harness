// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  summarizeConsultation,
  pruneHistory,
  selectHistoryForPrompt,
  renderMemoryBlock,
  createMemoryStore,
  extractSection,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'healthcare-agent-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('extractSection reads labelled block', () => {
  const text = 'Symptoms: chest pain and palpitations\nDiagnosis: anxiety\nAdvice: rest';
  assert.equal(extractSection(text, 'symptoms'), 'chest pain and palpitations');
  assert.equal(extractSection(text, 'diagnosis'), 'anxiety');
  assert.equal(extractSection(text, 'advice'), 'rest');
  assert.equal(extractSection(text, 'medications'), '');
});

test('extractSection rejects bad input', () => {
  assert.equal(extractSection('', 'symptoms'), '');
  assert.equal(extractSection('Symptoms: x', 'unknown'), '');
  assert.equal(extractSection(null, 'symptoms'), '');
});

test('summarizeConsultation builds structured summary', () => {
  const messages = [
    { role: 'patient', content: 'Symptoms: rapid heartbeat, intense fear', at: 1000 },
    { role: 'doctor', content: 'Diagnosis: acute anxiety\nAdvice: breathing exercise', at: 2000 },
  ];
  const out = summarizeConsultation(messages);
  assert.match(out.summary, /Symptoms: rapid heartbeat, intense fear/);
  assert.match(out.summary, /Diagnosis: acute anxiety/);
  assert.match(out.summary, /Advice: breathing exercise/);
  assert.equal(out.messageCount, 2);
  assert.equal(out.startedAt, 1000);
  assert.equal(out.endedAt, 2000);
});

test('summarizeConsultation falls back to raw text when unlabelled', () => {
  const out = summarizeConsultation([{ role: 'patient', content: 'I feel dizzy' }]);
  assert.equal(out.summary, 'I feel dizzy');
});

test('summarizeConsultation enforces maxChars', () => {
  const long = 'a'.repeat(500);
  const out = summarizeConsultation([{ role: 'patient', content: long }], { maxChars: 100 });
  assert.ok(out.summary.length <= 100);
});

test('summarizeConsultation rejects non-array', () => {
  assert.throws(() => summarizeConsultation('nope'), TypeError);
});

test('pruneHistory drops entries older than retention window', () => {
  const now = Date.UTC(2025, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  const entries = [
    { summary: 'old', endedAt: now - 200 * day },
    { summary: 'recent', endedAt: now - 10 * day },
  ];
  const { kept, dropped } = pruneHistory(entries, { retentionDays: 180, now });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].summary, 'recent');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].summary, 'old');
});

test('pruneHistory sorts newest first and keeps untimed last', () => {
  const now = Date.UTC(2025, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  const entries = [
    { summary: 'a', endedAt: now - 30 * day },
    { summary: 'b', endedAt: now - 5 * day },
    { summary: 'c' },
  ];
  const { kept } = pruneHistory(entries, { retentionDays: 180, now });
  assert.deepEqual(kept.map((e) => e.summary), ['b', 'a', 'c']);
});

test('pruneHistory rejects non-array', () => {
  assert.throws(() => pruneHistory(null), TypeError);
});

test('selectHistoryForPrompt respects entry and char budgets', () => {
  const now = Date.UTC(2025, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  const entries = [
    { summary: 'x'.repeat(50), endedAt: now - 1 * day },
    { summary: 'y'.repeat(50), endedAt: now - 2 * day },
    { summary: 'z'.repeat(50), endedAt: now - 3 * day },
  ];
  const selected = selectHistoryForPrompt(entries, {
    retentionDays: 180,
    now,
    maxHistoryEntries: 2,
    maxHistoryChars: 1000,
  });
  assert.equal(selected.length, 2);
  assert.equal(selected[0].summary[0], 'x');
  assert.equal(selected[1].summary[0], 'y');
});

test('selectHistoryForPrompt truncates on char budget', () => {
  const now = Date.UTC(2025, 0, 1);
  const entries = [{ summary: 'q'.repeat(100), endedAt: now }];
  const selected = selectHistoryForPrompt(entries, {
    retentionDays: 180,
    now,
    maxHistoryEntries: 5,
    maxHistoryChars: 10,
  });
  assert.equal(selected.length, 1);
  assert.ok(selected[0].summary.length <= 10);
});

test('renderMemoryBlock includes both layers', () => {
  const now = Date.UTC(2025, 0, 1);
  const block = renderMemoryBlock({
    conversation: [{ role: 'patient', content: 'I feel anxious' }],
    history: [{ summary: 'Symptoms: anxiety', endedAt: now }],
    options: { retentionDays: 180, now },
  });
  assert.match(block, /History Memory/);
  assert.match(block, /Symptoms: anxiety/);
  assert.match(block, /Conversation Memory/);
  assert.match(block, /patient: I feel anxious/);
});

test('renderMemoryBlock returns empty string with no data', () => {
  assert.equal(renderMemoryBlock({}), '');
});

test('store endConsultation moves conversation into history', () => {
  const store = createMemoryStore({ retentionDays: 180 });
  store.appendMessage('p1', { role: 'patient', content: 'Symptoms: headache', at: 1000 });
  store.appendMessage('p1', { role: 'doctor', content: 'Diagnosis: migraine', at: 2000 });
  const { entry } = store.endConsultation('p1', { now: 3000 });
  assert.ok(entry);
  assert.match(entry.summary, /headache/);
  assert.equal(store.getConversation('p1').length, 0);
  assert.equal(store.getHistory('p1').length, 1);
});

test('store endConsultation on empty conversation returns null entry', () => {
  const store = createMemoryStore();
  const out = store.endConsultation('nobody');
  assert.equal(out.entry, null);
});

test('store keeps labelled section boundaries across message lines', () => {
  const store = createMemoryStore();
  store.appendMessage('p2', {
    role: 'doctor',
    content: 'Diagnosis: tension headache\nAdvice: rest',
  });
  const { entry } = store.endConsultation('p2');
  assert.equal(entry.sections.diagnosis, 'tension headache');
  assert.equal(entry.sections.advice, 'rest');
  assert.match(entry.summary, /Diagnosis: tension headache/);
  assert.match(entry.summary, /Advice: rest/);
});

test('store appendMessage rejects bad message', () => {
  const store = createMemoryStore();
  assert.throws(() => store.appendMessage('p', null), TypeError);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

test('apply registers a dynamic context and a service', () => {
  const registered = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        registered.push(spec);
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
  apply(fakeCtx, { patientId: 'p1' });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'healthcareAgentMemory/memory');
  assert.equal(typeof registered[0].text, 'function');
  assert.equal(registered[0].text(), '');
  const service = provided.get('healthcareAgentMemoryMemory');
  assert.ok(service);
  service.appendMessage({ role: 'patient', content: 'Symptoms: cough' });
  assert.match(registered[0].text(), /Symptoms: cough/);
});

test('createMemoryStore exposes the declared defaults', () => {
  const store = createMemoryStore();
  assert.equal(store.options.retentionDays, 180);
  assert.equal(store.options.maxHistoryEntries, 5);
  assert.equal(store.options.maxHistoryChars, 4000);
  assert.equal(store.options.maxSummaryChars, 1200);
});

test('pruneHistory keeps the exact retention boundary and drops 1ms older', () => {
  const now = Date.UTC(2025, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  const entries = [
    { summary: 'edge', endedAt: now - 180 * day },
    { summary: 'just-stale', endedAt: now - 180 * day - 1 },
  ];
  const { kept, dropped } = pruneHistory(entries, { retentionDays: 180, now });
  assert.deepEqual(kept.map((e) => e.summary), ['edge']);
  assert.deepEqual(dropped.map((e) => e.summary), ['just-stale']);
});

test('renderMemoryBlock caps injected entries newest first', () => {
  const now = Date.UTC(2025, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  const history = Array.from({ length: 4 }, (_, index) => ({
    summary: 'S' + (index + 1),
    endedAt: now - (index + 1) * day,
  }));
  const block = renderMemoryBlock({
    history,
    options: { retentionDays: 180, now, maxHistoryEntries: 2, maxHistoryChars: 1000 },
  });
  const lines = block.split('\n').filter((line) => line.startsWith('- ['));
  assert.deepEqual(
    lines.map((line) => line.slice(line.indexOf('] ') + 2)),
    ['S1', 'S2'],
  );
});

test('renderMemoryBlock honors the history character budget', () => {
  const now = Date.UTC(2025, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  const history = [
    { summary: 'a'.repeat(60), endedAt: now },
    { summary: 'b'.repeat(60), endedAt: now - day },
  ];
  const block = renderMemoryBlock({
    history,
    options: { retentionDays: 180, now, maxHistoryEntries: 5, maxHistoryChars: 80 },
  });
  const lines = block.split('\n').filter((line) => line.startsWith('- ['));
  const lengths = lines.map((line) => line.slice(line.indexOf('] ') + 2).length);
  assert.deepEqual(lengths, [60, 20]);
  assert.equal(lengths.reduce((total, length) => total + length, 0), 80);
});

function occurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * 在真实 DSH Profile 中运行：只使用宿主已经装配的插件实例，
 * 不再次调用 apply（重复注册同名动态上下文会破坏宿主）。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get is required');
  assert.equal(
    typeof ctx.systemPrompt?.assemble,
    'function',
    'ctx.systemPrompt.assemble must exist',
  );

  const service = ctx.reflect.get('healthcareAgentMemoryMemory');
  assert.ok(service, 'the installed plugin must provide the healthcareAgentMemoryMemory service');
  for (const method of [
    'appendMessage',
    'getConversation',
    'getHistory',
    'endConsultation',
    'renderBlock',
  ]) {
    assert.equal(typeof service[method], 'function', `memory service.${method} must exist`);
  }
  assert.ok(
    service.options && typeof service.options === 'object',
    'the memory service must expose its effective options',
  );
  assert.ok(
    Number.isFinite(service.options.retentionDays) && service.options.retentionDays > 0,
    'retentionDays must be a positive window',
  );

  const marker = `runtime-marker-${Date.now().toString(36)}`;
  const seeded = service.getConversation();
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.contexts), 'assemble must expose prompt contexts');
  assert.equal(
    before.contexts.filter((entry) => String(entry.text).includes(marker)).length,
    0,
    'the marker must not appear before it is recorded',
  );

  const firstLength = service.appendMessage({
    role: 'patient',
    content: 'Symptoms: ' + marker,
  });
  assert.equal(
    firstLength,
    seeded.length + 1,
    'appendMessage must grow the installed conversation memory',
  );
  service.appendMessage({
    role: 'doctor',
    content: 'Diagnosis: runtime tension headache\nAdvice: rest',
  });
  assert.equal(
    service.getConversation().length,
    seeded.length + 2,
    'conversation memory must retain every message of the visit',
  );

  const after = await ctx.systemPrompt.assemble({});
  const liveContexts = after.contexts.filter((entry) => String(entry.text).includes(marker));
  assert.equal(
    liveContexts.length,
    1,
    'the recorded visit must enter exactly one assembled prompt context',
  );
  assert.match(liveContexts[0].text, /## Current consultation \(Conversation Memory\)/);
  assert.equal(
    occurrences(liveContexts[0].text, marker),
    1,
    'the live conversation marker must be injected once',
  );

  const ended = service.endConsultation({ now: Date.now() });
  assert.ok(ended && ended.entry, 'endConsultation must produce a history entry');
  assert.equal(ended.entry.sections.symptoms, marker, 'symptoms must be extracted deterministically');
  assert.equal(
    ended.entry.sections.diagnosis,
    'runtime tension headache',
    'doctor diagnosis must be extracted deterministically',
  );
  assert.equal(
    ended.entry.sections.advice,
    'rest',
    'labelled advice must be split away from the diagnosis section',
  );
  assert.equal(
    ended.entry.sections.medications,
    '',
    'an unlabelled medications section must stay empty instead of inventing content',
  );
  assert.equal(service.getConversation().length, 0, 'ending the visit must clear the conversation');
  assert.ok(
    service.getHistory().some((entry) => String(entry.summary).includes(marker)),
    'the deterministic summary must be stored in History Memory',
  );

  const afterEnd = await ctx.systemPrompt.assemble({});
  const historyContexts = afterEnd.contexts.filter((entry) => String(entry.text).includes(marker));
  assert.equal(
    historyContexts.length,
    1,
    'the summarized history must enter exactly one assembled prompt context',
  );
  assert.match(historyContexts[0].text, /## Prior consultations \(History Memory\)/);
  assert.equal(
    historyContexts[0].text.includes('## Current consultation (Conversation Memory)'),
    false,
    'an ended visit must no longer be rendered as current conversation memory',
  );

  assert.throws(
    () => service.appendMessage(null),
    TypeError,
    'the installed service must reject a malformed message',
  );
  assert.equal(
    service.renderBlock('runtime-unknown-patient'),
    '',
    'an unknown patient must render an empty memory block',
  );
  assert.equal(
    service.endConsultation({ now: Date.now() }, 'runtime-unknown-patient').entry,
    null,
    'ending an empty visit must not create a history entry',
  );
}
