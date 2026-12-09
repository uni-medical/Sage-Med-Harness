// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeText,
  tokenize,
  scoreExample,
  selectExamples,
  appendHistory,
  summarizeRound,
  renderTemplate,
  buildContextText,
} from './index.mjs';

test('exports plugin identity', () => {
  assert.equal(name, 'rhoagent-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('normalizeText collapses whitespace and rejects non-strings', () => {
  assert.equal(normalizeText('  a\n\tb  '), 'a b');
  assert.equal(normalizeText(null), '');
  assert.equal(normalizeText(42), '');
});

test('tokenize lowercases, dedupes and drops short tokens', () => {
  assert.deepEqual(tokenize('RNA design RNA a b'), ['rna', 'design']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(undefined), []);
});

test('scoreExample rewards overlap and penalizes length', () => {
  const q = tokenize('ribozyme design');
  const strong = { title: 'ribozyme design', task: 'design ribozyme' };
  const weak = { title: 'ribozyme design', task: 'design ribozyme with many extra unrelated words here' };
  assert.ok(scoreExample(strong, q) > scoreExample(weak, q));
  assert.equal(scoreExample({ title: 'aptamer' }, q), 0);
  assert.equal(scoreExample(null, q), 0);
  assert.equal(scoreExample(strong, []), 0);
});

test('selectExamples returns deterministic top matches', () => {
  const examples = [
    { title: 'aptamer scaffold', task: 'scaffold aptamer' },
    { title: 'ribozyme design', task: 'design ribozyme' },
    { title: 'unrelated', task: 'nothing' },
  ];
  const picked = selectExamples(examples, 'ribozyme design', 2);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].title, 'ribozyme design');
  assert.deepEqual(selectExamples(examples, 'ribozyme', 0), []);
  assert.deepEqual(selectExamples(null, 'ribozyme', 2), []);
});

test('appendHistory trims to max and assigns rounds', () => {
  let h = [];
  h = appendHistory(h, { goal: 'g1' }, 2);
  h = appendHistory(h, { goal: 'g2' }, 2);
  h = appendHistory(h, { goal: 'g3' }, 2);
  assert.equal(h.length, 2);
  assert.equal(h[0].goal, 'g2');
  assert.equal(h[1].round, 3);
  assert.deepEqual(appendHistory(h, null, 2).length, 2);
});

test('summarizeRound renders fields', () => {
  const s = summarizeRound({ round: 2, goal: 'g', feedback: 'f' });
  assert.match(s, /round 2/);
  assert.match(s, /goal: g/);
  assert.match(s, /wet-lab feedback: f/);
  assert.equal(summarizeRound(null), '');
});

test('renderTemplate substitutes known vars only', () => {
  assert.equal(renderTemplate('a {{x}} b {{y}}', { x: 1 }), 'a 1 b ');
  assert.equal(renderTemplate('no vars', {}), 'no vars');
  assert.equal(renderTemplate(null, {}), '');
});

test('buildContextText includes history and examples and truncates', () => {
  const state = {
    goal: 'design ribozyme',
    template: 'step {{goal}}',
    history: [{ round: 1, goal: 'design ribozyme', feedback: 'active' }],
    examples: [{ title: 'ribozyme design', task: 'design ribozyme' }],
  };
  const text = buildContextText(state, { maxChars: 10000, maxExamples: 3 });
  assert.match(text, /Design session memory/);
  assert.match(text, /round 1/);
  assert.match(text, /wet-lab feedback: active/);
  assert.match(text, /Relevant tool-usage examples/);
  const short = buildContextText(state, { maxChars: 20, maxExamples: 3 });
  assert.ok(short.length <= 20 + '\n[truncated]'.length);
  assert.match(short, /\[truncated\]/);
});

test('buildContextText handles empty state', () => {
  const text = buildContextText({}, {});
  assert.match(text, /No prior rounds recorded/);
});

// ---------- runtime check ----------

export async function runtimeCheck(ctx, assert, info = {}) {
  const entryId = info && info.entryId ? info.entryId : 'rhoagent-context-memory';
  assert.ok(ctx && ctx.systemPrompt, 'systemPrompt service must exist');

  const service = ctx[`rhoagentContextMemoryService`];
  assert.ok(service, 'plugin service must be registered on ctx');

  // baseline assemble before mutation
  const before = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(before.contexts || []);
  assert.ok(!beforeText.includes('RUNTIME_MARKER_ROUND'), 'marker must be absent before mutation');

  service.setGoal('runtime ribozyme design');
  service.setTemplate('workflow for {{goal}}');
  service.addExample({ title: 'ribozyme design', task: 'design ribozyme', tools: 'rdiff' });
  const count = service.recordRound({
    round: 1,
    goal: 'runtime ribozyme design',
    constraints: 'preserve catalytic core',
    candidates: 'RUNTIME_MARKER_ROUND candidates',
    feedback: 'cleavage detected',
  });
  assert.equal(count, 1);

  const after = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(after.contexts) ? after.contexts : [];
  const target = contexts.find((c) => c && c.name === 'rhoagentContextMemory:session');
  assert.ok(target, 'session context must be present after mutation');
  assert.equal(typeof target.text, 'string');
  assert.ok(target.text.includes('RUNTIME_MARKER_ROUND'), 'recorded round must appear in assembled prompt');
  assert.ok(target.text.includes('cleavage detected'), 'feedback must appear in assembled prompt');
  assert.ok(target.text.includes('Relevant tool-usage examples'), 'examples must appear in assembled prompt');

  const sections = Array.isArray(after.sections) ? after.sections : [];
  const instr = sections.find((s) => s && s.name === 'rhoagentContextMemory:instructions');
  assert.ok(instr, 'instructions section must be present');
  assert.equal(typeof instr.text, 'string');

  // rejection / missing-input path
  assert.equal(service.addExample(null), false);
  assert.equal(service.addExample('not-an-object'), false);
  const historyBefore = service.getHistory().length;
  service.recordRound(null);
  assert.equal(service.getHistory().length, historyBefore, 'invalid round must not be recorded');

  // real session event observation is not required for contextMemory; ensure no throw
  assert.ok(entryId.length > 0);
  return { ok: true, entryId };
}
