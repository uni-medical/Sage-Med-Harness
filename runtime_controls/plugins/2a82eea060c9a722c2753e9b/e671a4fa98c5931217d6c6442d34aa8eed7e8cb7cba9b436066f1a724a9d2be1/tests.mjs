// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createActionMemory,
  renderMemoryPrompt,
  summarizeActions,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'perturbo-action-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('init validates phenotype and adgs', () => {
  const m = createActionMemory();
  assert.throws(() => m.init(null), /task object/);
  assert.throws(() => m.init({}), /phenotype/);
  assert.throws(() => m.init({ phenotype: 'Translation', adgs: [] }), /at least one gene/);
  assert.throws(() => m.init({ phenotype: 'Translation', adgs: ['A', ''] }), /non-empty strings/);
  const snap = m.init({ phenotype: 'Translation', adgs: ['RPL10', 'RPS3', 'RPL10'] });
  assert.equal(snap.phenotype, 'Translation');
  assert.deepEqual(snap.adgs, ['RPL10', 'RPS3']);
  assert.equal(snap.round, 0);
  assert.equal(snap.steps.length, 0);
});

test('record appends action-result pairs with step indices', () => {
  const m = createActionMemory();
  m.init({ phenotype: 'Translation', adgs: ['RPL10'] });
  const a = m.record('GSEA control', 'top pathway: Ribosome');
  assert.equal(a.step, 0);
  assert.equal(a.round, 0);
  const b = m.record('Predict', { genes: ['MTOR'] });
  assert.equal(b.step, 1);
  assert.equal(b.result, JSON.stringify({ genes: ['MTOR'] }));
  const snap = m.snapshot();
  assert.equal(snap.steps.length, 2);
  assert.equal(snap.steps[0].action, 'GSEA control');
});

test('record rejects invalid input', () => {
  const m = createActionMemory();
  m.init({ phenotype: 'P', adgs: ['G'] });
  assert.throws(() => m.record('', 'x'), /action/);
  assert.throws(() => m.record('a', undefined), /result is required/);
});

test('step limit enforced per round', () => {
  const m = createActionMemory({ maxStepsPerRound: 2 });
  m.init({ phenotype: 'P', adgs: ['G'] });
  m.record('a', 'r1');
  m.record('b', 'r2');
  assert.throws(() => m.record('c', 'r3'), /step limit/);
});

test('endRound archives steps and resets current round', () => {
  const m = createActionMemory();
  m.init({ phenotype: 'P', adgs: ['G'] });
  m.record('a', 'r1');
  m.record('b', 'r2');
  const archived = m.endRound();
  assert.equal(archived.round, 0);
  assert.equal(archived.steps.length, 2);
  const snap = m.snapshot();
  assert.equal(snap.round, 1);
  assert.equal(snap.steps.length, 0);
  assert.equal(snap.archive.length, 1);
  assert.equal(snap.archive[0].steps[1].action, 'b');
});

test('round limit enforced', () => {
  const m = createActionMemory({ maxRounds: 1 });
  m.init({ phenotype: 'P', adgs: ['G'] });
  m.endRound();
  assert.throws(() => m.endRound(), /round limit/);
});

test('finish blocks further mutation', () => {
  const m = createActionMemory();
  m.init({ phenotype: 'P', adgs: ['G'] });
  m.finish();
  assert.throws(() => m.record('a', 'r'), /finished/);
  assert.throws(() => m.endRound(), /finished/);
});

test('renderMemoryPrompt includes phenotype, ADGs, current and archived steps', () => {
  const m = createActionMemory();
  m.init({ phenotype: 'Translation', adgs: ['RPL10', 'RPS3'] });
  m.record('GSEA control', 'Ribosome');
  m.endRound();
  m.record('Predict', 'MTOR');
  const text = renderMemoryPrompt(m.snapshot());
  assert.match(text, /Target phenotype: Translation/);
  assert.match(text, /RPL10, RPS3/);
  assert.match(text, /Current round: 1/);
  assert.match(text, /Round 0:/);
  assert.match(text, /action: GSEA control/);
  assert.match(text, /result: Ribosome/);
  assert.match(text, /action: Predict/);
  assert.match(text, /result: MTOR/);
});

