// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSemanticStore, querySemantic,
  createEpisodicLog, appendEpisodic, isForbiddenRepeat, activeEpisodic,
  createWorkingTranscript, pushWorking, renderWorking,
  buildDossierRefs, apply, name, inject,
} from './index.mjs';

const SERVICE = 'circuitatlasMemoryService';

test('semantic store rejects bad key', () => {
  assert.throws(() => createSemanticStore([{ value: 1 }]), TypeError);
});

test('semantic query filters by tag and applies mask', () => {
  const s = createSemanticStore([
    { key: 'a', value: 1, tags: ['x'] },
    { key: 'b', value: 2, tags: ['x', 'y'] },
    { key: 'c', value: 3, tags: ['y'] },
  ]);
  const r = querySemantic(s, { tags: ['x'], mask: (e) => e.key === 'b' });
  assert.deepEqual(r.results.map((e) => e.key), ['a']);
  assert.deepEqual(r.maskedKeys, ['b']);
  assert.equal(r.maskApplied, true);
  assert.equal(querySemantic(s, { tags: ['x'] }).maskApplied, false);
});

test('semantic query looks up by key and ignores the mask for unmatched selectors', () => {
  const s = createSemanticStore([
    { key: 'atlas:ATP1A3', value: { dossier: 'ATP1A3 potentiator', leak: 'ALPHA-LEAK' }, tags: ['gene'] },
    { key: 'atlas:SCN1A', value: { dossier: 'SCN1A blocker', leak: 'BETA-LEAK' }, tags: ['gene'] },
  ]);
  const byKey = querySemantic(s, { key: 'atlas:SCN1A' });
  assert.deepEqual(byKey.results.map((e) => e.key), ['atlas:SCN1A']);
  assert.deepEqual(byKey.maskedKeys, []);
  assert.deepEqual(querySemantic(s, { key: 'atlas:missing' }).results, []);

  let calls = 0;
  const masked = querySemantic(s, { tags: ['gene'], mask: (e) => { calls += 1; return e.key === 'atlas:SCN1A'; } });
  assert.deepEqual(masked.results.map((e) => e.key), ['atlas:ATP1A3']);
  assert.deepEqual(masked.maskedKeys, ['atlas:SCN1A']);
  assert.equal(calls, 2, 'the mask predicate must run once per selected entry only');
  assert.equal(JSON.stringify(masked).includes('BETA-LEAK'), false, 'masked values must not leak');

  const scoped = querySemantic(s, { key: 'atlas:ATP1A3', mask: () => true });
  assert.deepEqual(scoped.maskedKeys, ['atlas:ATP1A3']);
  assert.deepEqual(scoped.results, []);
});

test('semantic query results cannot mutate the read-only store', () => {
  const s = createSemanticStore([{ key: 'k', value: { nested: { v: 1 } }, tags: ['t'] }]);
  const first = querySemantic(s, { tags: ['t'] });
  try {
    first.results[0].value = { nested: { v: 999 } };
  } catch {
    /* frozen results are acceptable */
  }
  const second = querySemantic(s, { tags: ['t'] });
  assert.deepEqual(second.results[0].value, { nested: { v: 1 } });
});

test('episodic append links supersedes and keeps old entry', () => {
  const log = createEpisodicLog();
  const a = appendEpisodic(log, { id: 'e1', kind: 'hyp', payload: { t: 1 } });
  const b = appendEpisodic(log, { id: 'e2', kind: 'hyp', payload: { t: 2 }, supersedes: 'e1' });
  assert.equal(log.entries.length, 2);
  assert.equal(log.byId.get('e1').id, a.id);
  assert.deepEqual(activeEpisodic(log).map((e) => e.id), ['e2']);
  assert.equal(b.supersedes, 'e1');
  assert.deepEqual(log.byId.get('e1').payload, { t: 1 }, 'superseded payload stays readable for audit');
});

test('episodic rejects duplicate id and missing supersedes', () => {
  const log = createEpisodicLog();
  appendEpisodic(log, { id: 'x', kind: 'k' });
  assert.throws(() => appendEpisodic(log, { id: 'x', kind: 'k' }), /duplicate/);
  assert.throws(() => appendEpisodic(log, { id: 'y', kind: 'k', supersedes: 'nope' }), /not found/);
});

