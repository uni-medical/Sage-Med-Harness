// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULTS,
  apply,
  compactMemory,
  estimateTokens,
  inject,
  name as PLUGIN_NAME,
  renderMemory,
  scoreRelevance,
} from './index.mjs';

const CONTEXT_NAME = 'maddie-memory';

function contextsOf(assembly) {
  return Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
}

function memoryText(assembly) {
  const entry = contextsOf(assembly).find((item) => item && item.name === CONTEXT_NAME);
  return entry && typeof entry.text === 'string' ? entry.text : '';
}

// A deliberately small ctx stand-in: the native contract is exercised through
// runtimeCheck() below against the real host, not through this helper.
function createFakeCtx() {
  const sections = [];
  const services = new Map();
  const ctx = {
    systemPrompt: {
      context(spec) {
        sections.push(spec);
        return () => sections.splice(sections.indexOf(spec), 1);
      },
      async assemble() {
        const ordered = sections.slice().sort((a, b) => a.order - b.order);
        return {
          contexts: ordered
            .map((spec) => ({ name: spec.name, text: spec.text() }))
            .filter((entry) => entry.text !== ''),
        };
      },
    },
    provide(serviceName, service) {
      services.set(serviceName, service);
    },
    reflect: {
      get(serviceName) {
        return services.get(serviceName);
      },
    },
  };
  return { ctx, sections, services };
}

test('the plugin declares the contextMemory extension surface', () => {
  assert.equal(PLUGIN_NAME, 'maddie-layered-campaign-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(DEFAULTS.tokenThreshold, 32000);
  assert.equal(DEFAULTS.recentSystemLimit, 8);
  assert.equal(DEFAULTS.sectionName, CONTEXT_NAME);
  assert.equal(DEFAULTS.sectionOrder, 40);
  assert.equal(DEFAULTS.maxNoteChars, 12000);
});

test('estimateTokens counts about four characters per token', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('a'.repeat(4)), 1);
  assert.equal(estimateTokens('a'.repeat(5)), 2);
  assert.equal(estimateTokens('a'.repeat(8)), 2);
  assert.equal(estimateTokens('a'.repeat(9)), 3);
  assert.throws(() => estimateTokens(7), TypeError);
  assert.throws(() => estimateTokens(null), TypeError);
});

test('scoreRelevance weights recency, goal overlap and reference count', () => {
  const recency = 0.5 ** (1 / 6);
  const expected = 0.6 * recency + 0.3 * (2 / 3) + 0.1;
  const scored = scoreRelevance({ kind: 'step', text: 'alpha beta delta', refCount: 5 }, 8, 10, 'alpha beta gamma');
  assert.ok(Math.abs(scored - expected) < 1e-9, `expected ${expected}, got ${scored}`);
  assert.ok(scored >= 0 && scored <= 1);
  assert.ok(Math.abs(scoreRelevance({ kind: 'step', text: 'zzz' }, 9, 10, 'alpha beta') - 0.6) < 1e-9);
  assert.ok(Math.abs(scoreRelevance({ kind: 'step', text: 'zzz', refCount: 5 }, 9, 10, 'alpha beta') - 0.7) < 1e-9);
  assert.ok(Math.abs(scoreRelevance({ kind: 'step', text: 'alpha zzz' }, 9, 10, 'alpha beta') - 0.75) < 1e-9);
  assert.throws(() => scoreRelevance('nope', 0, 1, ''), TypeError);
  assert.throws(() => scoreRelevance({ kind: 'step', text: 'x' }, 1.5, 2, ''), TypeError);
  assert.throws(() => scoreRelevance({ kind: 'step', text: 'x' }, 0, 1, '', { halfLife: 0 }), RangeError);
});

test('compactMemory keeps small states verbatim and bounds the rolling layer', () => {
  const state = {
    goal: 'goal',
    thresholds: { QED: '>0.36' },
    permanent: [{ kind: 'step', text: 'recorded step' }],
    rolling: [],
    blocker: '',
    currentWork: '',
    nextStep: '',
    compactions: 0,
  };
  const kept = compactMemory(state, { tokenThreshold: 32000, recentSystemLimit: 8 });
  assert.equal(kept.compactions, 0);
  assert.equal(kept.summary, null);
  assert.equal(kept.permanent.length, 1);
  const rendered = renderMemory(kept);
  assert.ok(rendered.includes('recorded step'));
  assert.ok(rendered.includes('QED=>0.36'));

  const withRolling = {
    ...state,
    rolling: Array.from({ length: 11 }, (_, i) => ({ kind: 'format-error', text: `SYSTEMERR-${i + 1}` })),
  };
  const trimmed = compactMemory(withRolling, { tokenThreshold: 32000, recentSystemLimit: 8 });
  assert.equal(trimmed.rolling.length, 8);
  assert.equal(trimmed.rolling[0].text, 'SYSTEMERR-4');
  assert.equal(trimmed.rolling[7].text, 'SYSTEMERR-11');
});

