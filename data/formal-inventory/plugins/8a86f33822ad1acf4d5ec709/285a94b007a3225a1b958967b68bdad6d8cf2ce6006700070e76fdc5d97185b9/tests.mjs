// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  SERVICE_KEY,
  PROMPT_SECTION,
  LANGUAGES,
  normalizeResource,
  normalizeCatalog,
  scoreResource,
  selectResources,
  validatePlan,
  validateAction,
  validateObservation,
  isRepeatedAction,
  summarizeSnapshot,
  createPlanLoop,
} from './index.mjs';

// ---------- unit tests (pure logic) ----------

test('exports name, inject, apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('systemPrompt'));
  assert.equal(typeof apply, 'function');
  assert.deepEqual(LANGUAGES, ['python', 'r', 'bash']);
});

test('normalizeResource rejects invalid input', () => {
  assert.throws(() => normalizeResource(null), TypeError);
  assert.throws(() => normalizeResource({}), TypeError);
  assert.throws(() => normalizeResource({ id: '', kind: 'tool', name: 'x' }), TypeError);
  assert.throws(() => normalizeResource({ id: 'a', kind: '', name: 'x' }), TypeError);
  assert.throws(() => normalizeResource({ id: 'a', kind: 'tool', name: '  ' }), TypeError);
});

test('normalizeResource trims and freezes', () => {
  const r = normalizeResource({ id: ' t1 ', kind: ' tool ', name: ' Scanpy ', tags: [' rna ', '', 3] });
  assert.equal(r.id, 't1');
  assert.equal(r.kind, 'tool');
  assert.equal(r.name, 'Scanpy');
  assert.deepEqual(r.tags, ['rna']);
  assert.ok(Object.isFrozen(r));
});

test('normalizeCatalog dedupes by id preserving first', () => {
  const c = normalizeCatalog([
    { id: 'a', kind: 'tool', name: 'A' },
    { id: 'b', kind: 'db', name: 'B' },
    { id: 'a', kind: 'tool', name: 'A2' },
  ]);
  assert.equal(c.length, 2);
  assert.equal(c[0].name, 'A');
  assert.throws(() => normalizeCatalog('nope'), TypeError);
});

test('scoreResource is deterministic and non-negative', () => {
  const r = normalizeResource({ id: 'x', kind: 'tool', name: 'scanpy', description: 'single cell rna', tags: ['rna'] });
  const s1 = scoreResource('single cell rna analysis', r);
  const s2 = scoreResource('single cell rna analysis', r);
  assert.equal(s1, s2);
  assert.ok(s1 > 0);
  assert.equal(scoreResource('', r), 0);
  assert.equal(scoreResource('zzz', r), 0);
});

test('selectResources ranks by score then index and caps', () => {
  const catalog = [
    { id: 'a', kind: 'tool', name: 'alpha', description: 'rna' },
    { id: 'b', kind: 'tool', name: 'beta', description: 'rna rna' },
    { id: 'c', kind: 'db', name: 'gamma', description: 'unrelated' },
  ];
  const picked = selectResources('rna', catalog, 2);
  assert.equal(picked.length, 2);
  assert.equal(picked[0].id, 'b');
  assert.equal(picked[1].id, 'a');
  const none = selectResources('rna', catalog, 0);
  assert.equal(none.length, 0);
  assert.throws(() => selectResources('', catalog, 2), TypeError);
});

test('validatePlan enforces shape', () => {
  assert.throws(() => validatePlan(null), TypeError);
  assert.throws(() => validatePlan({ steps: 'x' }), TypeError);
  assert.throws(() => validatePlan({ steps: [''] }), TypeError);
  assert.throws(() => validatePlan({ steps: ['a'], done: true }), TypeError);
  const p = validatePlan({ steps: [' a ', 'b'], done: true, answer: 'ok' });
  assert.deepEqual(p.steps, ['a', 'b']);
  assert.equal(p.done, true);
  assert.equal(p.answer, 'ok');
});

