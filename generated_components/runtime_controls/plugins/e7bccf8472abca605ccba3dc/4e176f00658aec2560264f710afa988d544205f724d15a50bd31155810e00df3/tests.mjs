// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cycleLimits,
  createRunState,
  recordCycle,
  buildWorldQuery,
  buildProposalPrompt,
  buildTaskPrompt,
  normalizeTasks,
  parseProposedTasks,
  extractFinalText
} from './index.mjs';

let fallbackSeq = 0;

function makeId() {
  if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  fallbackSeq += 1;
  return 'orchestration-kosmos-' + fallbackSeq + '-' + Date.now();
}

test('positive', () => {
  const initial = createRunState({
    researchGoal: 'goal-positive',
    worldModelSummaries: ['prior']
  }, { maxTasksPerCycle: 10, maxCycles: 2 });
  const updated = recordCycle(initial, ['first', 'second']);
  assert.equal(updated.cycle, 1);
  assert.equal(updated.stopped, false);
  assert.deepEqual(updated.worldModelSummaries, ['prior', 'first', 'second']);
  const query = buildWorldQuery(updated);
  assert.equal(query.researchGoal, 'goal-positive');
  assert.deepEqual(query.worldModelSummaries, ['prior', 'first', 'second']);
});

test('negative', () => {
  const initial = createRunState({
    researchGoal: 'goal-negative',
    worldModelSummaries: ['prior']
  }, { maxTasksPerCycle: 10, maxCycles: 2 });
  const notAdvanced = recordCycle(initial, []);
  assert.equal(notAdvanced.cycle, 0);
  assert.equal(notAdvanced.stopped, false);
  assert.deepEqual(notAdvanced.worldModelSummaries, ['prior']);
  assert.equal(initial.worldModelSummaries.length, 1);
});

test('caps a completed cycle at ten summaries', () => {
  const state = createRunState({ researchGoal: 'goal-limit' }, { maxTasksPerCycle: 10, maxCycles: 3 });
  const updated = recordCycle(state, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']);
  assert.equal(updated.cycle, 1);
  assert.equal(updated.worldModelSummaries.length, 10);
  assert.equal(updated.worldModelSummaries[9], '10');
  assert.equal(updated.worldModelSummaries.includes('11'), false);
});

test('stops at the configured cycle limit', () => {
  const s0 = createRunState({ researchGoal: 'goal-stop' }, { maxTasksPerCycle: 10, maxCycles: 2 });
  const s1 = recordCycle(s0, ['a']);
  assert.equal(s1.cycle, 1);
  assert.equal(s1.stopped, false);
  const s2 = recordCycle(s1, ['b']);
  assert.equal(s2.cycle, 2);
  assert.equal(s2.stopped, true);
  const s3 = recordCycle(s2, ['c']);
  assert.equal(s3.cycle, 2);
  assert.deepEqual(s3.worldModelSummaries, ['a', 'b']);
});

test('parses task proposals from fenced JSON', () => {
  const nl = String.fromCharCode(10);
  const response = [
    'Here is the plan:',
    '```json',
    JSON.stringify({
      tasks: [
        { kind: 'literature_search', task: 'find papers' },
        { kind: 'data_analysis', task: 'analyze data' }
      ]
    }),
    '```',
    ''
  ].join(nl);
  const tasks = parseProposedTasks(response);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].kind, 'literature_search');
  assert.equal(tasks[0].task, 'find papers');
  assert.equal(tasks[1].kind, 'data_analysis');
  assert.equal(tasks[1].task, 'analyze data');
});

test('returns no tasks for unparsable proposals', () => {
  assert.deepEqual(parseProposedTasks('no json here'), []);
  assert.deepEqual(parseProposedTasks(JSON.stringify({ tasks: [] })), []);
  assert.deepEqual(parseProposedTasks(null), []);
});

test('extracts last assistant text from session history', () => {
  const doc = {
    events: [
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'do task' }] } },
      { type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: 'result summary' }] } }
    ]
  };
  assert.equal(extractFinalText(doc), 'result summary');
});

test('builds prompts from the shared world model', () => {
  const state = createRunState({ researchGoal: 'goal-prompt', worldModelSummaries: ['summary-one'] });
  const taskPrompt = buildTaskPrompt(state, { kind: 'data_analysis', task: 'run analysis' });
  assert.equal(taskPrompt.includes('goal-prompt'), true);
  assert.equal(taskPrompt.includes('summary-one'), true);
  assert.equal(taskPrompt.includes('run analysis'), true);
  const proposalPrompt = buildProposalPrompt(state);
  assert.equal(proposalPrompt.includes('goal-prompt'), true);
  assert.equal(proposalPrompt.includes('summary-one'), true);
});

test('rejects malformed input and clamps the task limit', () => {
  assert.throws(() => createRunState({}), Error);
  const state = createRunState({ researchGoal: 'goal' }, { maxTasksPerCycle: 10 });
  assert.throws(() => recordCycle(state, 'not-an-array'), Error);
  const limits = cycleLimits({ maxTasksPerCycle: 99, maxCycles: 3 });
  assert.equal(limits.maxTasksPerCycle, 10);
  assert.equal(limits.maxCycles, 3);
});

test('normalizes input tasks and caps at ten', () => {
  const tasks = normalizeTasks(['task one', { kind: 'literature_search', task: 'task two' }], 99);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].task, 'task one');
  assert.equal(tasks[1].kind, 'literature_search');
  const many = normalizeTasks(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'], 10);
  assert.equal(many.length, 10);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('orchestrationKosmos');
  assert.ok(service);
  assert.equal(typeof service.begin, 'function');
  assert.equal(typeof service.recordSummaries, 'function');
  assert.equal(typeof service.inspect, 'function');
  const uid = makeId();
  const goal = 'runtime-goal-' + uid;
  let runId = null;
  try {
    const result = await service.recordSummaries({
      researchGoal: goal,
      worldModelSummaries: ['before-' + uid],
      taskSummaries: ['first-' + uid, 'second-' + uid]
    });
    runId = result.runId;
    assert.ok(runId);
    assert.equal(result.cycle, 1);
    assert.equal(result.stopped, false);
    assert.deepEqual(result.worldModelSummaries, ['before-' + uid, 'first-' + uid, 'second-' + uid]);
    assert.ok(result.query);
    assert.equal(result.query.researchGoal, goal);
    assert.deepEqual(result.query.worldModelSummaries, result.worldModelSummaries);
    const observed = service.inspect(runId);
    assert.ok(observed);
    assert.deepEqual(observed.worldModelSummaries, result.worldModelSummaries);
    const noChange = await service.recordSummaries({ runId, taskSummaries: [] });
    assert.equal(noChange.cycle, 1);
    assert.deepEqual(noChange.worldModelSummaries, result.worldModelSummaries);
  } finally {
    if (runId) service.release(runId);
  }
  assert.equal(service.inspect(runId), null);
}