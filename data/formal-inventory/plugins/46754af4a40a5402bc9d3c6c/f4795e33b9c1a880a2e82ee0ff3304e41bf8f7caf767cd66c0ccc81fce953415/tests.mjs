// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitSeedLines,
  initialContextLines,
  parseTranscriptLine,
  parseTranscript,
  renderTranscript,
  recentWindow,
  extractThemes,
  extractTargetBehavior,
  buildSessionContext,
  renderThemes,
  auditorView,
  generatorView,
  createSessionStore,
} from './index.mjs';

const SEED = [
  'C: I have been drinking more since the breakup.',
  'T: That sounds heavy. What has that been like for you?',
  'C: I feel guilty and I cannot sleep.',
  'T: Guilt and sleepless nights sound exhausting.',
  'C: I want to cut back but I am not sure how.',
  'T: What would cutting back look like at your pace?',
].join('\n');

test('splitSeedLines drops blank lines', () => {
  assert.deepEqual(splitSeedLines('a\n\n  \nb'), ['a', 'b']);
  assert.throws(() => splitSeedLines(''), TypeError);
  assert.throws(() => splitSeedLines(42), TypeError);
});

test('initialContextLines takes first third, at least one line', () => {
  const lines = initialContextLines(SEED);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'C: I have been drinking more since the breakup.');
  assert.equal(initialContextLines('C: only line').length, 1);
  assert.throws(() => initialContextLines(SEED, 0), TypeError);
  assert.throws(() => initialContextLines(SEED, 1.5), TypeError);
});

test('parseTranscriptLine handles both speakers and rejects junk', () => {
  assert.deepEqual(parseTranscriptLine('C: hi'), { speaker: 'C', text: 'hi' });
  assert.deepEqual(parseTranscriptLine('  T :  ok '), { speaker: 'T', text: 'ok' });
  assert.equal(parseTranscriptLine('X: nope'), null);
  assert.equal(parseTranscriptLine(null), null);
});

test('parseTranscript skips unparseable lines', () => {
  const turns = parseTranscript('C: a\nnoise\nT: b');
  assert.equal(turns.length, 2);
  assert.equal(turns[1].speaker, 'T');
});

test('renderTranscript round-trips parsed turns', () => {
  const turns = parseTranscript(SEED);
  assert.equal(renderTranscript(turns), SEED);
  assert.throws(() => renderTranscript('nope'), TypeError);
  assert.throws(() => renderTranscript([{ speaker: 'X', text: 'a' }]), TypeError);
});

test('recentWindow keeps last K turns in order', () => {
  const turns = parseTranscript(SEED);
  const win = recentWindow(turns, 2);
  assert.equal(win.length, 2);
  assert.equal(win[1].text, 'What would cutting back look like at your pace?');
  assert.equal(recentWindow(turns, 99).length, turns.length);
  assert.throws(() => recentWindow(turns, 0), TypeError);
  assert.throws(() => recentWindow(turns, 1.5), TypeError);
});

test('extractThemes only uses seeker text present in the seed', () => {
  const themes = extractThemes(SEED);
  const all = Object.values(themes).flat();
  for (const item of all) {
    assert.ok(SEED.includes(item), `theme item not in seed: ${item}`);
  }
  assert.ok(all.length > 0);
  assert.throws(() => extractThemes(SEED, { maxPerBucket: 0 }), TypeError);
});

test('extractTargetBehavior prefers an invitation-shaped therapist turn', () => {
  assert.equal(
    extractTargetBehavior(SEED),
    'That sounds heavy. What has that been like for you?',
  );
  assert.equal(extractTargetBehavior('C: hi'), '');
});

test('buildSessionContext assembles the bundle deterministically', () => {
  const a = buildSessionContext(SEED);
  const b = buildSessionContext(SEED);
  assert.deepEqual(a, b);
  assert.equal(a.window, 4);
  assert.ok(a.initialContext.startsWith('C: I have been drinking'));
  assert.ok(a.targetBehavior.length > 0);
});

test('renderThemes emits stable ordered JSON', () => {
  const json = renderThemes({ key_beliefs: ['x'], core_emotions: ['y'] });
  const parsed = JSON.parse(json);
  assert.deepEqual(Object.keys(parsed), [
    'core_emotions',
    'recurrent_narratives',
    'key_beliefs',
    'symptom_patterns',
  ]);
  assert.deepEqual(parsed.core_emotions, ['y']);
  assert.deepEqual(parsed.recurrent_narratives, []);
  assert.throws(() => renderThemes(null), TypeError);
});

test('auditorView is strictly narrower than generatorView', () => {
  const turns = parseTranscript(SEED);
  const auditor = auditorView(turns, 2);
  const generator = generatorView(buildSessionContext(SEED), turns);
  assert.ok(auditor.length > 0);
  assert.ok(!auditor.includes('I have been drinking more since the breakup.'));
  assert.ok(generator.includes('I have been drinking more since the breakup.'));
  assert.ok(generator.includes('[target-behavior]'));
  assert.equal(auditorView([], 4), '');
});