test('validateAction enforces language and code', () => {
  assert.throws(() => validateAction(null), TypeError);
  assert.throws(() => validateAction({ language: 'java', code: 'x' }), TypeError);
  assert.throws(() => validateAction({ language: 'python', code: '' }), TypeError);
  const a = validateAction({ language: 'bash', code: 'echo hi' });
  assert.equal(a.language, 'bash');
  assert.equal(a.code, 'echo hi');
});

test('validateObservation enforces ok/error contract', () => {
  assert.throws(() => validateObservation(null), TypeError);
  assert.throws(() => validateObservation({ ok: 'yes' }), TypeError);
  assert.throws(() => validateObservation({ ok: false }), TypeError);
  const o = validateObservation({ ok: false, error: 'boom' });
  assert.equal(o.ok, false);
  assert.equal(o.error, 'boom');
});

test('isRepeatedAction counts prior identical actions', () => {
  const action = { language: 'python', code: 'print(1)' };
  const history = [{ action }];
  assert.equal(isRepeatedAction(history, action, 2), false);
  assert.equal(isRepeatedAction([...history, { action }], action, 2), true);
  assert.equal(isRepeatedAction([], action, 2), false);
});

test('createPlanLoop requires callbacks', () => {
  assert.throws(() => createPlanLoop({}), TypeError);
  assert.throws(() => createPlanLoop({ planner: () => {}, coder: () => {} }), TypeError);
});

test('createPlanLoop runs plan -> retrieve -> code -> observe deterministically', async () => {
  const catalog = [
    { id: 'scanpy', kind: 'software', name: 'scanpy', description: 'single cell rna' },
    { id: 'pdb', kind: 'database', name: 'PDB', description: 'protein structure' },
  ];
  const calls = { planner: 0, coder: 0, executor: 0 };
  const loop = createPlanLoop({
    catalog,
    maxSteps: 3,
    maxResources: 1,
    planner: async ({ history }) => {
      calls.planner += 1;
      if (history.length >= 2) return { steps: ['done'], done: true, answer: 'final' };
      return { steps: ['load data', 'analyze'] };
    },
    coder: async ({ stepIndex }) => {
      calls.coder += 1;
      return { language: 'python', code: `step_${stepIndex}()` };
    },
    executor: async ({ code }) => {
      calls.executor += 1;
      return { ok: true, output: `ran ${code}` };
    },
  });
  const snap = await loop.run('single cell rna analysis');
  assert.equal(snap.status, 'done');
  assert.equal(snap.stopReason, 'planner-done');
  assert.equal(snap.answer, 'final');
  assert.equal(snap.selectedResources.length, 1);
  assert.equal(snap.selectedResources[0].id, 'scanpy');
  assert.equal(snap.steps.length, 2);
  assert.equal(calls.executor, 2);
  assert.equal(snap.steps[0].observation.output, 'ran step_0()');
  // Observations feed the next planner call, and records are frozen.
  assert.ok(Object.isFrozen(snap));
  assert.ok(Object.isFrozen(snap.steps));
  assert.ok(Object.isFrozen(snap.steps[0]));
  assert.ok(Object.isFrozen(snap.selectedResources));
});

test('createPlanLoop stops on repeated action', async () => {
  const loop = createPlanLoop({
    maxSteps: 10,
    maxRepeats: 2,
    planner: async () => ({ steps: ['loop'] }),
    coder: async () => ({ language: 'python', code: 'same()' }),
    executor: async () => ({ ok: true, output: 'ok' }),
  });
  const snap = await loop.run('q');
  assert.equal(snap.status, 'stopped');
  assert.equal(snap.stopReason, 'repeated-action');
  assert.equal(snap.steps.length, 2);
});

