// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeConfig,
  validateConfigPatch,
  validateEvent,
  dedupRecord,
  renderContext,
  sessionKeyFrom
} from './index.mjs';

function collectText(value) {
  const parts = [];
  const seen = new Set();
  function visit(item) {
    if (typeof item === 'string') {
      parts.push(item);
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    for (const key of Object.keys(item)) visit(item[key]);
  }
  visit(value);
  return parts.join('\n');
}

test('exports-contract', () => {
  assert.equal(name, 'event-memory-dedup-read');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
});

test('positive', () => {
  const config = { enabled: true, dedup: true, k: 2, dedupScope: 'full' };
  const e1 = { content: 'abstract-alpha', timestamp: '2020-01-01T00:00:00Z' };
  const e2 = { content: 'abstract-beta', timestamp: '2020-01-02T00:00:00Z' };
  const e3 = { content: 'abstract-gamma', timestamp: '2020-01-03T00:00:00Z' };
  const first = dedupRecord([], [e1, e2], config);
  assert.equal(first.ok, true);
  assert.deepEqual(first.recorded, [e1, e2]);
  assert.deepEqual(first.skipped, []);
  assert.deepEqual(first.memory, [e1, e2]);
  const firstText = renderContext({ events: first.memory, summary: null, phase: 'worker', config: config });
  assert.ok(firstText.includes('abstract-alpha'));
  assert.ok(firstText.includes('abstract-beta'));
  assert.ok(firstText.includes('Deduplication instruction'));
  const second = dedupRecord(first.memory, [e2, e3], config);
  assert.equal(second.ok, true);
  assert.deepEqual(second.recorded, [e3]);
  assert.deepEqual(second.skipped, [e2]);
  assert.deepEqual(second.memory, [e1, e2, e3]);
  const secondText = renderContext({ events: second.memory, summary: null, phase: 'worker', config: config });
  assert.ok(secondText.includes('abstract-beta'));
  assert.ok(secondText.includes('abstract-gamma'));
  assert.equal(secondText.includes('abstract-alpha'), false);
  assert.ok(secondText.includes('Deduplication instruction'));
  const summary = 'synthetic cumulative summary S_C for positive check';
  const finalText = renderContext({ events: second.memory, summary: summary, phase: 'final', config: config });
  assert.ok(finalText.includes('abstract-alpha'));
  assert.ok(finalText.includes('abstract-beta'));
  assert.ok(finalText.includes('abstract-gamma'));
  assert.ok(finalText.includes(summary));
  assert.ok(finalText.includes('final context'));
  assert.equal(finalText.includes('Deduplication instruction'), false);
});

test('negative', () => {
  const config = { enabled: false, dedup: true, k: 2, dedupScope: 'full' };
  const e1 = { content: 'abstract-alpha', timestamp: '2020-01-01T00:00:00Z' };
  const result = dedupRecord([], [e1, e1], config);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'disabled');
  assert.deepEqual(result.recorded, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.memory, []);
  const summary = 'synthetic cumulative summary S_C for negative check';
  const stepText = renderContext({ events: result.memory, summary: null, phase: 'worker', config: config });
  assert.equal(stepText, '');
  const finalText = renderContext({ events: result.memory, summary: summary, phase: 'final', config: config });
  assert.equal(finalText, '');
});

test('dedup-rule-off-appends-duplicates', () => {
  const config = { enabled: true, dedup: false, k: 2, dedupScope: null };
  const a = { content: 'event-a', timestamp: 't-a' };
  const b = { content: 'event-b', timestamp: 't-b' };
  const first = dedupRecord([], [a, b], config);
  assert.equal(first.ok, true);
  const second = dedupRecord(first.memory, [a], config);
  assert.equal(second.ok, true);
  assert.deepEqual(second.recorded, [a]);
  assert.deepEqual(second.skipped, []);
  assert.deepEqual(second.memory, [a, b, a]);
  const text = renderContext({ events: second.memory, summary: null, phase: 'worker', config: config });
  assert.ok(text.includes('Deduplication rule is disabled'));
});

