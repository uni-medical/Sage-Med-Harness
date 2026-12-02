// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHistory, createBoundedKnowledge, buildLexicalIndex, apply, name, inject } from './index.mjs';

const SERVICE_KEY = 'miraContextMemoryService';
const ENTRY_PREFIX = 'miraContextMemory.';

function prefixed(entries, prefix) {
  return (Array.isArray(entries) ? entries : []).filter(
    (entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(prefix),
  );
}

function assembledText(assembled) {
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
  return [...sections, ...contexts].map((entry) => (typeof entry?.text === 'string' ? entry.text : '')).join('\n');
}

function createProbeCtx() {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  return {
    sections,
    contexts,
    provided,
    systemPrompt: {
      section(s) { sections.push(s); },
      context(c) { contexts.push(c); },
    },
    provide(key, value) { provided.set(key, value); },
  };
}

test('plugin metadata', () => {
  assert.equal(name, 'mira-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('session history appends tool results in order', () => {
  const h = createSessionHistory();
  h.appendMessage('user', '  主诉：腹痛  ');
  h.appendToolResult('LabRequest', { wbc: 13.6 });
  h.appendToolResult('RadiologyRequest', 'CT chest: consolidation');
  const ctxText = h.assembleContext();
  assert.equal(h.size(), 3);
  assert.match(ctxText, /^\[1\] user: 主诉：腹痛/);
  assert.match(ctxText, /\[2\] tool:LabRequest/);
  assert.match(ctxText, /\[3\] tool:RadiologyRequest CT chest: consolidation/);
});

test('session history enforces maxEntries by dropping oldest', () => {
  const h = createSessionHistory({ maxEntries: 2 });
  h.appendMessage('user', 'a');
  h.appendMessage('user', 'b');
  h.appendMessage('user', 'c');
  assert.equal(h.size(), 2);
  const text = h.assembleContext();
  assert.doesNotMatch(text, /\[1\] user: a/);
  assert.match(text, /\[3\] user: c/);
});

test('session history rejects invalid input', () => {
  const h = createSessionHistory();
  assert.throws(() => h.appendMessage('', 'x'), TypeError);
  assert.throws(() => h.appendMessage('user', '   '), TypeError);
  assert.throws(() => h.appendToolResult('LabRequest', null), TypeError);
  assert.throws(() => h.appendToolResult('LabRequest', undefined), TypeError);
  assert.throws(() => h.appendToolResult('  ', { a: 1 }), TypeError);
  assert.equal(h.size(), 0);
});

test('bounded knowledge answers only from HPI and blocks posterior fields', () => {
  const hpi = 'cough: 8 weeks\nfever: 99.8 F\ndiagnosis: left upper lobe pneumonia\ntreatment: ceftriaxone';
  const k = createBoundedKnowledge(hpi);
  assert.deepEqual(k.knownKeys(), ['cough', 'fever']);
  const r1 = k.answer('How long have you had the cough?');
  assert.equal(r1.grounded, true);
  assert.equal(r1.answer, '8 weeks');
  const r2 = k.answer('What is the diagnosis?');
  assert.equal(r2.grounded, false);
  assert.equal(r2.answer, '我不知道。');
});

test('bounded knowledge rejects empty history', () => {
  assert.throws(() => createBoundedKnowledge('   '), TypeError);
  const k = createBoundedKnowledge('cough: 3 days');
  assert.throws(() => k.answer(''), TypeError);
});

test('lexical index ranks by token overlap deterministically', () => {
  const idx = buildLexicalIndex([
    { id: '4701', text: 'Laparoscopic appendectomy' },
    { id: '5123', text: 'Laparoscopic cholecystectomy' },
    { id: '3897', text: 'Venous catheterization' },
  ]);
  assert.equal(idx.size(), 3);
  const res = idx.search('laparoscopic appendectomy');
  assert.equal(res[0].id, '4701');
  assert.equal(res[0].score, 2);
  assert.equal(res[0].coverage, 1);
  const limited = idx.search('laparoscopic', { limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].id, '4701');
});

test('lexical index handles no match and invalid input', () => {
  const idx = buildLexicalIndex([{ id: 'a', text: 'alpha beta' }]);
  assert.deepEqual(idx.search('zzz'), []);
  assert.throws(() => idx.search(''), TypeError);
  assert.throws(() => buildLexicalIndex('nope'), TypeError);
  assert.throws(() => buildLexicalIndex([{ id: '', text: 'x' }]), TypeError);
});

test('apply registers prefixed prompt section and context', () => {
  const ctx = createProbeCtx();
  const svc = apply(ctx, {});
  assert.equal(ctx.sections.length, 1);
  assert.equal(ctx.sections[0].name, 'miraContextMemory.session');
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, 'miraContextMemory.history');
  assert.ok(ctx.provided.has(SERVICE_KEY));
  svc.appendToolResult('LabRequest', { wbc: 1 });
  assert.match(ctx.contexts[0].text(), /tool:LabRequest/);
  assert.match(ctx.sections[0].text(), /工具结果数: 1/);
});

test('installed service exposes knowledge boundary and lexical search', () => {
  const ctx = createProbeCtx();
  const svc = apply(ctx, {});
  assert.equal(ctx.provided.get(SERVICE_KEY), svc);

  for (const factory of ['boundedKnowledge', 'createBoundedKnowledge', 'knowledge']) {
    const knowledge = svc[factory]('cough: 8 weeks\nfever: 99.8 F\ndiagnosis: hidden diagnosis\ntreatment: hidden treatment\nimpression: hidden impression');
    assert.deepEqual(knowledge.knownKeys(), ['cough', 'fever']);
    assert.equal(knowledge.answer('How long have you had the cough?').grounded, true);
    const refused = knowledge.answer('What is the final diagnosis?');
    assert.equal(refused.grounded, false);
    assert.equal(refused.answer, '我不知道。');
  }

  for (const factory of ['buildLexicalIndex', 'lexicalIndex', 'searchIndex', 'procedureSearch']) {
    const index = svc[factory]([
      { id: '4701', text: 'Laparoscopic appendectomy' },
      { id: '5123', text: 'Laparoscopic cholecystectomy' },
    ]);
    const hits = index.search('laparoscopic appendectomy');
    assert.equal(hits[0].id, '4701');
    assert.ok(Number.isFinite(hits[0].score));
    assert.deepEqual(index.search('zzzz nonexistent procedure'), []);
  }

  // 拒绝非法工具结果，并且拒绝后上下文不被污染。
  const before = svc.assembleContext();
  assert.throws(() => svc.appendToolResult('LabRequest', null), TypeError);
  assert.throws(() => svc.appendMessage('', 'x'), TypeError);
  assert.throws(() => svc.appendMessage('user', '   '), TypeError);
  assert.equal(svc.assembleContext(), before);
});

/**
 * 原生契约走查：在已安装 Profile 中必须通过真实服务与真实 systemPrompt 观测，
 * 绝不能在这里再次 apply（会重复注册同名 prompt 条目）。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt service is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'reflect.get is required');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `installed service ${SERVICE_KEY} must be reachable`);
  for (const method of ['appendMessage', 'appendToolResult', 'assembleContext']) {
    assert.equal(typeof service[method], 'function', `service is missing ${method}`);
  }
  for (const factory of ['createBoundedKnowledge', 'buildLexicalIndex']) {
    assert.equal(typeof service[factory], 'function', `service must expose ${factory} at runtime`);
  }

  const before = await ctx.systemPrompt.assemble({});
  const sectionsBefore = prefixed(before.sections, ENTRY_PREFIX);
  const contextsBefore = prefixed(before.contexts, ENTRY_PREFIX);
  assert.ok(sectionsBefore.length >= 1, `plugin must register a ${ENTRY_PREFIX} prompt section`);
  assert.ok(contextsBefore.length >= 1, `plugin must register a ${ENTRY_PREFIX} prompt context`);
  for (const entry of [...sectionsBefore, ...contextsBefore]) {
    assert.equal(typeof entry.text, 'string', `assembled ${entry.name} text must be a string`);
  }
  const sectionTextBefore = sectionsBefore.map((entry) => entry.text).join('\n');
  const baseStats = typeof service.stats === 'function' ? service.stats() : undefined;

  const message = service.appendMessage('user', 'runtime-check-user-message');
  const lab = service.appendToolResult('LabRequest', { marker: 'RUNTIME-CHECK-WBC', wbc: 9.9, unit: 'K/uL' });
  const imaging = service.appendToolResult('RadiologyRequest', 'RUNTIME-CHECK-CT: no effusion');
  assert.ok(Number.isInteger(message.seq) && Number.isInteger(lab.seq) && Number.isInteger(imaging.seq), 'append* must return seq');
  assert.equal(lab.seq, message.seq + 1, 'tool results must follow append order');
  assert.equal(imaging.seq, lab.seq + 1, 'tool results must follow append order');

  const contextText = service.assembleContext();
  assert.equal(service.assembleContext(), contextText, 'assembleContext must be deterministic');
  const lines = contextText.split('\n');
  const userLine = lines.find((line) => line.includes('runtime-check-user-message'));
  const labLine = lines.find((line) => line.includes('RUNTIME-CHECK-WBC'));
  const imagingLine = lines.find((line) => line.includes('RUNTIME-CHECK-CT'));
  assert.ok(userLine && labLine && imagingLine, 'all appended entries must enter the assembled context');
  assert.match(labLine, /^\[\d+\]/, 'context blocks must be numbered');
  assert.ok(labLine.includes(String(lab.seq)), 'block number must match the append seq');
  assert.ok(labLine.includes('LabRequest'), 'context block must keep the tool name');
  assert.ok(labLine.includes('9.9'), 'structured tool result must be serialized');
  assert.ok(contextText.indexOf(userLine) < contextText.indexOf(labLine), 'order must match append order');
  assert.ok(contextText.indexOf(labLine) < contextText.indexOf(imagingLine), 'order must match append order');

  const after = await ctx.systemPrompt.assemble({});
  const sectionsAfter = prefixed(after.sections, ENTRY_PREFIX);
  const contextsAfter = prefixed(after.contexts, ENTRY_PREFIX);
  const sectionTextAfter = sectionsAfter.map((entry) => entry.text).join('\n');
  assert.notEqual(sectionTextAfter, sectionTextBefore, 'state change must be visible in the prompt section');
  assert.ok(contextsAfter.some((entry) => entry.text.includes('RUNTIME-CHECK-WBC')), 'tool result must reach the prompt context');
  if (baseStats && typeof service.stats === 'function') {
    const stats = service.stats();
    assert.equal(stats.entries, baseStats.entries + 3, 'entry count must reflect three appends');
    assert.equal(stats.toolCount, baseStats.toolCount + 2, 'tool count must reflect two tool results');
    assert.ok(sectionTextAfter.includes(String(stats.entries)), 'prompt section must expose the real entry count');
    assert.ok(sectionTextAfter.includes(String(stats.toolCount)), 'prompt section must expose the real tool count');
  }

  assert.throws(() => service.appendMessage('', 'x'), TypeError);
  assert.throws(() => service.appendMessage('user', '   '), TypeError);
  assert.throws(() => service.appendToolResult('LabRequest', null), TypeError);
  assert.throws(() => service.appendToolResult('  ', { a: 1 }), TypeError);
  assert.equal(service.assembleContext(), contextText, 'rejected input must not pollute the context');

  const knowledge = service.createBoundedKnowledge(
    'cough: 6 days\nfever: 101.2 F\ndiagnosis: hidden final diagnosis\ntreatment: hidden treatment plan\nimpression: hidden imaging impression',
  );
  assert.deepEqual([...knowledge.knownKeys()].sort(), ['cough', 'fever']);
  const recorded = knowledge.answer('How long have you had the cough?');
  assert.equal(recorded.grounded, true);
  assert.ok(recorded.answer.includes('6 days'));
  for (const question of [
    'What is the final diagnosis?',
    'Which treatment was given?',
    'What was the imaging impression?',
    'Does the patient own a pet?',
  ]) {
    const refused = knowledge.answer(question);
    assert.equal(refused.grounded, false, `unrecorded information must be refused: ${question}`);
    assert.equal(refused.answer, '我不知道。');
  }

  const index = service.buildLexicalIndex([
    { id: '4701', text: 'Laparoscopic appendectomy' },
    { id: '5123', text: 'Laparoscopic cholecystectomy' },
    { id: '3897', text: 'Venous catheterization with guidance' },
  ]);
  const hits = index.search('laparoscopic appendectomy');
  assert.ok(Array.isArray(hits) && hits.length >= 2, 'natural-language query must return candidates');
  assert.equal(hits[0].id, '4701', 'most relevant entry must rank first');
  assert.ok(Number.isFinite(hits[0].score) && hits[0].score >= hits[1].score, 'candidates must be ranked by finite score');
  assert.deepEqual(index.search('zzzz nonexistent procedure'), [], 'no match must return an empty list');
}