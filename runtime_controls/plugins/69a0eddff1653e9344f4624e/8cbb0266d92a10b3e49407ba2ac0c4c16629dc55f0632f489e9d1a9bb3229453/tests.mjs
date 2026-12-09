// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  ACTIONS,
  createTrajectory,
  nextAction,
  recordReflection,
  recordCode,
  recordExecution,
  recordFix,
  recordReplan,
  recordReport,
  summarize,
} from './index.mjs';

function fresh(options = {}) {
  return createTrajectory({
    hypothesis: 'transcriptional noise increases with age',
    plan: ['inspect metadata', 'score noise per cluster'],
    maxSteps: 2,
    maxFixAttempts: 1,
    ...options,
  });
}

test('exports name and injects the services it reads', () => {
  assert.equal(name, 'cellvoyager-orchestration-loop');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createTrajectory validates blueprint inputs', () => {
  assert.throws(() => createTrajectory({ hypothesis: '', plan: ['a'] }), TypeError);
  assert.throws(() => createTrajectory({ hypothesis: 'h', plan: [] }), TypeError);
  assert.throws(() => createTrajectory({ hypothesis: 'h', plan: ['a', 'a'] }), /duplicate/);
  assert.throws(() => createTrajectory({ hypothesis: 'h', plan: ['a', '  '] }), TypeError);
  assert.throws(() => createTrajectory({ hypothesis: 'h', plan: ['a'], maxSteps: 0 }), TypeError);
  assert.throws(() => createTrajectory({ hypothesis: 'h', plan: ['a'], maxFixAttempts: -1 }), TypeError);
});

test('default budgets are T=8 and F=3', () => {
  const s = createTrajectory({ hypothesis: 'h', plan: ['a', 'b'] });
  assert.equal(s.maxSteps, 8);
  assert.equal(s.maxFixAttempts, 3);
  assert.equal(nextAction(s).action, ACTIONS.REFLECT);
});

test('happy path uses the real code transition instead of editing phase', () => {
  let s = fresh();
  assert.equal(nextAction(s).action, ACTIONS.REFLECT);
  assert.equal(nextAction(s).step, 'inspect metadata');
  assert.equal(nextAction(s).remainingSteps, 2);
  s = recordReflection(s, 'tighten statistics');
  assert.equal(nextAction(s).action, ACTIONS.CODE);
  s = recordCode(s, 'print(adata.shape)');
  assert.equal(nextAction(s).action, ACTIONS.EXECUTE);
  assert.equal(nextAction(s).step, 'inspect metadata');
  s = recordExecution(s, { ok: true, output: 'shape (100, 20)' });
  assert.equal(nextAction(s).action, ACTIONS.REPLAN);
  assert.equal(nextAction(s).lastError, null);
  s = recordReplan(s, ['score noise per cluster']);
  assert.equal(s.stepIndex, 1);
  assert.equal(s.plan.length, 1, 'replan replaces the remaining plan');
  assert.equal(nextAction(s).action, ACTIONS.REFLECT);
  assert.equal(nextAction(s).fixAttemptsLeft, 1, 'fix budget resets per step');
  assert.equal(summarize(s).replans, 1);
});

test('recordCode accepts a structured payload and rejects out-of-phase use', () => {
  let s = recordReflection(fresh(), 'ok');
  s = recordCode(s, { code: 'print(adata.shape)', description: 'inspect metadata' });
  assert.equal(nextAction(s).action, ACTIONS.EXECUTE);
  assert.equal(summarize(s).codes, 1);
  assert.throws(() => recordCode(s, 'again()'), /phase code/);
  assert.throws(() => recordCode(recordReflection(fresh(), 'ok'), '   '), TypeError);
});