test('renderMemoryPrompt rejects invalid snapshot', () => {
  assert.throws(() => renderMemoryPrompt(null), /snapshot object/);
  assert.throws(() => renderMemoryPrompt({}), /phenotype/);
});

test('renderMemoryPrompt handles empty archive and empty current round', () => {
  const m = createActionMemory();
  m.init({ phenotype: 'P', adgs: ['G'] });
  const text = renderMemoryPrompt(m.snapshot());
  assert.match(text, /\(none\)/);
  assert.match(text, /\(no actions yet this round\)/);
  assert.match(text, /round\s*0/i, 'the current round log must name its round number');
});

test('summarizeActions counts across rounds', () => {
  const m = createActionMemory();
  m.init({ phenotype: 'P', adgs: ['G'] });
  m.record('Predict', 'a');
  m.record('GSEA', 'b');
  m.endRound();
  m.record('Predict', 'c');
  const s = summarizeActions(m.snapshot());
  assert.equal(s.total, 3);
  assert.equal(s.counts.Predict, 2);
  assert.equal(s.counts.GSEA, 1);
});

test('summarizeActions rejects invalid input', () => {
  assert.throws(() => summarizeActions(undefined), /snapshot object/);
});

test('apply registers a dynamic prompt section reflecting live memory', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (k, v) => { provided[k] = v; },
  };
  const svc = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'perturboActionMemory.roundLog');
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /not initialized/);
  svc.init({ phenotype: 'Translation', adgs: ['RPL10'] });
  svc.record('GSEA', 'Ribosome');
  const rendered = sections[0].text();
  assert.match(rendered, /Target phenotype: Translation/);
  assert.match(rendered, /action: GSEA/);
  assert.equal(contexts.length, 1);
  assert.match(contexts[0].text(), /round=0 steps=1/);
  assert.ok(provided.perturboActionMemory);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
  assert.throws(() => apply(null, {}), /DSH context/);
});

/* ------------------------- 原生宿主 runtimeCheck ------------------------- */

const SERVICE_NAME = 'perturboActionMemory';
const PHENOTYPE_MARKER = 'RuntimeCheckPhenotype';
const ROUND0_ACTION = 'RuntimeCheckAction';
const ROUND0_RESULT = 'RuntimeCheckResult';
const ROUND1_ACTION = 'RuntimeCheckFollowUp';

/** Resolve the service the installed Profile already registered; never apply() a second time. */
function resolveInstalledService(ctx) {
  const lookup = (name) => {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(name);
      if (found !== undefined && found !== null) return found;
    }
    if (ctx && typeof ctx.get === 'function') {
      try {
        const found = ctx.get(name, false);
        if (found !== undefined && found !== null) return found;
      } catch {
        // fall through to the plain property lookup
      }
    }
    return ctx ? ctx[name] : undefined;
  };
  const candidates = [SERVICE_NAME, 'perturboActionMemory.roundLog', 'perturboActionMemory.roundState'];
  for (const candidate of candidates) {
    const found = lookup(candidate);
    if (found && typeof found === 'object' && typeof found.init === 'function' && typeof found.record === 'function') return found;
  }
  return undefined;
}

function findPromptEntry(list, wanted) {
  const entries = Array.isArray(list) ? list : [];
  return entries.find((entry) => entry && entry.name === wanted);
}

test('provided service stays discoverable through ctx.reflect.get', () => {
  const provided = {};
  const fakeCtx = {
    systemPrompt: { section: () => {}, context: () => {} },
    provide: (key, value) => { provided[key] = value; },
    reflect: { get: (key) => provided[key] },
  };
  apply(fakeCtx, {});
  assert.equal(resolveInstalledService(fakeCtx), provided[SERVICE_NAME]);
  assert.equal(resolveInstalledService({ reflect: { get: () => undefined } }), undefined);
});

