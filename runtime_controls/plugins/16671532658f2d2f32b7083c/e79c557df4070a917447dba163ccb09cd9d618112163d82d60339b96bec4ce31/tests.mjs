// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  createCaseState,
  transitionStage,
  appendLog,
  perceive,
  selectNextAction,
  isFinished,
  applyToolOutcome,
  runController,
  renderStatus,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('systemPrompt'));
});

test('createCaseState initializes all stages pending', () => {
  const s = createCaseState('case-1');
  assert.equal(s.caseId, 'case-1');
  assert.equal(s.finished, false);
  for (const stage of ['extract', 'annotate', 'fda', 'recs']) {
    assert.equal(s.stages[stage].status, 'pending');
    assert.equal(s.stages[stage].attempts, 0);
  }
});

test('createCaseState rejects invalid input', () => {
  assert.throws(() => createCaseState(''), /caseId/);
  assert.throws(() => createCaseState(42), /caseId/);
  assert.throws(() => createCaseState('c', { maxAttempts: 0 }), /maxAttempts/);
  assert.throws(() => createCaseState('c', { maxAttempts: 1.5 }), /maxAttempts/);
});

test('transitionStage does not mutate input', () => {
  const s = createCaseState('c');
  const next = transitionStage(s, 'extract', 'completed');
  assert.equal(s.stages.extract.status, 'pending');
  assert.equal(next.stages.extract.status, 'completed');
  assert.notEqual(s, next);
});

test('transitionStage increments attempts on requires-reexecution', () => {
  let s = createCaseState('c');
  s = transitionStage(s, 'extract', 'requires-reexecution', { error: 'boom' });
  assert.equal(s.stages.extract.status, 'requires-reexecution');
  assert.equal(s.stages.extract.attempts, 1);
  assert.equal(s.stages.extract.lastError, 'boom');
  s = transitionStage(s, 'extract', 'requires-reexecution', { error: 'again' });
  assert.equal(s.stages.extract.attempts, 2);
});

test('transitionStage rejects unknown stage and status', () => {
  const s = createCaseState('c');
  assert.throws(() => transitionStage(s, 'nope', 'completed'), /unknown stage/);
  assert.throws(() => transitionStage(s, 'extract', 'done'), /unknown status/);
});

test('appendLog assigns sequential seq and does not mutate', () => {
  const s = createCaseState('c');
  const a = appendLog(s, { action: 'x' });
  const b = appendLog(a, { action: 'y' });
  assert.equal(s.log.length, 0);
  assert.equal(a.log.length, 1);
  assert.equal(b.log.length, 2);
  assert.equal(b.log[0].seq, 0);
  assert.equal(b.log[1].seq, 1);
  assert.throws(() => appendLog(s, {}), /action/);
});

test('perceive reports statuses', () => {
  let s = createCaseState('c');
  s = transitionStage(s, 'extract', 'completed');
  const p = perceive(s);
  assert.equal(p.extract, 'completed');
  assert.equal(p.annotate, 'pending');
});

test('selectNextAction respects dependencies', () => {
  const s = createCaseState('c');
  const d = selectNextAction(s);
  assert.equal(d.action, 'run');
  assert.equal(d.stage, 'extract');
});

test('selectNextAction skips completed stages', () => {
  let s = createCaseState('c');
  s = transitionStage(s, 'extract', 'completed');
  const d = selectNextAction(s);
  assert.equal(d.action, 'run');
  assert.equal(d.stage, 'annotate');
});

// Paper topology: annotate->extract, recs->annotate+fda, fda independent of extract.
// Exhausting extract's retry budget must not mask the still-runnable independent fda.
test('selectNextAction runs independent fda when extract retry budget is exhausted', () => {
  let s = createCaseState('c', { maxAttempts: 1 });
  s = transitionStage(s, 'extract', 'requires-reexecution', { error: 'e' });
  const d = selectNextAction(s);
  assert.equal(d.action, 'run');
  assert.equal(d.stage, 'fda');
  assert.equal(s.stages.extract.attempts, 1);
});