test('compactMemory compacts only strictly above the threshold', () => {
  const state = { goal: 'g', permanent: [{ kind: 'step', text: 'x'.repeat(40) }], rolling: [] };
  const exact = Math.ceil(renderMemory(state).length / 4);
  const kept = compactMemory(state, { tokenThreshold: exact, recentSystemLimit: 8 });
  assert.equal(kept.compactions, 0);
  assert.ok(!kept.summary);
  const compacted = compactMemory(state, { tokenThreshold: exact - 1, recentSystemLimit: 8 });
  assert.equal(compacted.compactions, 1);
  assert.ok(compacted.summary.length > 0);
  assert.equal(compacted.permanent.length, 0);
  assert.equal(compacted.rolling.length, 0);
  assert.equal(state.permanent.length, 1, 'compactMemory must not mutate its input');
  assert.throws(() => compactMemory(state, { tokenThreshold: -1 }), TypeError);
  assert.throws(() => compactMemory(state, { recentSystemLimit: 1.5 }), TypeError);
});

test('the compacted note keeps the request, artifacts, status and the omission statement', () => {
  const goal = 'CAMPAIGN-GOAL-ACHE-ROUND2: continue the AChE inhibitor campaign';
  const state = {
    goal,
    thresholds: { tokenThreshold: 32000, recentSystemLimit: 8 },
    permanent: [
      { kind: 'decision', text: 'PERM-ARTIFACT-ANCHOR docked ligand table', artifactPath: 'artifacts/anchor.csv', refCount: 5 },
      { kind: 'step', text: `PERM-STEP-${'y'.repeat(60)}` },
      { kind: 'progress', text: 'H'.repeat(30000) },
    ],
    rolling: Array.from({ length: 9 }, (_, i) => ({ kind: 'format-error', text: `SYSTEMERR-${i + 1}` })),
    summary: null,
    blocker: 'BLOCKER-ASSAY-BATCH-17',
    currentWork: 'WORK-DOCK-BATCH',
    nextStep: 'NEXTSTEP-NEW-REPORT',
    compactions: 0,
  };
  const compacted = compactMemory(state, { tokenThreshold: 1000, recentSystemLimit: 8 });
  assert.equal(compacted.compactions, 1);
  const note = compacted.summary;
  assert.ok(note.length <= 12000, `note too long: ${note.length}`);
  for (const marker of [
    goal,
    'artifacts/anchor.csv',
    'BLOCKER-ASSAY-BATCH-17',
    'NEXTSTEP-NEW-REPORT',
    'Primary Request and Intent',
    'Omitted on purpose',
    'environment tree',
    'agent roster',
    'action format',
    'SYSTEMERR-9',
    'PERM-ARTIFACT-ANCHOR',
  ]) {
    assert.ok(note.includes(marker), `note lost: ${marker}`);
  }
  assert.ok(!note.includes('SYSTEMERR-1\n'), 'old rolling entries must be pruned');
  assert.ok(/tokenThreshold\s*[=:]\s*32000/.test(note));
  assert.ok(/recentSystemLimit\s*[=:]\s*8\b/.test(note));
  assert.ok(/\bI\b|\bmy\b|\bme\b/.test(note), 'note must be first-person');
  assert.ok(note.split(goal).length - 1 === 1, 'the goal must appear exactly once');
  // The delivered prompt stays far below the context window.
  const prompt = renderMemory(compacted);
  assert.ok(prompt.length < 16000, `compacted prompt too large: ${prompt.length}`);
});

test('a later small record reuses the prior note instead of losing it', () => {
  const note = '## Compacted recollection (first person)\n1. Primary Request and Intent:\n   GOAL-X\nOmitted on purpose (rebuilt automatically): environment tree, agent roster, action format, task-set rules.';
  const state = {
    goal: 'GOAL-X',
    thresholds: {},
    permanent: [{ kind: 'decision', text: 'POSTCOMPACT-ENTRY-1 final docking table', artifactPath: 'artifacts/final.csv' }],
    rolling: [],
    summary: note,
    blocker: '',
    currentWork: '',
    nextStep: '',
    compactions: 1,
  };
  const kept = compactMemory(state, { tokenThreshold: 32000, recentSystemLimit: 8 });
  assert.equal(kept.compactions, 1, 'a small append must not re-compact');
  const rendered = renderMemory(kept);
  assert.ok(rendered.includes('POSTCOMPACT-ENTRY-1'));
  assert.ok(rendered.includes('artifacts/final.csv'));
  assert.ok(rendered.includes('GOAL-X'));
  assert.ok(rendered.includes('Omitted on purpose'));
  assert.equal(rendered.split('GOAL-X').length - 1, 1, 'the goal must not be duplicated');
});

