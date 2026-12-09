// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createRunner,
  normalizeConfig,
  routeText,
  majorityVote,
  validateEvidence,
  runSelfConsistencyStage,
  runSingleStage,
  runSubPipeline,
  runFanout,
  mapWithConcurrency,
} from './index.mjs';

const baseCfg = () => ({
  categories: [
    { id: 'alpha', patterns: ['\\balpha\\b'] },
    { id: 'beta', patterns: ['\\bbeta\\b'] },
  ],
  stages: ['detection', 'grading'],
  selfConsistencyStages: ['detection'],
  runs: 3,
  concurrency: 2,
  stageTimeoutMs: 5000,
  tieBreak: 'lowest',
});

// ---------- normalizeConfig ----------
test('normalizeConfig rejects missing categories', () => {
  assert.throws(() => normalizeConfig({}), /categories/);
  assert.throws(() => normalizeConfig({ categories: [] }), /categories/);
});

test('normalizeConfig rejects duplicate category ids', () => {
  assert.throws(
    () => normalizeConfig({ categories: [{ id: 'x', patterns: ['a'] }, { id: 'x', patterns: ['b'] }] }),
    /duplicate/,
  );
});

test('normalizeConfig rejects empty patterns', () => {
  assert.throws(() => normalizeConfig({ categories: [{ id: 'x', patterns: [] }] }), /patterns/);
});

test('normalizeConfig rejects selfConsistencyStages not in stages', () => {
  assert.throws(
    () => normalizeConfig({ categories: [{ id: 'x', patterns: ['a'] }], stages: ['detection'], selfConsistencyStages: ['grading'] }),
    /not in stages/,
  );
});

test('normalizeConfig rejects bad runs/concurrency/timeout', () => {
  const c = { categories: [{ id: 'x', patterns: ['a'] }] };
  assert.throws(() => normalizeConfig({ ...c, runs: 0 }), /runs/);
  assert.throws(() => normalizeConfig({ ...c, concurrency: -1 }), /concurrency/);
  assert.throws(() => normalizeConfig({ ...c, stageTimeoutMs: 0 }), /stageTimeoutMs/);
});

test('normalizeConfig rejects unknown tieBreak', () => {
  assert.throws(
    () => normalizeConfig({ categories: [{ id: 'x', patterns: ['a'] }], tieBreak: 'random' }),
    /tieBreak/,
  );
});

test('normalizeConfig requires priority list for tieBreak=priority', () => {
  assert.throws(
    () => normalizeConfig({ categories: [{ id: 'x', patterns: ['a'] }], tieBreak: 'priority' }),
    /tieBreakPriority/,
  );
});

test('normalizeConfig defaults are applied', () => {
  const cfg = normalizeConfig({ categories: [{ id: 'x', patterns: ['a'] }] });
  assert.deepEqual(cfg.stages, ['detection', 'grading', 'attribution', 'certainty']);
  assert.deepEqual(cfg.selfConsistencyStages, ['detection', 'grading']);
  assert.equal(cfg.runs, 3);
  assert.equal(cfg.concurrency, 4);
  assert.equal(cfg.tieBreak, 'lowest');
});

test('normalizeConfig allows an empty category set only for load-safe defaults', () => {
  assert.throws(() => normalizeConfig({ categories: [] }), /categories/);
  const cfg = normalizeConfig({ categories: [] }, { allowEmptyCategories: true });
  assert.deepEqual(cfg.categories, []);
});

// ---------- routeText ----------
test('routeText matches categories by regex', () => {
  const cfg = normalizeConfig(baseCfg());
  const r = routeText('this mentions alpha only', cfg.categories);
  assert.equal(r.length, 1);
  assert.equal(r[0].id, 'alpha');
});

test('routeText returns empty for no match', () => {
  const cfg = normalizeConfig(baseCfg());
  assert.deepEqual(routeText('nothing here', cfg.categories), []);
});

test('routeText rejects non-string text', () => {
  const cfg = normalizeConfig(baseCfg());
  assert.throws(() => routeText(42, cfg.categories), /text/);
});

test('routeText matches multiple categories', () => {
  const cfg = normalizeConfig(baseCfg());
  const r = routeText('alpha and beta', cfg.categories);
  assert.deepEqual(r.map((x) => x.id).sort(), ['alpha', 'beta']);
});