test('selectNextAction reports blocked once only completed stages remain', () => {
  let s = createCaseState('c', { maxAttempts: 1 });
  s = transitionStage(s, 'extract', 'requires-reexecution', { error: 'e' });
  s = applyToolOutcome(s, 'fda', { ok: true });
  const d = selectNextAction(s);
  assert.equal(d.action, 'stop');
  assert.equal(d.reason, 'blocked');
  assert.ok(d.blocked.some((b) => b.stage === 'extract' && b.reason === 'retry-budget-exhausted'));
  assert.ok(d.blocked.some((b) => b.stage === 'annotate' && b.reason === 'dependency-not-completed'));
  assert.ok(d.blocked.some((b) => b.stage === 'recs' && b.reason === 'dependency-not-completed'));
  assert.equal(isFinished(s), false);
});

test('selectNextAction stops when all completed', () => {
  let s = createCaseState('c');
  for (const stage of ['extract', 'annotate', 'fda', 'recs']) {
    s = transitionStage(s, stage, 'completed');
  }
  const d = selectNextAction(s);
  assert.equal(d.action, 'stop');
  assert.equal(d.reason, 'all-stages-completed');
  assert.equal(isFinished(s), true);
});

test('applyToolOutcome marks finished when last stage completes', () => {
  let s = createCaseState('c');
  s = applyToolOutcome(s, 'extract', { ok: true });
  s = applyToolOutcome(s, 'annotate', { ok: true });
  s = applyToolOutcome(s, 'fda', { ok: true });
  assert.equal(s.finished, false);
  s = applyToolOutcome(s, 'recs', { ok: true });
  assert.equal(s.finished, true);
  assert.equal(s.stopReason, 'all-stages-completed');
  assert.equal(s.log.length, 4);
});

test('applyToolOutcome records failure and retries', () => {
  let s = createCaseState('c');
  s = applyToolOutcome(s, 'extract', { ok: false, error: 'network' });
  assert.equal(s.stages.extract.status, 'requires-reexecution');
  assert.equal(s.stages.extract.attempts, 1);
  assert.equal(s.log[0].outcome, 'error');
  const d = selectNextAction(s);
  assert.equal(d.action, 'run');
  assert.equal(d.stage, 'extract');
  assert.equal(d.reason, 'retry');
});

test('runController executes tools in dependency order and terminates', async () => {
  const calls = [];
  const tools = {
    extract: async () => { calls.push('extract'); return { ok: true }; },
    annotate: async () => { calls.push('annotate'); return { ok: true }; },
    fda: async () => { calls.push('fda'); return { ok: true }; },
    recs: async () => { calls.push('recs'); return { ok: true }; },
  };
  const final = await runController(createCaseState('c'), tools);
  assert.deepEqual(calls, ['extract', 'annotate', 'fda', 'recs']);
  assert.equal(final.finished, true);
  assert.equal(final.stopReason, 'all-stages-completed');
});

test('runController retries a failing tool then succeeds', async () => {
  let attempts = 0;
  const tools = {
    extract: async () => {
      attempts += 1;
      return attempts < 2 ? { ok: false, error: 'transient' } : { ok: true };
    },
    annotate: async () => ({ ok: true }),
    fda: async () => ({ ok: true }),
    recs: async () => ({ ok: true }),
  };
  const final = await runController(createCaseState('c'), tools);
  assert.equal(attempts, 2);
  assert.equal(final.finished, true);
  assert.equal(final.stages.extract.attempts, 1);
});

test('runController stops when retry budget exhausted', async () => {
  const tools = {
    extract: async () => ({ ok: false, error: 'always' }),
    annotate: async () => ({ ok: true }),
    fda: async () => ({ ok: true }),
    recs: async () => ({ ok: true }),
  };
  const final = await runController(createCaseState('c', { maxAttempts: 2 }), tools);
  assert.equal(final.finished, true);
  assert.equal(final.stopReason, 'blocked');
  assert.equal(final.stages.extract.attempts, 2);
});

test('runController still executes independent fda, then terminates blocked', async () => {
  const calls = [];
  const final = await runController(createCaseState('c', { maxAttempts: 1 }), {
    extract: async () => { calls.push('extract'); return { ok: false, error: 'forced' }; },
    annotate: async () => { calls.push('annotate'); return { ok: true }; },
    fda: async () => { calls.push('fda'); return { ok: true }; },
    recs: async () => { calls.push('recs'); return { ok: true }; },
  });
  assert.deepEqual(calls, ['extract', 'fda']);
  assert.equal(final.finished, true);
  assert.equal(final.stopReason, 'blocked');
  assert.equal(final.stages.extract.status, 'requires-reexecution');
  assert.equal(final.stages.extract.attempts, 1);
  assert.equal(final.stages.annotate.status, 'pending');
  assert.equal(final.stages.recs.status, 'pending');
  assert.equal(final.stages.fda.status, 'completed');
  assert.ok(final.log.some((entry) => entry.action === 'tool-failed' && entry.stage === 'extract'));
});

