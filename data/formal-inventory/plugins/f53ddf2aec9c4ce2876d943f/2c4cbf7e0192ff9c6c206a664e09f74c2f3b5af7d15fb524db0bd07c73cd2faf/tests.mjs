// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject, createOrchestrator, __test__ } from './index.mjs';

const {
  planGoal,
  topologicalOrder,
  reasonerAssemble,
  classifyFailure,
  reflectOnFailure,
  criticEvaluate,
  nextPhase,
  summarizeForPrompt,
  tokenize,
  goalAligned,
  assistantTextOf,
} = __test__;

const SESSION = { id: 'session-unit-1' };
const OTHER_SESSION = { id: 'session-unit-2' };

/** Drive the real orchestrator with the same session-event shapes the host emits. */
function drive(driver, session, event) {
  driver.handleEvent(session, event);
}

function startTurn(session, turn) {
  return { type: 'turn/start', data: { turn } };
}

function assistantMessage(text) {
  return {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] }, stream: [] },
  };
}

function endTurn(turn, reason) {
  return { type: 'turn/end', data: { turn, reason } };
}

test('plugin exports name and systemPrompt injection', () => {
  assert.equal(name, 'biolab-hier-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('planGoal orders tasks topologically and rejects cycles', () => {
  const plan = planGoal('g', [
    { id: 'b', goal: 'second', assignee: 'executor', dependsOn: ['a'] },
    { id: 'a', goal: 'first', assignee: 'planner' },
  ]);
  assert.deepEqual(plan.order, ['a', 'b']);
  assert.equal(plan.phase, 'assign');
  assert.throws(
    () =>
      planGoal('g', [
        { id: 'a', goal: 'x', assignee: 'planner', dependsOn: ['b'] },
        { id: 'b', goal: 'y', assignee: 'planner', dependsOn: ['a'] },
      ]),
    /cycle/,
  );
});

test('planGoal rejects duplicate ids, unknown deps, bad assignee, empty goal', () => {
  assert.throws(() => planGoal('', [{ id: 'a', goal: 'x', assignee: 'planner' }]), /goal/);
  assert.throws(() => planGoal('g', []), /subgoals/);
  assert.throws(() => planGoal('g', [{ id: 'a', goal: 'x', assignee: 'nobody' }]), /assignee/);
  assert.throws(
    () => planGoal('g', [{ id: 'a', goal: 'x', assignee: 'planner', dependsOn: ['zzz'] }]),
    /unknown subgoal/,
  );
  assert.throws(
    () =>
      planGoal('g', [
        { id: 'a', goal: 'x', assignee: 'planner' },
        { id: 'a', goal: 'y', assignee: 'planner' },
      ]),
    /duplicate/,
  );
});

test('topologicalOrder is deterministic for independent tasks', () => {
  const order = topologicalOrder([
    { id: 'c', goal: 'c', assignee: 'planner', dependsOn: [] },
    { id: 'a', goal: 'a', assignee: 'planner', dependsOn: [] },
    { id: 'b', goal: 'b', assignee: 'planner', dependsOn: [] },
  ]);
  assert.deepEqual(order, ['a', 'b', 'c']);
});

test('reasonerAssemble reports missing tasks and collects modules', () => {
  const plan = { tasks: [{ id: 'a' }, { id: 'b' }] };
  const res = reasonerAssemble(plan, [{ taskId: 'a', modules: ['m1', 'm2'] }]);
  assert.deepEqual(res.missingTasks, ['b']);
  assert.equal(res.coherent, false);
  assert.deepEqual(res.modules, ['m1', 'm2']);
  assert.throws(() => reasonerAssemble(plan, [{ taskId: 'zzz' }]), /unknown task/);
  assert.throws(() => reasonerAssemble(plan, [{ taskId: 'a' }, { taskId: 'a' }]), /duplicate/);
});

test('classifyFailure maps messages and kinds', () => {
  assert.equal(classifyFailure({ kind: 'timeout' }), 'timeout');
  assert.equal(classifyFailure('Traceback: SyntaxError'), 'code-error');
  assert.equal(classifyFailure('model mismatch detected'), 'model-mismatch');
  assert.equal(classifyFailure('invalid payload'), 'invalid-input');
  assert.equal(classifyFailure(null), 'unknown');
  assert.equal(classifyFailure('something odd'), 'unknown');
});

test('reflectOnFailure chooses fix actions and aborts when exhausted', () => {
  assert.equal(reflectOnFailure({ error: 'SyntaxError' }, 1).action, 'revise-code');
  assert.equal(reflectOnFailure({ error: 'model mismatch' }, 1).action, 'substitute-model');
  assert.equal(reflectOnFailure({ error: 'timeout' }, 1, { maxAttemptsPerTask: 3 }).action, 'retry');
  const exhausted = reflectOnFailure({ error: 'timeout' }, 3, { maxAttemptsPerTask: 3 });
  assert.equal(exhausted.action, 'abort');
  assert.equal(exhausted.exhausted, true);
});

test('criticEvaluate accepts when all criteria pass and replans otherwise', () => {
  const criteria = [
    { kind: 'structural', name: 'hasShape', check: (v) => v === true },
    { kind: 'statistical', name: 'pValue', check: (v) => typeof v === 'number' && v < 0.05 },
  ];
  const ok = criticEvaluate(criteria, { hasShape: true, pValue: 0.01 });
  assert.equal(ok.decision, 'accept');
  const bad = criticEvaluate(criteria, { hasShape: true, pValue: 0.5 });
  assert.equal(bad.decision, 'replan');
  assert.deepEqual(bad.failed.map((f) => f.name), ['pValue']);
  assert.throws(() => criticEvaluate([], {}), /criteria/);
  assert.throws(() => criticEvaluate([{ kind: 'bogus', name: 'x' }], {}), /kind/);
});

test('nextPhase enforces legal transitions', () => {
  assert.equal(nextPhase({ phase: 'execute' }, 'succeeded'), 'critic');
  assert.equal(nextPhase({ phase: 'execute' }, 'failed'), 'reflect');
  assert.equal(nextPhase({ phase: 'critic' }, 'replan'), 'replan');
  assert.throws(() => nextPhase({ phase: 'done' }, 'planned'), /invalid transition/);
  assert.throws(() => nextPhase({ phase: 'nope' }, 'planned'), /unknown phase/);
});

test('summarizeForPrompt includes phase, goal, order and last failure', () => {
  const text = summarizeForPrompt({
    phase: 'reflect',
    goal: 'design antibody',
    order: ['a', 'b'],
    replans: 1,
    failures: [{ kind: 'timeout', action: 'retry' }],
  });
  assert.match(text, /phase=reflect/);
  assert.match(text, /goal=design antibody/);
  assert.match(text, /order=a>b/);
  assert.match(text, /lastFailure=timeout:retry/);
});

test('assistantTextOf and goalAligned gate the critic semantic criterion', () => {
  assert.equal(assistantTextOf({ role: 'assistant', content: [{ type: 'text', text: 'abc' }, { type: 'tool-call' }] }), 'abc');
  assert.equal(assistantTextOf({ content: 'plain' }), 'plain');
  assert.equal(assistantTextOf(null), '');
  assert.deepEqual(tokenize('Prioritize the antibody targets for TNFSF11'), ['prioritize', 'antibody', 'targets', 'tnfsf11']);
  assert.equal(goalAligned('we prioritized the antibody targets', 'prioritize antibody targets for TNFSF11'), true);
  assert.equal(goalAligned('Recorded the failed attempt.', 'prioritize antibody targets for TNFSF11'), false);
  assert.equal(goalAligned('', 'prioritize antibody targets'), false);
});

test('service drives full happy path and replan budget', () => {
  const { service } = createOrchestrator({ maxReplans: 1 });
  assert.match(summarizeForPrompt(service.getState()), /^phase=plan/);
  service.plan('g', [{ id: 'a', goal: 'x', assignee: 'executor' }]);
  const asm = service.assemble([{ taskId: 'a', modules: ['m'] }]);
  assert.equal(asm.coherent, true);
  service.recordSuccess('a');
  const crit = service.critique([{ kind: 'semantic', name: 'ok', check: (v) => v === 1 }], { ok: 0 });
  assert.equal(crit.decision, 'replan');
  assert.equal(crit.phase, 'assign');
  assert.equal(crit.replans, 1);
  // Legal replan loop: re-assign, execute, then accept through to done.
  service.assemble([{ taskId: 'a', modules: ['m'] }]);
  service.recordSuccess('a');
  const accepted = service.critique([{ kind: 'semantic', name: 'ok', check: (v) => v === 1 }], { ok: 1 });
  assert.equal(accepted.decision, 'accept');
  assert.equal(accepted.phase, 'report');
  assert.equal(service.report('summary'), 'done');
  const state = service.getState();
  assert.deepEqual(
    state.messages.map((m) => m.kind),
    ['plan', 'assign', 'execute', 'critic', 'assign', 'execute', 'critic', 'report'],
  );
  assert.deepEqual(
    state.messages.map((m) => m.seq),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
});

test('replan budget exhaustion aborts instead of looping forever', () => {
  const { service } = createOrchestrator({ maxReplans: 0 });
  service.plan('g', [{ id: 'a', goal: 'x', assignee: 'executor' }]);
  service.assemble([{ taskId: 'a', modules: ['m'] }]);
  service.recordSuccess('a');
  const crit = service.critique([{ kind: 'structural', name: 'ok', check: () => false }], { ok: false });
  assert.equal(crit.decision, 'replan');
  assert.equal(crit.phase, 'aborted');
  assert.throws(() => service.recordSuccess('a'), /invalid transition aborted/);
});

test('host turn events advance the orchestration state machine', () => {
  const { service, driver } = createOrchestrator();
  service.plan('prioritize antibody targets for TNFSF11', [
    { id: 'mine', goal: 'prioritize candidate antibody targets', assignee: 'planner' },
    { id: 'rank', goal: 'rank the targets', assignee: 'reasoner', dependsOn: ['mine'] },
  ]);
  service.assemble([
    { taskId: 'mine', modules: ['ranking'] },
    { taskId: 'rank', modules: ['table'] },
  ]);
  const base = service.getState().messages.length;
  assert.equal(service.getState().phase, 'execute');

  // A completed turn whose output does not address the goal is rejected by the critic.
  drive(driver, SESSION, startTurn(SESSION, 1));
  drive(driver, SESSION, assistantMessage('Recorded the failed attempt; continuing.'));
  drive(driver, SESSION, endTurn(1, { kind: 'completed' }));
  let state = service.getState();
  assert.equal(state.messages.length, base + 2);
  assert.equal(state.messages[base].kind, 'execute');
  assert.deepEqual(state.messages[base].payload, { taskId: 'mine', ok: true });
  assert.equal(state.messages[base + 1].kind, 'critic');
  assert.equal(state.messages[base + 1].payload.decision, 'replan');
  assert.deepEqual(state.messages[base + 1].payload.failed, ['goalAligned']);
  assert.equal(state.phase, 'assign');
  assert.equal(state.replans, 1);

  // A turn of an unrelated session must not move the pipeline.
  const beforeForeign = service.getState();
  const foreign = { id: 'session-other' };
  drive(driver, foreign, startTurn(foreign, 1));
  drive(driver, foreign, endTurn(1, { kind: 'completed' }));
  assert.deepEqual(service.getState(), beforeForeign);

  // Re-assign, then a host-reported model failure is classified, reflected, and retried.
  service.assemble([
    { taskId: 'mine', modules: ['ranking'] },
    { taskId: 'rank', modules: ['table'] },
  ]);
  const beforeFailure = service.getState().messages.length;
  drive(driver, SESSION, startTurn(SESSION, 2));
  drive(driver, SESSION, endTurn(2, { kind: 'error', error: { message: 'inference timed out' } }));
  state = service.getState();
  assert.equal(state.messages.length, beforeFailure + 2);
  assert.deepEqual(state.messages[beforeFailure].payload, { taskId: 'rank', ok: false });
  assert.equal(state.messages[beforeFailure + 1].kind, 'reflect');
  assert.deepEqual(state.failures, [{ taskId: 'rank', kind: 'timeout', action: 'retry', attempt: 1 }]);
  assert.equal(state.phase, 'execute');
  assert.match(summarizeForPrompt(state), /lastFailure=timeout:retry/);
  assert.match(driver.getLog().join('|'), /turn 1 completed task mine -> assign/);
  assert.match(driver.getLog().join('|'), /turn 2 failed task rank \(timeout\/retry\) -> execute/);
});

/** Join the assembled prompt contexts into one searchable snapshot. */
function assemblyText(assembly) {
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  return contexts.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n');
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx required');
  const service = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('biolabHierOrchService') : undefined;
  assert.ok(service, 'biolabHierOrchService must be provided by the plugin');
  for (const method of ['getState', 'plan', 'assemble', 'recordSuccess', 'recordFailure', 'critique', 'report']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable on the real host`);
  }

  const planned = service.plan('prioritize antibody targets for TNFSF11', [
    { id: 'mine', goal: 'prioritize candidate antibody targets', assignee: 'planner' },
    { id: 'rank', goal: 'rank the prioritized targets', assignee: 'reasoner', dependsOn: ['mine'] },
  ]);
  assert.deepEqual(planned.order, ['mine', 'rank'], 'planning must follow dependsOn ordering');

  const assembled = service.assemble([
    { taskId: 'mine', modules: ['antibody-ranking'] },
    { taskId: 'rank', modules: ['ranking-table'] },
  ]);
  assert.equal(assembled.coherent, true, 'a complete reasoning assignment must be coherent');
  assert.equal(service.getState().phase, 'execute');

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = assemblyText(before);
  assert.ok(
    Array.isArray(before.contexts) && before.contexts.some((c) => c.name === 'biolabHierOrchState'),
    'the plugin must contribute the biolabHierOrchState prompt context',
  );
  assert.match(beforeText, /\[biolab-hier-orchestrator\] current orchestration state:/);
  assert.match(beforeText, /phase=execute/);
  assert.match(beforeText, /order=mine>rank/);
  assert.equal(
    beforeText.split('[biolab-hier-orchestrator] current orchestration state:').length - 1,
    1,
    'the state snapshot must be assembled exactly once',
  );

  // The host — not this check — must advance the pipeline: one real session turn
  // that ends while the pipeline executes has to change phase and append messages.
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'sessions service required');
  const cwd = typeof process.cwd() === 'function' && process.cwd().startsWith('/') ? process.cwd() : '/tmp';
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(session && typeof session.append === 'function', 'created session must accept appends');

  const messagesBefore = service.getState().messages.length;
  const phaseBefore = service.getState().phase;
  session.append('turn/start', { turn: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const afterTurn = service.getState();
  assert.ok(afterTurn.messages.length > messagesBefore, 'the host turn must append orchestration messages');
  assert.equal(afterTurn.phase !== phaseBefore, true, 'the host turn must move the pipeline phase');
  assert.equal(afterTurn.messages[messagesBefore].kind, 'execute');
  assert.deepEqual(afterTurn.messages[messagesBefore].payload, { taskId: 'mine', ok: true });
  assert.equal(afterTurn.messages[messagesBefore + 1].kind, 'critic');

  // Re-assign and let a host-reported failure reach the reflection stage.
  service.assemble([
    { taskId: 'mine', modules: ['antibody-ranking'] },
    { taskId: 'rank', modules: ['ranking-table'] },
  ]);
  assert.equal(service.getState().phase, 'execute');
  const beforeFailure = service.getState().messages.length;
  session.append('turn/start', { turn: 2 });
  session.append('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'inference timed out' } } });
  const failed = service.getState();
  assert.equal(failed.messages.length, beforeFailure + 2);
  assert.equal(failed.messages[beforeFailure + 1].kind, 'reflect');
  assert.deepEqual(failed.failures, [{ taskId: 'rank', kind: 'timeout', action: 'retry', attempt: 1 }]);
  assert.equal(failed.phase, 'execute');

  const afterFailureText = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.match(afterFailureText, /phase=execute/);
  assert.match(afterFailureText, /lastFailure=timeout:retry/);

  // A turn of a different real session must not advance the bound pipeline.
  const other = ctx.sessions.create(undefined, { meta: { cwd } });
  other.append('turn/start', { turn: 1 });
  other.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.deepEqual(service.getState(), failed, 'unbound sessions must not advance the pipeline');

  const detached = service.getState();
  detached.order.push('injected');
  detached.messages.length = 0;
  assert.deepEqual(service.getState().order, ['mine', 'rank'], 'getState() must return a detached snapshot');
  assert.ok(service.getState().messages.length > 0);

  assert.throws(() => service.plan('', []), /goal/);
  assert.throws(() => service.recordSuccess(''), /taskId/);
  assert.throws(() => service.assemble([{ taskId: 'missing' }]), /unknown task/);
}