test('rejected entries become forbidden repeats with full-payload signatures', () => {
  const log = createEpisodicLog();
  appendEpisodic(log, { id: 'r1', kind: 'target', payload: { g: 'X' }, rejected: true });
  const hit = isForbiddenRepeat(log, 'target', { g: 'X' });
  assert.equal(hit.forbidden, true);
  assert.deepEqual(hit.priorIds, ['r1']);
  assert.equal(isForbiddenRepeat(log, 'target', { g: 'Y' }).forbidden, false);
  assert.equal(isForbiddenRepeat(log, 'other', { g: 'X' }).forbidden, false, 'record kinds must not collide');

  const nested = createEpisodicLog();
  appendEpisodic(nested, {
    id: 'r2',
    kind: 'target',
    payload: { target: { gene: 'ATP1A3' }, reason: 'no directional evidence' },
    rejected: true,
  });
  assert.equal(
    isForbiddenRepeat(nested, 'target', { reason: 'no directional evidence', target: { gene: 'ATP1A3' } }).forbidden,
    true,
    'top-level key order must not defeat detection',
  );
  assert.equal(
    isForbiddenRepeat(nested, 'target', { target: { gene: 'SCN1A' }, reason: 'no directional evidence' }).forbidden,
    false,
    'a different nested value is a different payload',
  );
  assert.equal(
    isForbiddenRepeat(nested, 'target', { target: { gene: 'ATP1A3', extra: 1 }, reason: 'no directional evidence' }).forbidden,
    false,
    'extra nested keys are a different payload',
  );
});

test('working transcript folds one oldest item per push beyond capacity', () => {
  const t = createWorkingTranscript(2);
  pushWorking(t, 'a'); pushWorking(t, 'b'); pushWorking(t, 'c');
  assert.deepEqual(t.items, ['b', 'c']);
  assert.equal(t.foldCount, 1);
  assert.match(renderWorking(t), /folded 1/);
  pushWorking(t, 'd');
  assert.deepEqual(t.items, ['c', 'd']);
  assert.equal(t.foldCount, 2);
});

test('working transcript rejects bad capacity', () => {
  assert.throws(() => createWorkingTranscript(0), TypeError);
  assert.throws(() => createWorkingTranscript(1.5), TypeError);
});

test('dossier refs summarize layers', () => {
  const t = createWorkingTranscript(1);
  pushWorking(t, 'x'); pushWorking(t, 'y');
  const refs = buildDossierRefs({ semantic: [{ key: 'k1' }], episodic: [{ id: 'e1' }], working: t });
  assert.deepEqual(refs.semanticKeys, ['k1']);
  assert.deepEqual(refs.episodicIds, ['e1']);
  assert.equal(refs.workingFolded, 1);
  assert.equal(refs.workingActive, 1);
});

test('plugin metadata', () => {
  assert.equal(name, 'circuitatlas-layered-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

/**
 * Real-host behavior check: runs against the installed plugin context, never a fake ctx.
 * It is deliberately read-only so it cannot disturb the shared working transcript or
 * episodic view that other checks derive their expectations from.
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH host context');
  if (role !== undefined) assert.equal(role, 'contextMemory');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `${SERVICE} must be provided through ctx.provide`);
  for (const method of ['querySemantic', 'appendEpisodic', 'isForbiddenRepeat', 'activeEpisodic', 'pushWorking', 'renderWorking', 'dossierRefs']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be a real service method`);
  }
  assert.equal(typeof service.getEpisodic, 'function', 'the episodic layer must expose an audit accessor');
  assert.equal(typeof ctx.agents?.create, 'function', 'the native AgentFactory must stay available');

  const byKey = service.querySemantic({ key: 'circuitatlas:absent-key' });
  assert.deepEqual(byKey.results, [], 'unknown keys return no results');
  assert.equal(byKey.maskApplied, false);

  const assembled = await ctx.systemPrompt.assemble({});
  const context = (assembled.contexts ?? []).find((entry) => entry.name === 'circuitatlasMemoryWorkingTranscript');
  assert.ok(context, 'the working transcript must be registered as a systemPrompt context');
  assert.equal(typeof context.text, 'string');
  const rendered = service.renderWorking();
  const expected = rendered.length > 0 ? `Working transcript:\n${rendered}` : 'Working transcript: (empty)';
  assert.equal(context.text, expected, 'assembly must read the live transcript state');

  const refs = service.dossierRefs();
  assert.equal(refs.workingFolded, /folded (\d+)/.exec(context.text) ? Number(/folded (\d+)/.exec(context.text)[1]) : 0);
  assert.equal(refs.workingActive, rendered.length === 0 ? 0 : rendered.split('\n').filter((line) => !/^\[folded \d+/.test(line)).length);
  assert.ok(Array.isArray(refs.semanticKeys) && Array.isArray(refs.episodicIds));
}