test('apply injects no text when empty and a prefixed dynamic section once written', async () => {
  const { ctx, sections } = createFakeCtx();
  apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, CONTEXT_NAME);
  assert.equal(sections[0].order, 40);

  const empty = await ctx.systemPrompt.assemble({});
  assert.equal(memoryText(empty), '');

  const service = ctx.reflect.get('maddieMemory');
  assert.ok(service, 'apply must provide the maddieMemory service');
  const goal = 'produce 100 satisfying molecules for PSEN1';
  service.setGoal(goal, { tokenThreshold: 32000, recentSystemLimit: 8 });
  service.record({ kind: 'step', text: 'docked round 1', artifactPath: 'env/hit_identifier/successful_molecules.json', refCount: 3 });
  service.setStatus({ blocker: 'B', currentWork: 'C', nextStep: 'D' });

  const assembly = await ctx.systemPrompt.assemble({});
  const text = memoryText(assembly);
  assert.ok(text.includes('Campaign memory'));
  assert.ok(text.startsWith('# Campaign memory (maddie-memory)'));
  assert.ok(text.includes(goal), 'the goal must be visible before compaction');
  assert.ok(text.includes('docked round 1'));
  assert.ok(text.includes('env/hit_identifier/successful_molecules.json'));
  assert.ok(text.includes('## Next step'));

  service.setStatus({ nextStep: 'E' });
  const updated = memoryText(await ctx.systemPrompt.assemble({}));
  assert.ok(updated.includes('## Next step'));
  assert.ok(updated.includes('E'));
  assert.ok(!updated.includes('D'));
});

test('the service rejects malformed writes without mutating memory', () => {
  const { ctx } = createFakeCtx();
  apply(ctx, {});
  const service = ctx.reflect.get('maddieMemory');
  service.setGoal('g', { QED: '>0.36' });
  service.record({ kind: 'step', text: 'kept' });
  const before = JSON.parse(JSON.stringify(service.snapshot()));
  assert.throws(() => service.record({ kind: '', text: 'x' }), TypeError);
  assert.throws(() => service.record({ kind: 'step', text: '' }), TypeError);
  assert.throws(() => service.record(null), TypeError);
  assert.throws(() => service.record({ kind: 'step', text: 'x', refCount: -1 }), TypeError);
  assert.throws(() => service.setGoal(''), TypeError);
  assert.throws(() => service.setGoal('g', null), TypeError);
  assert.deepEqual(service.snapshot(), before, 'rejected writes must be atomic');
  service.setGoal('VALID-THRESHOLD-GOAL', { QED: '>0.36', logP: '<=5' });
  assert.deepEqual(service.snapshot().thresholds, { QED: '>0.36', logP: '<=5' });
});

test('assemble is deterministic and recomputed per call', async () => {
  const { ctx } = createFakeCtx();
  apply(ctx, {});
  const service = ctx.reflect.get('maddieMemory');
  service.setGoal('deterministic goal');
  service.record({ kind: 'step', text: 'one step' });
  const first = memoryText(await ctx.systemPrompt.assemble({}));
  const second = memoryText(await ctx.systemPrompt.assemble({}));
  assert.equal(first, second);
  service.record({ kind: 'step', text: 'another step' });
  const third = memoryText(await ctx.systemPrompt.assemble({}));
  assert.notEqual(first, third);
  assert.ok(third.includes('another step'));
});