test('failed execution consumes F then forces replan', () => {
  let s = createTrajectory({ hypothesis: 'h', plan: ['a'], maxSteps: 1, maxFixAttempts: 2 });
  s = recordReflection(s, 'ok');
  s = recordCode(s, 'run()');
  s = recordExecution(s, { ok: false, error: 'NameError' });
  assert.equal(nextAction(s).action, ACTIONS.FIX);
  assert.equal(nextAction(s).fixAttemptsLeft, 2);
  assert.equal(nextAction(s).lastError, 'NameError');
  s = recordFix(s, { code: 'fixed()' });
  assert.equal(nextAction(s).action, ACTIONS.EXECUTE);
  assert.equal(nextAction(s).fixAttemptsLeft, 1);
  s = recordExecution(s, { ok: false, error: 'ValueError' });
  s = recordFix(s, { code: 'fixed2()' });
  s = recordExecution(s, { ok: false, error: 'third' });
  assert.equal(nextAction(s).action, ACTIONS.REPLAN);
  assert.equal(nextAction(s).fixAttemptsLeft, 0);
  assert.equal(nextAction(s).lastError, 'third');
  assert.throws(() => recordFix(s, { code: 'again()' }), /phase fix/);
  const sum = summarize(s);
  assert.equal(sum.executions, 3);
  assert.equal(sum.failedExecutions, 3);
  assert.equal(sum.fixes, 2);
});

test('fix budget zero goes straight to replan', () => {
  let s = createTrajectory({ hypothesis: 'h', plan: ['a'], maxSteps: 1, maxFixAttempts: 0 });
  s = recordReflection(s, 'ok');
  s = recordCode(s, 'run()');
  s = recordExecution(s, { ok: false, error: 'boom' });
  assert.equal(nextAction(s).action, ACTIONS.REPLAN);
});

test('recordExecution rejects failure without error message', () => {
  let s = recordReflection(fresh(), 'ok');
  s = recordCode(s, 'run()');
  assert.throws(() => recordExecution(s, { ok: false }), TypeError);
  assert.throws(() => recordExecution(s, { ok: false, error: '  ' }), TypeError);
});

test('phase guards reject out-of-order transitions', () => {
  const s = fresh();
  assert.throws(() => recordExecution(s, { ok: true }), /phase execute/);
  assert.throws(() => recordFix(s, { code: 'x' }), /phase fix/);
  assert.throws(() => recordReplan(s, ['b']), /phase replan/);
  assert.throws(() => recordReport(s, 'r'), /report phase/);
  assert.throws(() => recordReflection(recordReflection(s, 'ok'), 'again'), /phase reflect/);
});

test('step budget exhaustion yields a stable report action', () => {
  let s = createTrajectory({ hypothesis: 'h', plan: ['a'], maxSteps: 1 });
  s = recordReflection(s, 'ok');
  s = recordCode(s, 'run()');
  s = recordExecution(s, { ok: true, output: '' });
  s = recordReplan(s, ['b']);
  assert.equal(nextAction(s).action, ACTIONS.REPORT);
  assert.equal(nextAction(s).remainingSteps, 0);
  assert.equal(nextAction(s).step, undefined);
  assert.equal(nextAction(s).action, ACTIONS.REPORT);
  assert.throws(() => recordReport(s, '  '), TypeError);
  s = recordReport(s, 'final summary');
  assert.equal(nextAction(s).action, ACTIONS.DONE);
  assert.equal(summarize(s).finished, true);
  assert.equal(summarize(s).hasReport, true);
});

test('replan rejects empty, duplicate, and blank plans', () => {
  let s = recordReflection(fresh(), 'ok');
  s = recordCode(s, 'run()');
  s = recordExecution(s, { ok: true, output: '' });
  assert.throws(() => recordReplan(s, []), TypeError);
  assert.throws(() => recordReplan(s, ['x', 'x']), /duplicate/);
  assert.throws(() => recordReplan(s, ['x', '  ']), TypeError);
});

test('every transition is pure', () => {
  const snapshot = (s) => JSON.stringify({ summary: summarize(s), action: nextAction(s) });
  let s = fresh();
  const before = snapshot(s);
  const r = recordReflection(s, 'ok');
  recordCode(r, 'run()');
  assert.equal(snapshot(s), before, 'recordReflection must not mutate its input');
  assert.equal(nextAction(s).action, ACTIONS.REFLECT);

  const code = recordCode(r, 'run()');
  const beforeCode = snapshot(r);
  recordExecution(code, { ok: false, error: 'e' });
  assert.equal(snapshot(r), beforeCode, 'recordCode must not mutate its input');
});