test('scope-window-and-missing-config', () => {
  const a = { content: 'event-a', timestamp: 't-a' };
  const b = { content: 'event-b', timestamp: 't-b' };
  const c = { content: 'event-c', timestamp: 't-c' };
  const d = { content: 'event-d', timestamp: 't-d' };
  const missingScope = dedupRecord([], [a], { enabled: true, dedup: true, k: 2, dedupScope: null });
  assert.equal(missingScope.ok, false);
  assert.equal(missingScope.reason, 'missing-config');
  assert.deepEqual(missingScope.missing, ['dedupScope']);
  const missingK = dedupRecord([], [a], { enabled: true, dedup: true, k: null, dedupScope: 'window' });
  assert.equal(missingK.ok, false);
  assert.deepEqual(missingK.missing, ['k']);
  const windowCfg = { enabled: true, dedup: true, k: 2, dedupScope: 'window' };
  const result = dedupRecord([a, b, c], [a, c, d], windowCfg);
  assert.equal(result.ok, true);
  assert.deepEqual(result.recorded, [a, d]);
  assert.deepEqual(result.skipped, [c]);
  assert.deepEqual(result.memory, [a, b, c, a, d]);
  const fullCfg = { enabled: true, dedup: true, k: null, dedupScope: 'full' };
  const full = dedupRecord([a], [a], fullCfg);
  assert.equal(full.ok, true);
  assert.deepEqual(full.skipped, [a]);
  const errorText = renderContext({ events: full.memory, summary: null, phase: 'worker', config: fullCfg });
  assert.ok(errorText.includes('Configuration missing or invalid: k.'));
  assert.equal(errorText.includes('event-a'), false);
});

test('event-and-config-validation', () => {
  assert.equal(validateEvent({ content: 'abstract-event', timestamp: 0 }).ok, true);
  assert.equal(validateEvent({ content: 'abstract-event', timestamp: '2020-01-01' }).ok, true);
  assert.equal(validateEvent({ content: '', timestamp: 't' }).ok, false);
  assert.equal(validateEvent({ content: 'abstract-event', timestamp: NaN }).ok, false);
  assert.equal(validateEvent({ content: 'abstract-event', timestamp: true }).ok, false);
  assert.equal(validateEvent(null).ok, false);
  const good = validateConfigPatch({ enabled: false, dedup: false, k: 2, dedupScope: 'window' });
  assert.equal(good.ok, true);
  assert.deepEqual(good.patch, { enabled: false, dedup: false, k: 2, dedupScope: 'window' });
  assert.equal(validateConfigPatch({ k: 0 }).ok, false);
  assert.equal(validateConfigPatch({ k: 1.5 }).ok, false);
  assert.equal(validateConfigPatch({ dedupScope: 'recent' }).ok, false);
  assert.equal(validateConfigPatch(null).ok, false);
  const defaults = normalizeConfig({});
  assert.deepEqual(defaults, { enabled: true, dedup: true, k: null, dedupScope: null });
  const clean = normalizeConfig({ enabled: false, k: -3, dedupScope: 'bad' });
  assert.deepEqual(clean, { enabled: false, dedup: true, k: null, dedupScope: null });
});

test('session-key-isolation', () => {
  assert.equal(sessionKeyFrom({ agent: { session: { id: 's-one' } } }), 'session:s-one');
  assert.equal(sessionKeyFrom({ session: { id: 's-two' } }), 'session:s-two');
  assert.equal(sessionKeyFrom({ sessionId: 's-three' }), 'session:s-three');
  assert.equal(sessionKeyFrom({}), 'default');
  assert.equal(sessionKeyFrom(null), 'default');
});