test('selectNextAction keeps recs waiting for both annotate and fda', () => {
  let s = createCaseState('c');
  s = transitionStage(s, 'extract', 'completed');
  s = transitionStage(s, 'annotate', 'completed');
  assert.deepEqual(selectNextAction(s), { action: 'run', stage: 'fda', reason: 'pending' });
  s = transitionStage(s, 'fda', 'completed');
  assert.deepEqual(selectNextAction(s), { action: 'run', stage: 'recs', reason: 'pending' });
  s = transitionStage(s, 'recs', 'completed');
  assert.deepEqual(selectNextAction(s), { action: 'stop', stage: null, reason: 'all-stages-completed' });
});

test('runController handles missing tool as failure', async () => {
  const tools = { extract: async () => ({ ok: true }) };
  const final = await runController(createCaseState('c', { maxAttempts: 1 }), tools);
  assert.equal(final.stopReason, 'blocked');
  assert.ok(final.log.some((l) => l.action === 'tool-missing'));
});

test('runController rejects invalid tools and maxSteps', async () => {
  await assert.rejects(() => runController(createCaseState('c'), null), /tools/);
  await assert.rejects(() => runController(createCaseState('c'), {}, { maxSteps: 0 }), /maxSteps/);
});

test('renderStatus includes case id and stage statuses', () => {
  const s = createCaseState('case-9');
  const text = renderStatus(s);
  assert.ok(text.includes('case-9'));
  assert.ok(text.includes('extract=pending'));
  assert.ok(text.includes('finished=false'));
});

test('apply registers prefixed service and prompt section', () => {
  const provided = {};
  const sections = [];
  const fakeCtx = {
    provide(key, value) { provided[key] = value; },
    systemPrompt: {
      section(def) { sections.push(def); },
    },
  };
  const service = apply(fakeCtx, {});
  assert.ok(provided.pgxaiStateOrchestratorService);
  assert.equal(provided.pgxaiStateOrchestratorService, service);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'pgxaiStateOrchestrator-status');
  assert.equal(typeof sections[0].text, 'function');
  assert.equal(sections[0].text(), 'No active orchestration cases.');
  service.createCase('c1');
  assert.ok(sections[0].text().includes('c1'));
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.pgxaiStateOrchestratorService;
  assert.ok(service, 'orchestration service must be provided on real ctx');

  const caseId = `rt-${Date.now()}`;
  const state = service.createCase(caseId);
  assert.equal(state.stages.extract.status, 'pending');

  const first = service.nextAction(caseId);
  assert.equal(first.action, 'run');
  assert.equal(first.stage, 'extract');

  const calls = [];
  const tools = {
    extract: async () => { calls.push('extract'); return { ok: true }; },
    annotate: async () => { calls.push('annotate'); return { ok: true }; },
    fda: async () => { calls.push('fda'); return { ok: true }; },
    recs: async () => { calls.push('recs'); return { ok: true }; },
  };
  const final = await service.run(caseId, tools);
  assert.deepEqual(calls, ['extract', 'annotate', 'fda', 'recs']);
  assert.equal(final.finished, true);
  assert.equal(final.stopReason, 'all-stages-completed');

  const statusText = service.renderStatus(caseId);
  assert.ok(statusText.includes(caseId));
  assert.ok(statusText.includes('finished=true'));

  const blockedId = `rt-blocked-${Date.now()}`;
  service.createCase(blockedId, { maxAttempts: 1 });
  const blockedFinal = await service.run(blockedId, {
    extract: async () => ({ ok: false, error: 'forced failure' }),
  });
  assert.equal(blockedFinal.stopReason, 'blocked');
  assert.equal(blockedFinal.stages.extract.attempts, 1);

  assert.throws(() => service.nextAction('missing-case-id'), /unknown case/);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const texts = [];
    for (const s of assembled.sections || []) {
      if (typeof s.text === 'string') texts.push(s.text);
    }
    for (const c of assembled.contexts || []) {
      if (typeof c.text === 'string') texts.push(c.text);
    }
    const joined = texts.join('\n');
    assert.ok(joined.includes(caseId), 'assembled prompt must reflect live case status');
  }
}