test('summarize reports counts', () => {
  let s = fresh({ maxSteps: 2 });
  s = recordReflection(s, 'ok');
  s = recordCode(s, 'run()');
  s = recordExecution(s, { ok: false, error: 'e' });
  s = recordFix(s, { code: 'c' });
  s = recordExecution(s, { ok: true, output: 'o' });
  const sum = summarize(s);
  assert.equal(sum.executions, 2);
  assert.equal(sum.okExecutions, 1);
  assert.equal(sum.failedExecutions, 1);
  assert.equal(sum.fixes, 1);
  assert.equal(sum.reflections, 1);
  assert.equal(sum.finished, false);
});

test('apply registers the service and an unconditional guidance section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (n, v) => { provided[n] = v; },
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const svc = apply(ctx);
  assert.ok(provided.cellvoyagerLoopService);
  assert.equal(typeof provided.cellvoyagerLoopService.createTrajectory, 'function');
  assert.equal(typeof provided.cellvoyagerLoopService.recordCode, 'function');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'cellvoyagerLoopGuidance');
  assert.ok(sections[0].text.trim().length > 0);
  assert.ok(/cellvoyager/i.test(sections[0].text));
  assert.equal(svc, provided.cellvoyagerLoopService);
});

function resolveService(ctx) {
  if (ctx && typeof ctx.get === 'function') {
    for (const candidate of ['cellvoyagerLoopService', 'cellvoyagerService', 'cellvoyagerOrchestrationService']) {
      try {
        const value = ctx.get(candidate);
        if (value && typeof value.createTrajectory === 'function') return value;
      } catch {
        /* keep looking */
      }
    }
  }
  return apply(ctx);
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'real host ctx is required');
  const svc = resolveService(ctx);

  for (const method of [
    'createTrajectory',
    'nextAction',
    'recordReflection',
    'recordCode',
    'recordExecution',
    'recordFix',
    'recordReplan',
    'recordReport',
    'summarize',
  ]) {
    assert.equal(typeof svc[method], 'function', 'service must expose ' + method);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const guidance = (assembled.sections || []).filter((s) =>
      /cellvoyager/i.test(String(s.name || '') + ' ' + String(s.text || '')),
    );
    assert.ok(guidance.length >= 1, 'guidance section must reach the real system prompt');
    assert.ok(guidance.some((s) => typeof s.text === 'string' && s.text.trim().length > 0));
  }

  let s = svc.createTrajectory({
    hypothesis: 'noise vs age',
    plan: ['load', 'score'],
    maxSteps: 2,
    maxFixAttempts: 1,
  });
  assert.equal(svc.nextAction(s).action, 'reflect');
  s = svc.recordReflection(s, 'add pseudobulk');
  assert.equal(svc.nextAction(s).action, 'code');
  s = svc.recordCode(s, 'print(adata)');
  assert.equal(svc.nextAction(s).action, 'execute');
  s = svc.recordExecution(s, { ok: false, error: 'KeyError: adata' });
  assert.equal(svc.nextAction(s).action, 'fix');
  s = svc.recordFix(s, { code: 'adata = load()' });
  s = svc.recordExecution(s, { ok: true, output: 'ok' });
  assert.equal(svc.nextAction(s).action, 'replan');
  s = svc.recordReplan(s, ['score']);
  assert.equal(s.stepIndex, 1);
  assert.equal(svc.nextAction(s).action, 'reflect');

  assert.throws(() => svc.recordExecution(s, { ok: true }), /phase execute/);
  assert.throws(() => svc.createTrajectory({ hypothesis: 'h', plan: [] }), TypeError);

  const sum = svc.summarize(s);
  assert.equal(sum.executions, 2);
  assert.equal(sum.fixes, 1);
  assert.equal(sum.replans, 1);
}