export async function runtimeCheck(ctx, assert, meta = {}) {
  const { entryId, role } = meta ?? {};
  // Native profile self-check calls runtimeCheck(ctx, assert) without entry metadata.
  if (role !== undefined) assert.equal(role, 'contextMemory', 'this Entry is a context-memory extension');
  if (entryId !== undefined) {
    assert.ok(
      typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'),
      'runtimeCheck requires the installed Entry identity when it is supplied',
    );
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH context');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt must exist');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble must exist');

  // The native loop must stay intact: this plugin extends prompts, never replaces it.
  if (ctx.agents !== undefined && ctx.agents !== null) {
    assert.equal(typeof ctx.agents.create, 'function', 'native agents.create must remain available');
  }

  const svc = resolveInstalledService(ctx);
  assert.ok(
    svc && typeof svc === 'object',
    `installed Profile must expose ${SERVICE_NAME} through the plugin's provide() call`,
  );
  for (const method of ['init', 'record', 'endRound', 'finish', 'snapshot', 'render', 'summarize']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  const before = await ctx.systemPrompt.assemble({});
  const beforeTarget = findPromptEntry(before.sections, 'perturboActionMemory.roundLog');
  assert.ok(beforeTarget, 'the dynamic section must be registered in the installed Profile');
  assert.equal(typeof beforeTarget.text, 'string', 'assembled section text must be a string');
  assert.ok(
    !beforeTarget.text.includes(PHENOTYPE_MARKER),
    'uninitialized memory must not leak phenotype',
  );

  svc.init({ phenotype: PHENOTYPE_MARKER, adgs: ['GENE_A', 'GENE_B'] });
  const recorded = svc.record(ROUND0_ACTION, ROUND0_RESULT);
  assert.equal(recorded.round, 0, 'records must be stamped with the current round');
  const snapshot = svc.snapshot();
  assert.equal(snapshot.round, 0, 'snapshot must expose the live round counter');
  assert.equal(snapshot.steps.length, 1, 'snapshot must expose the live step log');

  const after = await ctx.systemPrompt.assemble({});
  const target = findPromptEntry(after.sections, 'perturboActionMemory.roundLog');
  assert.ok(target, 'registered section must appear in assembled prompt');
  assert.ok(target.text.includes(`Target phenotype: ${PHENOTYPE_MARKER}`), 'assembled text must include phenotype');
  assert.ok(target.text.includes('GENE_A, GENE_B'), 'assembled text must include ADGs');
  assert.ok(target.text.includes(`action: ${ROUND0_ACTION}`), 'assembled text must include recorded action');
  assert.ok(target.text.includes(`result: ${ROUND0_RESULT}`), 'assembled text must include recorded result');
  assert.match(target.text, /Current round: 0/, 'assembled text must expose the round counter');
  assert.match(target.text, /round\s*0/i, 'assembled text must name the current round number');

  const ctxEntry = findPromptEntry(after.contexts, 'perturboActionMemory.roundState');
  assert.ok(ctxEntry, 'registered context must appear in assembled prompt');
  assert.equal(typeof ctxEntry.text, 'string');
  assert.ok(ctxEntry.text.includes('round=0'));
  assert.ok(ctxEntry.text.includes('steps=1'));

  // endRound archives the finished round and the prompt follows the live state.
  svc.endRound();
  const afterRound = await ctx.systemPrompt.assemble({});
  const target2 = findPromptEntry(afterRound.sections, 'perturboActionMemory.roundLog');
  assert.ok(target2.text.includes('Round 0:'), 'archived round must be rendered');
  assert.ok(target2.text.includes('Current round: 1'), 'round counter must advance');
  assert.ok(target2.text.includes(`action: ${ROUND0_ACTION}`), 'archived actions stay readable across rounds');

  svc.record(ROUND1_ACTION, 'Round1Result');
  const afterRecord = await ctx.systemPrompt.assemble({});
  const target3 = findPromptEntry(afterRecord.sections, 'perturboActionMemory.roundLog');
  assert.ok(target3.text.includes(`action: ${ROUND1_ACTION}`), 'new-round actions must be visible');
  assert.equal(
    target3.text.split(`action: ${ROUND0_ACTION}`).length - 1,
    1,
    'an archived round must be rendered exactly once',
  );

  assert.throws(() => svc.record('', 'x'), /action/);
  assert.throws(() => svc.record('a', undefined), /result is required/);
  assert.throws(() => svc.init({ phenotype: '', adgs: ['G'] }), /phenotype/);
  assert.throws(() => svc.init({ phenotype: 'P', adgs: [] }), /at least one gene/);
}