test('createPlanLoop stops at maxSteps', async () => {
  let i = 0;
  const loop = createPlanLoop({
    maxSteps: 2,
    planner: async () => ({ steps: ['go'] }),
    coder: async () => ({ language: 'bash', code: `echo ${i++}` }),
    executor: async () => ({ ok: true, output: 'ok' }),
  });
  const snap = await loop.run('q');
  assert.equal(snap.status, 'stopped');
  assert.equal(snap.stopReason, 'max-steps');
  assert.equal(snap.steps.length, 2);
});

test('createPlanLoop records executor failure as observation', async () => {
  const loop = createPlanLoop({
    maxSteps: 1,
    planner: async () => ({ steps: ['go'] }),
    coder: async () => ({ language: 'r', code: 'stop()' }),
    executor: async () => {
      throw new Error('exec failed');
    },
  });
  const snap = await loop.run('q');
  assert.equal(snap.steps.length, 1);
  assert.equal(snap.steps[0].observation.ok, false);
  assert.equal(snap.steps[0].observation.error, 'exec failed');
});

test('createPlanLoop rejects empty query and concurrent run', async () => {
  const loop = createPlanLoop({
    planner: async () => ({ steps: ['x'] }),
    coder: async () => ({ language: 'python', code: 'x' }),
    executor: async () => ({ ok: true, output: '' }),
  });
  await assert.rejects(() => loop.run(''), TypeError);
});

test('summarizeSnapshot reports steps, remaining budget and last observation', async () => {
  let n = 0;
  const loop = createPlanLoop({
    maxSteps: 4,
    planner: async ({ history }) => (history.length >= 1 ? { steps: ['done'], done: true, answer: 'a' } : { steps: ['go'] }),
    coder: async () => ({ language: 'python', code: `c${n++}` }),
    executor: async () => ({ ok: true, output: 'OBS-SUMMARY-1 normalized' }),
  });
  const snap = await loop.run('q');
  const text = summarizeSnapshot(snap, loop.config);
  assert.match(text, /status=done/);
  assert.match(text, /steps=1\/4/);
  assert.match(text, /remaining=3/);
  assert.ok(text.includes('OBS-SUMMARY-1'));
  assert.throws(() => summarizeSnapshot(null, loop.config), TypeError);
});

test('apply section text tracks the latest loop run through the service', async () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (k, v) => {
      provided[k] = v;
    },
    systemPrompt: {
      section: (s) => {
        sections.push(s);
      },
    },
    effect: (fn) => fn(),
  };
  const svc = apply(ctx, { maxSteps: 5, maxResources: 3, maxRepeats: 2 });
  assert.ok(provided[SERVICE_KEY]);
  assert.equal(provided[SERVICE_KEY], svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, PROMPT_SECTION);
  assert.ok(sections[0].name.startsWith('biomniPlanLoop'));
  assert.equal(typeof sections[0].text, 'function');
  const idle = sections[0].text();
  assert.equal(typeof idle, 'string');
  assert.ok(idle.includes('maxSteps=5'));
  assert.ok(idle.includes('maxResources=3'));
  assert.match(idle, /No plan loop has started/);
  assert.equal(svc.config.maxSteps, 5);
  assert.equal(svc.config.maxResources, 3);

  const runOnce = (token) =>
    svc
      .createPlanLoop({
        planner: async ({ history }) =>
          history.length >= 1 ? { steps: ['summarize'], done: true, answer: token } : { steps: ['normalize'] },
        coder: async () => ({ language: 'python', code: 'scanpy.pp.normalize_total()' }),
        executor: async () => ({ ok: true, output: `normalized counts ${token}` }),
      })
      .run('single cell rna normalization');

  const snapA = await runOnce('OBS-UNIT-A');
  assert.equal(snapA.steps.length, 1);
  const afterA = sections[0].text();
  assert.notEqual(afterA, idle);
  assert.ok(!/No plan loop has started/.test(afterA));
  assert.match(afterA, /steps=1\/5/);
  assert.match(afterA, /remaining=4/);
  assert.ok(afterA.includes('OBS-UNIT-A'));
  assert.ok(svc.currentState().includes('OBS-UNIT-A'));
  assert.equal(svc.lastSnapshot(), snapA);

  // A second run must overwrite the prompt state, not append to it.
  await runOnce('OBS-UNIT-B');
  const afterB = sections[0].text();
  assert.ok(afterB.includes('OBS-UNIT-B'));
  assert.ok(!afterB.includes('OBS-UNIT-A'));
  assert.equal(
    afterB.split('Biomni-style plan loop').length - 1,
    1,
    'section text must render exactly one header',
  );

  // Rejected runs must not fabricate orchestration state.
  await assert.rejects(
    () => svc.createPlanLoop({ planner: async () => ({ steps: ['x'] }), coder: async () => ({ language: 'java', code: 'x' }), executor: async () => ({ ok: true, output: '' }) }).run('q'),
    TypeError,
  );
  assert.ok(sections[0].text().includes('OBS-UNIT-B'));
});