export async function runtimeCheck(ctx, assert) {
  async function call(args) {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: id, name: 'eventMemoryDedupRead', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(function (r) { return r.callId === id; });
    assert.ok(hit, 'tool result should exist for ' + id);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const tag = globalThis.crypto.randomUUID();
  const alpha = { content: 'abstract-alpha-' + tag, timestamp: '2020-02-01T00:00:00Z' };
  const beta = { content: 'abstract-beta-' + tag, timestamp: '2020-02-02T00:00:00Z' };
  const gamma = { content: 'abstract-gamma-' + tag, timestamp: '2020-02-03T00:00:00Z' };
  const summary = 'synthetic cumulative summary S_C ' + tag;

  const setup = await call({ action: 'configure', enabled: true, dedup: true, k: 2, dedupScope: 'full' });
  assert.equal(setup.ok, true, 'configure should succeed');
  const reset = await call({ action: 'reset' });
  assert.equal(reset.ok, true, 'reset should succeed');
  assert.equal(reset.memory.length, 0, 'reset should clear memory');

  const rec1 = await call({ action: 'record', events: [alpha, beta] });
  assert.equal(rec1.ok, true, 'first record should succeed');
  assert.equal(rec1.recorded.length, 2, 'two new events should be recorded');
  assert.equal(rec1.skipped.length, 0, 'no candidates should be skipped');
  assert.equal(rec1.memory.length, 2, 'memory should hold two events');
  assert.equal(rec1.recorded[0].timestamp, alpha.timestamp, 'original timestamp should be preserved');
  const assembled1 = await ctx.systemPrompt.assemble({});
  const text1 = collectText(assembled1);
  assert.ok(text1.includes('[eventMemoryDedupRead step context]'), 'step context marker should be injected');
  assert.ok(text1.includes(alpha.content), 'alpha should appear in the recent window');
  assert.ok(text1.includes(beta.content), 'beta should appear in the recent window');
  assert.ok(text1.includes('Deduplication instruction'), 'dedup instruction should be injected');

  const rec2 = await call({ action: 'record', events: [beta, gamma] });
  assert.equal(rec2.ok, true, 'second record should succeed');
  assert.equal(rec2.recorded.length, 1, 'only gamma should be new');
  assert.equal(rec2.recorded[0].content, gamma.content, 'gamma should be recorded');
  assert.equal(rec2.skipped.length, 1, 'beta should be skipped as duplicate');
  assert.equal(rec2.skipped[0].content, beta.content, 'beta should be the skipped candidate');
  assert.equal(rec2.memory.length, 3, 'memory should hold three events');
  const assembled2 = await ctx.systemPrompt.assemble({});
  const text2 = collectText(assembled2);
  assert.ok(text2.includes(beta.content), 'beta should remain in the k=2 window');
  assert.ok(text2.includes(gamma.content), 'gamma should enter the k=2 window');
  assert.equal(text2.includes(alpha.content), false, 'alpha should leave the k=2 window');
  assert.ok(text2.includes('Deduplication instruction'), 'dedup instruction should still be injected');

  const fin = await call({ action: 'finalize', summary: summary });
  assert.equal(fin.ok, true, 'finalize should succeed');
  assert.equal(fin.phase, 'final', 'phase should be final');
  assert.equal(fin.memory.length, 3, 'finalize should not change memory');
  const assembled3 = await ctx.systemPrompt.assemble({});
  const text3 = collectText(assembled3);
  assert.ok(text3.includes('[eventMemoryDedupRead final context]'), 'final context marker should be injected');
  assert.ok(text3.includes(alpha.content), 'full memory alpha should be injected in final context');
  assert.ok(text3.includes(beta.content), 'full memory beta should be injected in final context');
  assert.ok(text3.includes(gamma.content), 'full memory gamma should be injected in final context');
  assert.ok(text3.includes(summary), 'cumulative summary S_C should be injected in final context');
  assert.equal(text3.includes('Deduplication instruction'), false, 'final context should not carry step dedup instruction');

  await call({ action: 'configure', enabled: true, dedup: true, k: 2, dedupScope: 'full' });
  await call({ action: 'reset' });
  await call({ action: 'configure', enabled: false });
  const disabledRec = await call({ action: 'record', events: [alpha, alpha] });
  assert.equal(disabledRec.ok, false, 'record should be inactive when disabled');
  assert.equal(disabledRec.reason, 'disabled', 'record should report disabled');
  assert.equal(disabledRec.recorded.length, 0, 'disabled record should not add events');
  assert.equal(disabledRec.memory.length, 0, 'disabled record should not change M');
  const disabledFinal = await call({ action: 'finalize', summary: summary });
  assert.equal(disabledFinal.ok, false, 'finalize should be inactive when disabled');
  assert.equal(disabledFinal.reason, 'disabled', 'finalize should report disabled');
  const assembledOff = await ctx.systemPrompt.assemble({});
  const textOff = collectText(assembledOff);
  assert.equal(textOff.includes('[eventMemoryDedupRead'), false, 'no plugin prompt section should be injected when disabled');
  assert.equal(textOff.includes('Deduplication instruction'), false, 'no dedup instruction should be injected when disabled');
  assert.equal(textOff.includes(alpha.content), false, 'no memory event should be injected when disabled');
  assert.equal(textOff.includes(summary), false, 'no S_C should be injected when disabled');
  const inspected = await call({ action: 'configure', enabled: true });
  assert.equal(inspected.memory.length, 0, 'disabled operations must not update M');

  await call({ action: 'configure', enabled: true, dedup: false, k: 2, dedupScope: 'full' });
  await call({ action: 'reset' });
  const append1 = await call({ action: 'record', events: [alpha] });
  const append2 = await call({ action: 'record', events: [alpha] });
  assert.equal(append1.ok, true, 'record with dedup off should succeed');
  assert.equal(append2.ok, true, 'duplicate record with dedup off should succeed');
  assert.equal(append2.recorded.length, 1, 'duplicate should be appended when dedup is off');
  assert.equal(append2.skipped.length, 0, 'nothing should be skipped when dedup is off');
  assert.equal(append2.memory.length, 2, 'memory should contain the duplicate when dedup is off');

  await call({ action: 'configure', enabled: true, dedup: true });
  await call({ action: 'reset' });
}