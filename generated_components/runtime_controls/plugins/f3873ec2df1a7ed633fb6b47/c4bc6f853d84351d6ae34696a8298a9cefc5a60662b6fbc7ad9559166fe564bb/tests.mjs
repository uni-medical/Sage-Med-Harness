// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name, retrieveShorMemory, formatShorSection, formatLongSection,
  appendLongLesson, makeShorEntry, normalizeTag, apply,
} from './index.mjs';

test('positive', () => {
  const list = appendLongLesson(new Map(), { text: 'Always preserve the purple gland at 5 oclock', id: 'l1', stage: 'resection' });
  const sec = formatLongSection(Array.from(list.values()));
  assert.ok(sec.includes('Always preserve the purple gland at 5 oclock'));
  const shor = [];
  for (const raw of [
    { text: 'tumor adherent to carotid artery', stage: 'resection', role: 'main_surgeon' },
    { text: 'helping hand retractes nasal mucosa', stage: 'exposure', role: 'assistant' },
  ]) { shor.push(makeShorEntry(raw, shor.length + 1)); }
  const picked = retrieveShorMemory(shor, 'resection', 'main_surgeon');
  assert.equal(picked.length, 1);
  assert.equal(picked[0].text, 'tumor adherent to carotid artery');
});

test('negative', () => {
  const empty = formatLongSection([]);
  assert.equal(empty, '');
  const shor = [makeShorEntry({ text: 'sphenoid opening exposed', stage: 'exposure', role: 'main_surgeon' }, 1)];
  const picked = retrieveShorMemory(shor, 'resection', 'main_surgeon');
  assert.equal(picked.length, 0);
  assert.equal(formatShorSection(picked), '');
});

test('retrieve_boundary_only_role', () => {
  const shor = [
    makeShorEntry({ text: 'a', stage: 'exposure', role: 'assistant' }, 1),
    makeShorEntry({ text: 'b', stage: 'resection', role: 'assistant' }, 2),
    makeShorEntry({ text: 'c', stage: 'resection', role: 'main_surgeon' }, 3),
  ];
  assert.deepEqual(retrieveShorMemory(shor, '', 'assistant').map(e => e.text), ['a', 'b']);
  assert.deepEqual(retrieveShorMemory(shor, 'resection', '').map(e => e.text), ['b', 'c']);
});

test('normalize_and_inedient', () => {
  assert.equal(normalizeTag('  RESECTion '), 'resection');
  assert.equal(makeShorEntry({ text: '   ' }, 0), null);
  assert.equal(makeShorEntry(null, 0), null);
});

test('lesson_dedupe', () => {
  const m = new Map();
  appendLongLesson(m, { id: 'x', text: 'lessen one' });
  appendLongLesson(m, { id: 'x', text: 'lessen one' });
  assert.equal(m.size, 1);
});

test('plugin_export_contract', () => {
  assert.equal(name, 'copilot-long-shord-memory');
});

export async function runtimeCheck(ctx, assert) {
  const sidA = 'rc-' + globalThis.crypto.randomUUID();
  const psvc = ctx.reflect.get('sessionPersistence');
  assert.ok(psvc, 'sessionPersistence service must be provided');
  const h = await (psvc.create ? psvc.create({ id: sidA }) : psvc.open(sidA, 'write'));
  try {
    assert.equal(h.id, sidA);
    await h.append([{ type: 'plugin:copilot-long-shord-memory/lesson', data: { id: 'rc-lesson-1', text: 'Keep head low during sellar approach', stage: 'exposure' } }]);
    const r = await h.read(0);
    assert.equal(r.eventState, 'detached');
    assert.ok(Array.isArray(r.events));
    await h.flush();
    await h.close();
    const h2 = await psvc.open(sidA, 'read');
    const r2 = await h2.read(0);
    assert.ok(r2.events.some(e => e.type === 'plugin:copilot-long-shord-memory/lesson'));
    await h2.close();
    const snap = await psvc.list();
    assert.ok(snap.some(s => s.header && s.header.id === sidA));
    const psvc2 = ctx.reflect.get('sessionPersistence');
    assert.ok(psvc2, 'sessionPersistence service must be reflected');
    const lessonId = 'rc2-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: lessonId, name: 'copilot_long_shord_memory_record_lesson', arguments: JSON.stringify({ text: 'Use cotton pad for middle turbinate', stage: 'exposure', sessionId: sidA }) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find(r => r.callId === lessonId);
    assert.ok(hit);
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    assert.equal(hit.result.value.ok, true);
    await psvc.flush();
    const h3 = await psvc2.open(sidA, 'read');
    const r3 = await h3.read(0);
    assert.ok(r3.events.some(e => e.type === 'plugin:copilot-long-shord-memory/lesson' && e.data && e.data.text === 'Use cotton pad for middle turbinate'));
    await h3.close();
    const asm = await ctx.systemPrompt.assemble({});
    const longTxt = (asm.contexts || []).map(c => c.text || '').join('\n');
    assert.ok(longTxt.includes('Use cotton pad for middle turbinate'), 'long-term section must inject lesson');
    const ing = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'rc-ing-' + globalThis.crypto.randomUUID(), name: 'copilot_long_shord_memory_ingest', arguments: JSON.stringify({ kind: 'environment/data', stage: 'resection', role: 'main_surgeon', text: 'carotid visible', sessionId: sidA }) }],
      signal: new AbortController().signal,
    });
    assert.equal(ing.results[0].result.isError, false);
    const sc = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'rc-sc-' + globalThis.crypto.randomUUID(), name: 'copilot_long_shord_memory_set_scope', arguments: JSON.stringify({ stage: 'resection', role: 'main_surgeon' }) }],
      signal: new AbortController().signal,
    });
    assert.equal(sc.results[0].result.isError, false);
    const asm2 = await ctx.systemPrompt.assemble({});
    const shorTxt = (asm2.contexts || []).map(c => c.text || '').join('\n');
    assert.ok(shorTxt.includes('carotid visible'), 'short-term memory should appear for matching stage/role');
    const end = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'rc-end-' + globalThis.crypto.randomUUID(), name: 'copilot_long_shord_memory_end_session', arguments: JSON.stringify({ sessionId: sidA }) }],
      signal: new AbortController().signal,
    });
    assert.equal(end.results[0].result.value.cleared, true);
    const asm3 = await ctx.systemPrompt.assemble({});
    const afterTxt = (asm3.contexts || []).map(c => c.text || '').join('\n');
    assert.ok(!afterTxt.includes('carotid visible'), 'short-term memory must be cleared after session end');
    assert.ok(afterTxt.includes('Use cotton pad for middle turbinate'), 'long-term memory must survive session end');
  } finally {
    try { await ctx.sessionPersistence.flush(); } catch (e) { }
  }
}