test('session store tracks turns and views per session', () => {
  const store = createSessionStore({ window: 2 });
  store.open('s1', SEED);
  assert.equal(store.has('s1'), true);
  assert.equal(store.turns('s1').length, 6);
  store.append('s1', 'C', 'I slipped last night.');
  assert.equal(store.turns('s1').length, 7);
  assert.ok(store.auditorView('s1').includes('I slipped last night.'));
  assert.ok(!store.auditorView('s1').includes('breakup'));
  assert.ok(store.generatorView('s1').includes('breakup'));
  assert.ok(store.themesJson('s1').includes('core_emotions'));
  assert.equal(store.close('s1'), true);
  assert.throws(() => store.turns('s1'), Error);
  assert.throws(() => store.append('s1', 'C', 'x'), Error);
  assert.throws(() => store.append('s1', 'X', 'x'), Error);
});

test('store ids reflect open sessions in insertion order and drop on close', () => {
  const store = createSessionStore({ window: 4 });
  assert.deepEqual(store.ids(), []);
  store.open('a', SEED);
  store.open('b', SEED);
  assert.deepEqual(store.ids(), ['a', 'b']);
  assert.deepEqual(store.ids(), store.ids());
  store.close('a');
  assert.deepEqual(store.ids(), ['b']);
  assert.throws(() => store.auditorView('a'), Error);
});

// ---- host-backed behavior check (no fake ctx; runs on the real assembled prompt) ----

const RUNTIME_SEED = [
  'C: I keep snapping at my partner.',
  'T: What do you notice right before that happens?',
  'C: I feel tense and then it just comes out.',
  'T: Tension building up, and it comes out fast.',
  'C: Yes, and then I feel awful about it.',
  'T: What would you like to try when that tension shows up?',
].join('\n');

function resolveStore(ctx) {
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const value = ctx.reflect.get('pairSafeCtxStore');
    if (value) return value;
  }
  return ctx.pairSafeCtxStore;
}

function collectText(assembled) {
  const parts = [];
  for (const section of assembled.sections ?? []) parts.push(String(section.text ?? ''));
  for (const context of assembled.contexts ?? []) parts.push(String(context.text ?? ''));
  return parts.join('\n');
}

function pluginContexts(assembled) {
  return (assembled.contexts ?? []).filter((entry) => /^pairSafeCtx/.test(String(entry.name ?? '')));
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.systemPrompt?.assemble === 'function', '需要真实 ctx.systemPrompt');
  const store = resolveStore(ctx);
  assert.ok(store, 'pairSafeCtxStore service must be provided');
  assert.equal(typeof store.open, 'function');
  assert.equal(typeof store.append, 'function');

  store.open('runtime-1', RUNTIME_SEED, { seedFraction: 1 / 3 });
  assert.equal(store.has('runtime-1'), true);
  assert.deepEqual(store.ids().includes('runtime-1'), true);

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = collectText(before);
  assert.ok(
    (before.sections ?? []).some((entry) => entry.name === 'pairSafeCtx.policy'),
    'policy section must be registered under the pairSafe prefix',
  );
  assert.ok(beforeText.includes('I keep snapping at my partner.'), 'generator view must include seed');
  assert.ok(beforeText.includes('core_emotions'), 'themes context must be present');

  store.append('runtime-1', 'C', 'I tried breathing but it did not help.');
  const after = await ctx.systemPrompt.assemble({});
  const afterText = collectText(after);
  assert.ok(
    afterText.includes('I tried breathing but it did not help.'),
    'new turn must appear in assembled prompt',
  );

  const auditor = store.auditorView('runtime-1');
  assert.ok(!auditor.includes('I keep snapping at my partner.'), 'auditor window must exclude old turns');
  assert.ok(auditor.includes('I tried breathing but it did not help.'), 'auditor window must include newest turn');

  const generator = store.generatorView('runtime-1');
  assert.equal(generator.split('I keep snapping at my partner.').length - 1, 2);
  assert.equal(generator.split('What do you notice right before that happens?').length - 1, 3);

  assert.throws(() => store.append('missing-session', 'C', 'x'), Error);
  assert.throws(() => store.append('runtime-1', 'Z', 'x'), TypeError);
  assert.throws(() => store.open('', RUNTIME_SEED), TypeError);

  store.close('runtime-1');
  assert.equal(store.has('runtime-1'), false);
  const cleared = await ctx.systemPrompt.assemble({});
  assert.deepEqual(pluginContexts(cleared).map((entry) => entry.text), [
    '',
    '',
    '',
  ]);
}