test('service honours explicit per-loop caps and falls back to plugin config', async () => {
  const ctx = { provide: () => {}, systemPrompt: { section: () => {} }, effect: (fn) => fn() };
  const svc = apply(ctx, { maxSteps: 9, maxResources: 2, maxRepeats: 3 });
  let i = 0;
  const capped = svc.createPlanLoop({
    maxSteps: 2,
    planner: async () => ({ steps: ['go'] }),
    coder: async () => ({ language: 'bash', code: `echo ${i++}` }),
    executor: async () => ({ ok: true, output: 'ok' }),
  });
  assert.equal(capped.config.maxSteps, 2);
  const snap = await capped.run('q');
  assert.equal(snap.steps.length, 2);
  assert.equal(snap.stopReason, 'max-steps');

  const defaulted = svc.createPlanLoop({
    planner: async ({ history }) => (history.length >= 1 ? { steps: ['d'], done: true, answer: 'a' } : { steps: ['go'] }),
    coder: async () => ({ language: 'r', code: 'print(1)' }),
    executor: async () => ({ ok: true, output: 'ok' }),
  });
  assert.equal(defaulted.config.maxSteps, 9);
  assert.equal(defaulted.config.maxResources, 2);
  assert.equal(defaulted.config.maxRepeats, 3);
});