// Native contract: the host calls runtimeCheck(ctx, assert) with no extra
// argument, so this function must not depend on a role parameter. It verifies
// the same capability statement the independent acceptance check uses.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the host context');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'a real systemPrompt service is required');

  assert.equal(typeof ctx.reflect.get, 'function', 'the service must be reachable through ctx.reflect.get');
  const service = ctx.reflect.get('maddieMemory');
  assert.ok(service && typeof service === 'object', 'the plugin must provide the maddieMemory service');

  const initialSnapshot = service.snapshot();
  const initialText = memoryText(await ctx.systemPrompt.assemble({}));
  if (initialSnapshot.permanent.length === 0 && initialSnapshot.rolling.length === 0 && !initialSnapshot.goal) {
    assert.equal(initialText, '', 'an empty campaign memory must not inject prompt text');
  }
  for (const method of ['setGoal', 'record', 'recordSystem', 'setStatus', 'snapshot', 'render']) {
    assert.equal(typeof service[method], 'function', `maddieMemory.${method} must be callable`);
  }
  assert.equal(typeof service.render(), 'string');

  const goal = 'CAMPAIGN-GOAL-NATIVE: continue the AChE inhibitor campaign';
  const stepText = 'NATIVE-STEP-01 docked round 1';
  service.setGoal(goal, { tokenThreshold: 32000, recentSystemLimit: 8 });
  service.record({ kind: 'decision', text: stepText, artifactPath: 'artifacts/native-round1.csv', refCount: 5 });
  service.setStatus({ blocker: 'NATIVE-BLOCKER', currentWork: 'NATIVE-WORK', nextStep: 'NATIVE-NEXT-OLD' });
  const text = memoryText(await ctx.systemPrompt.assemble({}));
  assert.ok(/(^|\n)#/.test(text), 'the memory context must carry a visible prefixed heading');
  for (const marker of [goal, stepText, 'artifacts/native-round1.csv', 'NATIVE-BLOCKER', 'NATIVE-NEXT-OLD']) {
    assert.ok(text.includes(marker), `assembled prompt is missing: ${marker}`);
  }
  assert.equal(text.split(goal).length - 1, 1, 'the goal must appear exactly once');
  const snapshot = service.snapshot();
  assert.equal(snapshot.goal, goal);
  assert.ok(snapshot.permanent.some((entry) => entry.text === stepText), 'recorded decision must be in state');

  service.setStatus({ nextStep: 'NATIVE-NEXT-NEW' });
  const updated = memoryText(await ctx.systemPrompt.assemble({}));
  assert.ok(updated.includes('NATIVE-NEXT-NEW'), 'a memory update must appear on the next assemble');
  assert.ok(!updated.includes('NATIVE-NEXT-OLD'), 'a replaced value must disappear');

  for (let i = 1; i <= 10; i += 1) {
    service.recordSystem({ kind: 'format-error', text: `NATIVE-SYSTEMERR-${String(i).padStart(2, '0')} malformed tool arguments` });
  }
  const rolling = service.snapshot().rolling;
  assert.equal(rolling.length, 8, 'the rolling layer must keep exactly the newest eight entries');
  const rollingText = memoryText(await ctx.systemPrompt.assemble({}));
  assert.ok(!rollingText.includes('NATIVE-SYSTEMERR-01'), 'pruned system messages must leave the prompt');
  assert.ok(rollingText.includes('NATIVE-SYSTEMERR-10'), 'the newest system message must stay visible');

  const before = JSON.parse(JSON.stringify(service.snapshot()));
  assert.throws(() => service.record({ kind: '', text: 'x' }), TypeError);
  assert.throws(() => service.record(null), TypeError);
  assert.throws(() => service.setGoal(''), TypeError);
  assert.throws(() => service.setGoal('g', null), TypeError);
  assert.deepEqual(service.snapshot(), before, 'rejected writes must not mutate memory');

  service.record({ kind: 'progress', text: 'N'.repeat(130000) });
  const compacted = service.snapshot();
  assert.ok(compacted.summary && compacted.summary.length > 0, 'crossing the threshold must compact synchronously');
  assert.equal(compacted.compactions, 1);
  assert.equal(compacted.permanent.length, 0);
  assert.equal(compacted.rolling.length, 0);
  assert.ok(compacted.summary.length <= 12000);
  const noteText = memoryText(await ctx.systemPrompt.assemble({}));
  assert.ok(noteText.includes(goal), 'the note lost the original request');
  assert.ok(noteText.includes(stepText), 'the note lost the recorded decision');
  assert.ok(noteText.includes('artifacts/native-round1.csv'), 'the note lost an artifact path');
  assert.ok(noteText.includes('NATIVE-BLOCKER'), 'the note lost the blocker');
  assert.ok(noteText.includes('NATIVE-NEXT-NEW'), 'the note lost the next step');
  assert.ok(/Primary Request and Intent/i.test(noteText), 'the note lost the request section');
  assert.ok(/Omitted on purpose/i.test(noteText), 'the note lost the omission statement');
  assert.ok(/environment tree/i.test(noteText), 'the note must name the omitted environment tree');
  assert.ok(/agent roster/i.test(noteText), 'the note must name the omitted agent roster');
  assert.ok(/\bI\b|\bmy\b|\bme\b/.test(noteText), 'the note must be first-person');
  assert.ok(noteText.length < 16000, 'the compacted prompt is unexpectedly large');

  service.record({ kind: 'decision', text: 'NATIVE-POSTCOMPACT-1 final table', artifactPath: 'artifacts/native-final.csv' });
  const afterAppend = service.snapshot();
  assert.equal(afterAppend.compactions, 1, 'a small post-compaction record must not compact again');
  const afterText = memoryText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterText.includes('NATIVE-POSTCOMPACT-1'));
  assert.ok(afterText.includes('artifacts/native-final.csv'));
  assert.ok(afterText.includes(goal), 'the compacted recollection must survive later appends');
}