// ---------- majorityVote ----------
test('majorityVote returns clear winner', () => {
  const r = majorityVote([{ label: 'a' }, { label: 'a' }, { label: 'b' }]);
  assert.equal(r.label, 'a');
  assert.equal(r.tie, false);
  assert.deepEqual(r.counts, { a: 2, b: 1 });
});

test('majorityVote tie-break lowest', () => {
  const r = majorityVote([{ label: 'b' }, { label: 'a' }], 'lowest');
  assert.equal(r.label, 'a');
  assert.equal(r.tie, true);
  assert.equal(r.tieResolvedBy, 'lowest');
});

test('majorityVote tie-break first-seen', () => {
  const r = majorityVote([{ label: 'b' }, { label: 'a' }], 'first-seen');
  assert.equal(r.label, 'b');
  assert.equal(r.tieResolvedBy, 'first-seen');
});

test('majorityVote tie-break priority', () => {
  const r = majorityVote([{ label: 'b' }, { label: 'a' }], 'priority', ['a', 'b']);
  assert.equal(r.label, 'a');
  const r2 = majorityVote([{ label: 'b' }, { label: 'a' }], 'priority', ['b', 'a']);
  assert.equal(r2.label, 'b');
});

test('majorityVote rejects empty votes', () => {
  assert.throws(() => majorityVote([]), /votes/);
});

test('majorityVote rejects vote without label', () => {
  assert.throws(() => majorityVote([{}]), /label/);
});

// ---------- validateEvidence ----------
test('validateEvidence accepts verbatim substring', () => {
  const r = validateEvidence('the quick brown fox', 'quick brown');
  assert.equal(r.ok, true);
});

test('validateEvidence rejects non-verbatim', () => {
  const r = validateEvidence('the quick brown fox', 'slow brown');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-verbatim');
});

test('validateEvidence rejects empty snippet', () => {
  const r = validateEvidence('abc', '');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'empty-snippet');
});

test('validateEvidence rejects overlong snippet', () => {
  const r = validateEvidence('abcdef', 'abcdef', 3);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'snippet-too-long');
});

// ---------- runSelfConsistencyStage ----------
test('runSelfConsistencyStage majority vote', async () => {
  const exec = async ({ runIndex }) => ({ label: runIndex === 2 ? 'b' : 'a', evidence: 'x' });
  const r = await runSelfConsistencyStage(exec, { stage: 'detection', categoryId: 'c' }, 3, 'lowest', null, 1000);
  assert.equal(r.ok, true);
  assert.equal(r.label, 'a');
  assert.equal(r.runs, 3);
});

test('runSelfConsistencyStage propagates executor error', async () => {
  const exec = async () => { throw new Error('boom'); };
  const r = await runSelfConsistencyStage(exec, { stage: 'detection', categoryId: 'c' }, 3, 'lowest', null, 1000);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'boom');
});

test('runSelfConsistencyStage rejects invalid output', async () => {
  const exec = async () => ({ notLabel: true });
  const r = await runSelfConsistencyStage(exec, { stage: 'detection', categoryId: 'c' }, 1, 'lowest', null, 1000);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid-stage-output');
});

test('runSelfConsistencyStage times out', async () => {
  const exec = () => new Promise(() => {});
  const r = await runSelfConsistencyStage(exec, { stage: 'detection', categoryId: 'c' }, 1, 'lowest', null, 20);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'stage-timeout');
});

// ---------- runSingleStage ----------
test('runSingleStage returns label', async () => {
  const exec = async () => ({ label: 'grade2', evidence: 'e', rationale: 'r' });
  const r = await runSingleStage(exec, { stage: 'grading', categoryId: 'c' }, 1000);
  assert.equal(r.ok, true);
  assert.equal(r.label, 'grade2');
  assert.equal(r.runs, 1);
});

// ---------- runSubPipeline ----------
test('runSubPipeline runs stages in order and threads prior', async () => {
  // Single-pass fixture: ordering and prior threading without the
  // self-consistency fan-out on detection.
  const cfg = normalizeConfig({ ...baseCfg(), selfConsistencyStages: [] });
  const seen = [];
  const executors = {
    detection: async ({ prior }) => { seen.push(['detection', prior]); return { label: 'present' }; },
    grading: async ({ prior }) => { seen.push(['grading', prior]); return { label: 'g2' }; },
  };
  const r = await runSubPipeline(cfg, { id: 'alpha', label: 'alpha' }, 'alpha text', executors);
  assert.equal(r.ok, true);
  assert.equal(r.stages.length, 2);
  assert.deepEqual(seen[0], ['detection', {}]);
  assert.deepEqual(seen[1], ['grading', { detection: 'present' }]);
  assert.deepEqual(r.stages.map((s) => s.stage), ['detection', 'grading']);
});