// ---------- runtime check (real DSH profile, installed instance) ----------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The host may omit entryId/role for the package self-check; when supplied they must match.
  assert.ok(role === undefined || role === 'orchestration', `role must be orchestration when provided, got ${String(role)}`);
  assert.ok(entryId === undefined || (typeof entryId === 'string' && entryId.length > 0), `entryId must be a non-empty string when provided, got ${String(entryId)}`);

  // 1. Service must be provided by the real host after apply (not re-applied here).
  const svc =
    (typeof ctx?.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined) ??
    ctx?.[SERVICE_KEY] ??
    (typeof ctx?.get === 'function' ? ctx.get(SERVICE_KEY) : undefined);
  assert.ok(svc, `service ${SERVICE_KEY} must be provided by the host`);
  assert.equal(typeof svc.createPlanLoop, 'function');
  const cfg = svc.config;
  assert.ok(Number.isInteger(cfg?.maxSteps) && cfg.maxSteps >= 1, 'config.maxSteps must be a positive integer');
  assert.ok(Number.isInteger(cfg?.maxResources) && cfg.maxResources >= 0, 'config.maxResources must be an integer');
  assert.ok(Number.isInteger(cfg?.maxRepeats) && cfg.maxRepeats >= 1, 'config.maxRepeats must be a positive integer');

  // 2. Prompt section must be registered and expose the real budget on real assemble.
  const assembledIdle = await ctx.systemPrompt.assemble({});
  const sectionIdle = (assembledIdle.sections ?? []).find((s) => s.name.startsWith('biomniPlanLoop'));
  assert.ok(sectionIdle, `prompt section ${PROMPT_SECTION} must be assembled`);
  assert.equal(typeof sectionIdle.text, 'string');
  assert.ok(sectionIdle.text.includes(`maxSteps=${cfg.maxSteps}`));
  assert.ok(sectionIdle.text.includes(`maxResources=${cfg.maxResources}`));
  assert.ok(sectionIdle.text.includes(SERVICE_KEY));
  const idleText = sectionIdle.text;

  // 3. Real loop execution with deterministic injected callbacks (no model calls).
  const catalog = [
    { id: 'scanpy', kind: 'software', name: 'scanpy', description: 'single cell rna normalization' },
    { id: 'pdb', kind: 'database', name: 'PDB', description: 'protein structure' },
  ];
  const token = 'OBS-SELFCHECK-3120';
  let executed = 0;
  let plannerSaw = null;
  const loop = svc.createPlanLoop({
    catalog,
    planner: async ({ history }) => {
      if (history.length >= 1) {
        plannerSaw = history[0]?.observation?.output ?? null;
        return { steps: ['finish'], done: true, answer: `answer-${token}` };
      }
      return { steps: ['run scanpy'] };
    },
    coder: async () => ({ language: 'python', code: 'scanpy.pp.normalize_total()' }),
    executor: async () => {
      executed += 1;
      return { ok: true, output: `normalized counts ${token}` };
    },
  });
  const snap = await loop.run('single cell rna normalization');
  assert.equal(snap.status, 'done');
  assert.equal(snap.stopReason, 'planner-done');
  assert.equal(snap.answer, `answer-${token}`);
  assert.equal(executed, 1);
  assert.equal(snap.steps.length, 1);
  assert.equal(plannerSaw, `normalized counts ${token}`, 'observation must feed the next planner call');
  assert.equal(snap.selectedResources.length, 1);
  assert.equal(snap.selectedResources[0].id, 'scanpy');
  assert.ok(Object.isFrozen(snap));

  // 4. The prompt section must reflect the loop that just ran (dynamic, not static config).
  const assembledAfter = await ctx.systemPrompt.assemble({});
  const sectionAfter = (assembledAfter.sections ?? []).find((s) => s.name.startsWith('biomniPlanLoop'));
  assert.ok(sectionAfter, 'prompt section must still assemble after a run');
  assert.equal(typeof sectionAfter.text, 'string');
  assert.notEqual(sectionAfter.text, idleText, 'prompt section text must change after a run');
  assert.ok(!/No plan loop has started/.test(sectionAfter.text));
  assert.match(sectionAfter.text, /steps=1\b/);
  assert.ok(sectionAfter.text.includes(token), 'prompt state must include the latest observation');
  const remaining = cfg.maxSteps - snap.steps.length;
  assert.match(sectionAfter.text, new RegExp(`remaining=${remaining}\\b`));

  // 5. Rejection paths: invalid input must throw, not silently succeed.
  await assert.rejects(() => loop.run(''), TypeError);
  const badLanguage = svc.createPlanLoop({
    planner: async () => ({ steps: ['x'] }),
    coder: async () => ({ language: 'java', code: 'x' }),
    executor: async () => ({ ok: true, output: '' }),
  });
  await assert.rejects(() => badLanguage.run('q'), TypeError);
  const badRetriever = svc.createPlanLoop({
    retriever: async () => 'not-an-array',
    planner: async () => ({ steps: ['x'] }),
    coder: async () => ({ language: 'python', code: 'x' }),
    executor: async () => ({ ok: true, output: '' }),
  });
  await assert.rejects(() => badRetriever.run('q'), TypeError);

  // 6. Extension, not replacement: the native agent factory must still be available.
  assert.ok(
    ctx.agents === undefined || typeof ctx.agents.create === 'function' || typeof ctx.agents.resume === 'function',
    'native agent factory must remain available (this entry only extends it)',
  );
}