test('runSubPipeline runs self-consistency stage three times before the next stage', async () => {
  const cfg = normalizeConfig(baseCfg());
  const seen = [];
  const executors = {
    detection: async ({ prior, runIndex }) => {
      seen.push(['detection', prior, runIndex]);
      return { label: 'present' };
    },
    grading: async ({ prior }) => { seen.push(['grading', prior]); return { label: 'g2' }; },
  };
  const r = await runSubPipeline(cfg, { id: 'alpha', label: 'alpha' }, 'alpha text', executors);
  assert.equal(r.ok, true);
  assert.deepEqual(seen.slice(0, 3), [
    ['detection', {}, 0],
    ['detection', {}, 1],
    ['detection', {}, 2],
  ]);
  assert.deepEqual(seen[3], ['grading', { detection: 'present' }]);
  assert.equal(r.stages[0].runs, 3);
  assert.equal(r.stages[1].runs, 1);
});

test('runSubPipeline fails on missing executor', async () => {
  const cfg = normalizeConfig(baseCfg());
  const r = await runSubPipeline(cfg, { id: 'alpha', label: 'alpha' }, 'alpha', { detection: async () => ({ label: 'x' }) });
  assert.equal(r.ok, false);
  assert.match(r.error, /missing-executor:grading/);
});

test('runSubPipeline marks invalid evidence', async () => {
  const cfg = normalizeConfig(baseCfg());
  const executors = {
    detection: async () => ({ label: 'present', evidence: 'not in text' }),
    grading: async () => ({ label: 'g1' }),
  };
  const r = await runSubPipeline(cfg, { id: 'alpha', label: 'alpha' }, 'alpha text', executors);
  assert.equal(r.ok, true);
  assert.equal(r.stages[0].evidenceValid, false);
  assert.equal(r.stages[0].evidenceInvalidReason, 'not-verbatim');
});

// ---------- mapWithConcurrency ----------
test('mapWithConcurrency preserves order and respects limit', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (x) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10]);
  assert.ok(peak <= 2);
});

// ---------- runFanout ----------
test('runFanout routes and runs matched categories', async () => {
  const cfg = normalizeConfig(baseCfg());
  const executors = {
    detection: async ({ categoryId }) => ({ label: categoryId === 'alpha' ? 'present' : 'absent' }),
    grading: async () => ({ label: 'g1' }),
  };
  const r = await runFanout(cfg, 'alpha and beta', executors);
  assert.equal(r.ok, true);
  assert.equal(r.results.length, 2);
});

test('runFanout returns no-category-matched', async () => {
  const cfg = normalizeConfig(baseCfg());
  const r = await runFanout(cfg, 'nothing', {});
  assert.equal(r.ok, true);
  assert.equal(r.note, 'no-category-matched');
});

test('service-level tie modes, fanout concurrency, timeout and evidence failure', async () => {
  const tiers = [
    { mode: 'lowest', priority: null, expected: 'alpha' },
    { mode: 'first-seen', priority: null, expected: 'zeta' },
    { mode: 'priority', priority: ['zeta', 'alpha'], expected: 'zeta' },
  ];
  for (const tier of tiers) {
    const runner = createRunner({
      categories: [{ id: 'tie', label: 'Tie', patterns: ['tie'] }],
      stages: ['detection'],
      selfConsistencyStages: ['detection'],
      runs: 2,
      tieBreak: tier.mode,
      ...(tier.priority === null ? {} : { tieBreakPriority: tier.priority }),
      stageTimeoutMs: 1000,
    });
    const out = await runner.run('tie', {
      detection: async ({ runIndex }) => ({ label: ['zeta', 'alpha'][runIndex], rationale: `vote ${runIndex}` }),
    });
    assert.equal(out.ok, true);
    const stage = out.results[0].stages[0];
    assert.equal(stage.tie, true);
    assert.equal(stage.label, tier.expected);
    assert.equal(stage.tieResolvedBy, tier.mode);
    assert.deepEqual(stage.counts, { zeta: 1, alpha: 1 });
  }

  // Bounded concurrency across three matched conditions.
  const concurrentRunner = createRunner({
    categories: [
      { id: 'c1', patterns: ['cough'] },
      { id: 'c2', patterns: ['rash'] },
      { id: 'c3', patterns: ['confusion'] },
    ],
    stages: ['detection'],
    selfConsistencyStages: [],
    runs: 1,
    concurrency: 2,
    stageTimeoutMs: 1000,
  });
  let active = 0;
  let peak = 0;
  const fanout = await concurrentRunner.run('cough rash confusion', {
    detection: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return { label: 'present' };
    },
  });
  assert.equal(fanout.ok, true);
  assert.equal(fanout.results.length, 3);
  assert.equal(peak, 2);
  assert.equal(active, 0);

  // Stage timeout surfaces failedStage and does not hang.
  const timeoutRunner = createRunner({
    categories: [{ id: 'slow', patterns: ['slow'] }],
    stages: ['detection'],
    selfConsistencyStages: [],
    runs: 1,
    concurrency: 1,
    stageTimeoutMs: 30,
  });
  const startedAt = Date.now();
  const timedOut = await timeoutRunner.run('slow', { detection: () => new Promise(() => {}) });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.results[0].failedStage, 'detection');
  assert.match(String(timedOut.results[0].error), /timeout/);
  assert.ok(Date.now() - startedAt < 1500);

  // Fabricated evidence through the caller-scoped factory is reported invalid.
  const evidenceRunner = createRunner({
    categories: [{ id: 'derm', patterns: ['rash'] }],
    stages: ['detection'],
    selfConsistencyStages: [],
    runs: 1,
  });
  const fabricated = await evidenceRunner.run('Rash noted.', {
    detection: async () => ({ label: 'present', evidence: 'not present in the note', rationale: 'x' }),
  });
  assert.equal(fabricated.ok, true);
  assert.equal(fabricated.results[0].stages[0].evidenceValid, false);
  assert.equal(fabricated.results[0].stages[0].evidenceInvalidReason, 'not-verbatim');
});

// ---------- apply ----------
test('apply registers service and exposes run', async () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, effect: () => {} };
  const svc = apply(ctx, baseCfg());
  assert.ok(provided.aegisFanout);
  assert.equal(provided.aegisFanout, svc);
  const r = await svc.run('alpha', {
    detection: async () => ({ label: 'present' }),
    grading: async () => ({ label: 'g1' }),
  });
  assert.equal(r.ok, true);
});

test('apply is load-safe without config', async () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, effect: () => {} };
  const svc = apply(ctx);
  assert.equal(provided.aegisFanout, svc, 'service must be registered before any behaviour is required');
  assert.deepEqual(svc.route('anything'), []);
  const fanout = await svc.run('anything', {});
  assert.equal(fanout.ok, true);
  assert.deepEqual(fanout.results, []);
  assert.equal(typeof svc.create, 'function');

  // The generated install patch supplies {} rather than undefined.
  const svc2 = apply(ctx, {});
  assert.equal(provided.aegisFanout, svc2);
  assert.deepEqual(svc2.route('anything'), []);
});

test('apply rejects explicitly invalid config', () => {
  const ctx = { provide: () => {}, effect: () => {} };
  assert.throws(() => apply(ctx, { categories: [] }), /categories/);
  assert.throws(() => apply(ctx, { categories: [{ id: 'x', patterns: [] }] }), /patterns/);
});

test('createRunner honours caller-supplied categories independently of the install config', async () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, effect: () => {} };
  const svc = apply(ctx, { categories: [{ id: 'installed', patterns: ['installed'] }] });
  assert.equal(svc.route('installed note').length, 1);

  const runner = svc.create({
    categories: [
      { id: 'pulm', label: 'Pulmonary', patterns: ['dyspnea'] },
      { id: 'derm', label: 'Dermatologic', patterns: ['rash'] },
    ],
    stages: ['detection'],
    selfConsistencyStages: [],
    runs: 1,
  });
  assert.equal(typeof runner.route, 'function');
  assert.equal(typeof runner.run, 'function');
  assert.deepEqual(runner.route('dyspnea and rash').map((c) => c.id), ['pulm', 'derm']);
  assert.deepEqual(runner.route('installed note'), []);

  const out = await runner.run('dyspnea', { detection: async () => ({ label: 'present', evidence: 'dyspnea' }) });
  assert.equal(out.ok, true);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].stages[0].evidenceValid, true);

  // The install-time config is untouched by the caller-scoped runner.
  assert.equal(svc.route('installed note').length, 1);
  assert.equal(createRunner(baseCfg()).route('alpha').length, 1);
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('agents'));
});

// ---------- runtimeCheck ----------
// Runs against the host-installed instance (ctx.reflect.get) and the
// caller-scoped factory. It never re-applies the plugin into the host.
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The install-time native contract calls runtimeCheck(ctx, assert) without
  // metadata, so only enforce these fields when the caller supplies them.
  if (role !== undefined) assert.equal(role, 'orchestration');
  assert.ok(ctx, 'ctx required');
  if (entryId !== undefined) assert.match(entryId, /^dsh-plugin:user\/added\/[a-f0-9]{24}$/);
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');

  const service = ctx.reflect.get('aegisFanout');
  assert.ok(service, 'aegisFanout service must be registered by apply()');
  assert.equal(typeof service.route, 'function');
  assert.equal(typeof service.run, 'function');
  assert.deepEqual(service.route('anything at all'), [], 'load-safe default has no categories');

  const cfg = {
    categories: [
      { id: 'pneumonitis', patterns: ['\\bpneumonitis\\b', '\\bdyspnea\\b'] },
      { id: 'hepatitis', patterns: ['\\bhepatitis\\b', '\\btransaminitis\\b'] },
    ],
    stages: ['detection', 'grading'],
    selfConsistencyStages: ['detection'],
    runs: 3,
    concurrency: 2,
    stageTimeoutMs: 2000,
    tieBreak: 'lowest',
  };

  const svc = service.create(cfg);
  assert.equal(typeof svc.route, 'function');
  assert.equal(typeof svc.run, 'function');

  // Real routing behavior: only pneumonitis text matches pneumonitis.
  const routed = svc.route('Patient reports dyspnea and cough.');
  assert.equal(routed.length, 1);
  assert.equal(routed[0].id, 'pneumonitis');
  assert.deepEqual(svc.route('Routine follow-up.'), []);

  // Rejection path: unknown category throws.
  let threw = false;
  try {
    svc.runCategory('nonexistent', 'text', {});
  } catch (e) {
    threw = true;
  }
  assert.equal(threw, true, 'unknown category must throw');

  // Real execution: self-consistency majority vote differs from single run.
  const text = 'Patient reports dyspnea and cough. Pneumonitis suspected.';
  const executors = {
    detection: async ({ runIndex }) => ({
      label: runIndex === 2 ? 'absent' : 'present',
      evidence: 'dyspnea',
      rationale: `run ${runIndex}`,
    }),
    grading: async ({ prior }) => ({
      label: prior.detection === 'present' ? 'grade2' : 'grade0',
      evidence: 'cough',
    }),
  };
  const result = await svc.run(text, executors);
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  const sub = result.results[0];
  assert.equal(sub.ok, true);
  assert.deepEqual(sub.stages.map((s) => s.stage), ['detection', 'grading']);
  assert.equal(sub.stages[0].label, 'present');
  assert.equal(sub.stages[0].runs, 3);
  assert.deepEqual(sub.stages[0].counts, { present: 2, absent: 1 });
  assert.equal(sub.stages[0].evidenceValid, true);
  assert.equal(sub.stages[1].label, 'grade2');
  assert.equal(sub.stages[1].runs, 1);

  // Evidence validation rejects non-verbatim snippet.
  const bad = svc.validateEvidence(text, 'not in note');
  assert.equal(bad.ok, false);

  // Missing executor path.
  const missing = await svc.run(text, { detection: executors.detection });
  assert.equal(missing.ok, false);
  assert.equal(missing.results[0].failedStage, 'grading');

  // No-match short circuit does not invoke executors.
  let calls = 0;
  const none = await svc.run('Routine follow-up.', {
    detection: async () => {
      calls += 1;
      return { label: 'present' };
    },
  });
  assert.equal(none.ok, true);
  assert.equal(calls, 0);

  return { entryId, role, routed: routed.length, stages: sub.stages.length };
}