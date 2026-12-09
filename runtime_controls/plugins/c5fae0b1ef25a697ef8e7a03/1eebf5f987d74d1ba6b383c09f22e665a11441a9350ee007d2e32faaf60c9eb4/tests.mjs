// LOCKED: false
// LOCKED: false
// Self-tests (node:test) plus the host-behavior checks used by the install probe
// and by formal admission: runtimeCheck(ctx, assert, helpers) runs against a real
// DSH profile context; integrationCheck drives a real Agent task through runTask.

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  __internals,
  name,
  inject,
  apply,
  clamp01,
  weightedVote,
  runDebate,
  selectiveAccuracy,
  mcnemar,
  rubricCheck,
  boundedRetry,
  classifyEvent,
  summarizeSession,
  isSessionPolicyRecord,
} from './index.mjs';

const {PREFIX, SERVICE, SECTION} = __internals;

const REPEATED_ARGUMENTS = JSON.stringify({description: 'repeat the identical probe', command: "printf 'repeat-probe'"});
const MISSING_WORKDIR = '/medea-eval-feedback-nonexistent-probe-workdir';

function textOfMessage(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block && block.type === 'text').map((block) => block.text || '').join('\n');
}

function textOfRequest(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.filter((message) => message && message.role === 'system').map(textOfMessage).join('\n');
}

function nativeToolResult(toolCallId, isError, text) {
  return {
    turn: 1,
    step: 1,
    message: {
      id: 'tool-result-' + toolCallId,
      role: 'tool',
      source: {kind: 'tool', callId: toolCallId},
      toolCallId,
      isError,
      content: [{type: 'text', text}],
    },
  };
}

// ---------- deterministic self-tests ----------

test('clamp01 bounds confidences', () => {
  assert.equal(clamp01(-1), 0);
  assert.equal(clamp01(2), 1);
  assert.equal(clamp01(0.25), 0.25);
  assert.equal(clamp01(Number.NaN), 0);
});

test('weightedVote weights by confidence and needs a strict majority', () => {
  const ruled = weightedVote([{choice: 'keep', confidence: 0.9}, {choice: 'revise', confidence: 0.4}]);
  assert.equal(ruled.winner, 'keep');
  assert.equal(ruled.consensus, true);
  assert.ok(Math.abs(ruled.totalWeight - 1.3) < 1e-9);
  const tied = weightedVote([{choice: 'beta', confidence: 0.5}, {choice: 'alpha', confidence: 0.5}]);
  assert.equal(tied.consensus, false);
  assert.equal(tied.scores.alpha, 0.5);
  assert.equal(tied.scores.beta, 0.5);
});

test('runDebate stops at the bounded round count', () => {
  const resolved = runDebate(
    [{choice: 'x', confidence: 0.6}, {choice: 'y', confidence: 0.6}],
    2,
    () => [{choice: 'x', confidence: 0.8}, {choice: 'y', confidence: 0.2}],
  );
  assert.equal(resolved.rounds, 1);
  assert.equal(resolved.winner, 'x');
  assert.equal(resolved.consensus, true);
  const stuck = runDebate(
    [{choice: 'x', confidence: 0.6}, {choice: 'y', confidence: 0.6}],
    2,
    () => [{choice: 'x', confidence: 0.6}, {choice: 'y', confidence: 0.6}],
  );
  assert.equal(stuck.rounds, 2);
  assert.equal(stuck.consensus, false);
});

test('selectiveAccuracy excludes abstentions from the accuracy denominator', () => {
  const scored = selectiveAccuracy([{correct: true}, {correct: false}, {abstain: true}, {correct: true}]);
  assert.ok(Math.abs(scored.accuracy - 2 / 3) < 1e-9);
  assert.equal(scored.abstentionRate, 0.25);
  assert.equal(scored.nScored, 3);
  const allAbstain = selectiveAccuracy([{abstain: true}, {abstain: true}]);
  assert.equal(allAbstain.accuracy, null);
  assert.equal(allAbstain.abstentionRate, 1);
});

test('mcnemar counts discordant pairs of non-abstaining predictions', () => {
  const paired = mcnemar(
    [{correct: true}, {correct: false}, {abstain: true}, {correct: true}],
    [{correct: false}, {correct: true}, {correct: true}, {correct: true}],
  );
  assert.equal(paired.n01, 1);
  assert.equal(paired.n10, 1);
  assert.equal(paired.statistic, 0);
  assert.equal(paired.valid, true);
  const none = mcnemar([{correct: true}], [{correct: true}]);
  assert.equal(none.statistic, null);
  assert.equal(none.valid, false);
});

test('rubricCheck reports failed rule ids and boundedRetry stops at the limit', () => {
  const rubric = rubricCheck({value: 5}, {rules: [
    {id: 'positive', test: (candidate) => candidate.value > 0},
    {id: 'small', test: (candidate) => candidate.value < 3},
  ]});
  assert.equal(rubric.passed, false);
  assert.deepEqual(rubric.failures, ['small']);
  let calls = 0;
  const retried = boundedRetry(() => {
    calls += 1;
    return {passed: calls === 2};
  }, 5);
  assert.equal(retried.passed, true);
  assert.equal(retried.attempts, 2);
  const exhausted = boundedRetry(() => ({passed: false}), 3);
  assert.equal(exhausted.passed, false);
  assert.equal(exhausted.attempts, 3);
});

test('classifyEvent reads the native failed tool result, not a tool/error event', () => {
  assert.equal(classifyEvent({type: 'tool/result', data: nativeToolResult('c1', true, 'boom')}), 'tool-failure');
  assert.equal(classifyEvent({type: 'tool/result', data: nativeToolResult('c2', false, 'ok')}), null);
  assert.equal(classifyEvent({type: 'turn/error'}), 'turn-failure');
  assert.equal(classifyEvent({type: 'compaction/failed'}), 'compaction-failure');
  assert.equal(classifyEvent({type: 'step/start'}), null);
  assert.equal(classifyEvent(null), null);
});

test('summarizeSession keys repetition on tool name plus arguments', () => {
  const events = [
    {type: 'turn/start', data: {turn: 1}},
    {type: 'step/start', data: {turn: 1, step: 1}},
    {type: 'tool/call', data: {turn: 1, step: 1, callId: 'a', name: 'bash', arguments: REPEATED_ARGUMENTS}},
    {type: 'tool/result', data: nativeToolResult('a', true, 'spawn ENOENT')},
    {type: 'step/end', data: {turn: 1, step: 1}},
    {type: 'step/start', data: {turn: 1, step: 2}},
    {type: 'tool/call', data: {turn: 1, step: 2, callId: 'b', name: 'bash', arguments: REPEATED_ARGUMENTS}},
    {type: 'tool/result', data: nativeToolResult('b', false, 'repeat-probe')},
    {type: 'step/end', data: {turn: 1, step: 2}},
    {type: 'turn/end', data: {turn: 1}},
    {type: 'turn/start', data: {turn: 2}},
    {type: 'turn/end', data: {turn: 2}},
  ];
  const summary = summarizeSession(events);
  assert.equal(summary.turns, 2);
  assert.equal(summary.steps, 2);
  assert.equal(summary.toolCalls, 2);
  assert.equal(summary.toolFailures, 1);
  assert.equal(summary.repeatedToolCalls, 1);
  assert.equal(summary.emptyTurns, 1);
  assert.deepEqual(summary.failures, ['tool-failure']);
});

test('execution events are separated from the environment records of Agent construction', () => {
  assert.equal(isSessionPolicyRecord({type: 'permission/preset', data: {preset: 'workspace-write'}}), true);
  assert.equal(isSessionPolicyRecord({type: 'sandbox/mode', data: {mode: 'workspace-write'}}), true);
  assert.equal(isSessionPolicyRecord({type: 'approval/policy', data: {policy: 'ask'}}), true);
  assert.equal(isSessionPolicyRecord({type: 'turn/start', data: {turn: 1}}), false);
  assert.equal(isSessionPolicyRecord({type: 'tool/result', data: nativeToolResult('a', true, 'boom')}), false);
  assert.equal(isSessionPolicyRecord(null), false);
  assert.equal(isSessionPolicyRecord({}), false);

  const environmentRecords = [
    {type: 'permission/preset', data: {preset: 'workspace-write'}},
    {type: 'sandbox/mode', data: {mode: 'workspace-write'}},
    {type: 'approval/policy', data: {policy: 'ask'}},
  ];
  const executionEvents = [
    {type: 'turn/start', data: {turn: 1}},
    {type: 'step/start', data: {turn: 1, step: 1}},
    {type: 'step/end', data: {turn: 1, step: 1}},
    {type: 'turn/end', data: {turn: 1}},
  ];
  const summary = summarizeSession([...environmentRecords, ...executionEvents]);
  assert.equal(summary.turns, 1);
  assert.equal(summary.steps, 1);
  assert.equal(summary.toolCalls, 0);
  assert.deepEqual(summary.failures, []);
});

test('plugin exports expected metadata', () => {
  assert.equal(name, 'medea-eval-feedback');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
  assert.equal(PREFIX, 'medeaEvalFeedback');
  assert.equal(SERVICE, 'medeaEvalFeedbackService');
  assert.equal(SECTION, 'medeaEvalFeedbackStatus');
});

// ---------- real-profile behavior check (install probe) ----------

/**
 * Data: the real DSH profile context; Algorithm: append a native event sequence to
 * a real Session created through ctx.sessions.create, then read the plugin service,
 * the prompt section, and the metric methods. No fake context is constructed.
 */
export async function runtimeCheck(ctx, assertCheck) {
  assertCheck.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the installed DSH context');
  assertCheck.equal(typeof ctx.reflect?.get, 'function', 'runtimeCheck must run inside a real DSH context');
  const service = ctx.reflect.get(SERVICE);
  assertCheck.ok(service && typeof service === 'object', "plugin must provide '" + SERVICE + "' through ctx.provide");
  for (const method of ['getSummary', 'getEvents', 'evaluateRubric', 'retryWithRubric', 'selectiveAccuracy', 'mcnemar', 'vote', 'debate', 'snapshot']) {
    assertCheck.equal(typeof service[method], 'function', 'service must expose ' + method + '()');
  }

  const cwd = process.cwd();
  const session = ctx.sessions.create(undefined, {meta: {cwd}});
  assertCheck.ok(session && typeof session.append === 'function', 'runtimeCheck must use a real DSH Session');
  assertCheck.equal(session.header && session.header.cwd, cwd, 'the probe Session must carry the workspace cwd');

  // Environment records the host commits while constructing the Agent: they carry the
  // policy an Agent runs under, not what it did, so the execution log must skip them.
  session.append('permission/preset', {preset: 'workspace-write'});
  session.append('sandbox/mode', {mode: 'workspace-write'});
  session.append('approval/policy', {policy: 'ask'});

  session.append('turn/start', {turn: 1});
  session.append(
    'user/message',
    {id: 'msg-user-1', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'Evaluate the current run.'}]},
    {surfaceOp: 'append'},
  );
  session.append('step/start', {turn: 1, step: 1});
  session.append('tool/call', {turn: 1, step: 1, callId: 'call-a', name: 'bash', arguments: REPEATED_ARGUMENTS});
  session.append('tool/result', nativeToolResult('call-a', true, 'spawn bash ENOENT'), {surfaceOp: 'append'});
  session.append('step/end', {turn: 1, step: 1});
  session.append('step/start', {turn: 1, step: 2});
  session.append('tool/call', {turn: 1, step: 2, callId: 'call-b', name: 'bash', arguments: REPEATED_ARGUMENTS});
  session.append('tool/result', nativeToolResult('call-b', false, 'repeat-probe'), {surfaceOp: 'append'});
  session.append('step/end', {turn: 1, step: 2});
  session.append('turn/end', {turn: 1, reason: {kind: 'completed'}});
  session.append('turn/start', {turn: 2});
  session.append('turn/end', {turn: 2, reason: {kind: 'completed'}});

  const observedTypes = service.getEvents(session).map((event) => event.type);
  const expectedTypes = [
    'turn/start', 'user/message', 'step/start', 'tool/call', 'tool/result', 'step/end',
    'step/start', 'tool/call', 'tool/result', 'step/end', 'turn/end', 'turn/start', 'turn/end',
  ];
  assertCheck.equal(
    JSON.stringify(observedTypes),
    JSON.stringify(expectedTypes),
    'getEvents(session) must return every execution event in commit order and skip the environment records appended during Agent construction',
  );

  const summary = service.getSummary(session);
  assertCheck.equal(summary.turns, 2, 'two native turns must be counted');
  assertCheck.equal(summary.steps, 2, 'two native steps must be counted');
  assertCheck.equal(summary.toolCalls, 2, 'two native tool calls must be counted');
  assertCheck.equal(summary.toolFailures, 1, 'the native failed tool result must be counted');
  assertCheck.equal(summary.repeatedToolCalls, 1, 'the identical repeated call must be counted once');
  assertCheck.equal(summary.emptyTurns, 1, 'the second turn entered no step');
  assertCheck.ok(Array.isArray(summary.failures) && summary.failures.length > 0, 'the failed native tool result must be classified');
  assertCheck.equal(JSON.stringify(service.getSummary()), JSON.stringify(summary), 'getSummary() must expose the same live state');
  assertCheck.equal(JSON.stringify(service.snapshot().lastSummary), JSON.stringify(summary), 'snapshot().lastSummary must match the live summary');

  const assembled = await ctx.systemPrompt.assemble({});
  const section = Array.isArray(assembled && assembled.sections) ? assembled.sections.find((entry) => entry.name === SECTION) : undefined;
  assertCheck.ok(section, "the system prompt must contain section '" + SECTION + "'");
  const text = typeof section.text === 'string' ? section.text : '';
  for (const token of ['Evaluation feedback', 'turns=2', 'steps=2', 'toolCalls=2', 'toolFailures=1', 'repeatedToolCalls=1', 'emptyTurns=1']) {
    assertCheck.ok(text.includes(token), "section text must include '" + token + "'; observed " + JSON.stringify(text));
  }
  assertCheck.ok(!/failures=none/.test(text), 'the section must list a failure marker instead of failures=none');

  const selective = service.selectiveAccuracy([{correct: true}, {correct: false}, {abstain: true}, {correct: true}]);
  assertCheck.ok(Math.abs(selective.accuracy - 2 / 3) < 1e-9 && selective.abstentionRate === 0.25 && selective.nScored === 3, 'selectiveAccuracy must exclude abstentions');
  const paired = service.mcnemar(
    [{correct: true}, {correct: false}, {abstain: true}, {correct: true}],
    [{correct: false}, {correct: true}, {correct: true}, {correct: true}],
  );
  assertCheck.ok(paired.n01 === 1 && paired.n10 === 1 && paired.statistic === 0 && paired.valid === true, 'mcnemar must score discordant pairs');
  const voted = service.vote([{choice: 'keep', confidence: 0.9}, {choice: 'revise', confidence: 0.4}]);
  assertCheck.ok(voted.winner === 'keep' && voted.consensus === true, 'vote must honour confidence weighting and the 0.5 threshold');
  let reassessments = 0;
  const debated = service.debate(
    [{choice: 'x', confidence: 0.6}, {choice: 'y', confidence: 0.6}],
    () => {
      reassessments += 1;
      return [{choice: 'x', confidence: 0.8}, {choice: 'y', confidence: 0.2}];
    },
  );
  assertCheck.ok(debated.rounds === 1 && debated.winner === 'x' && debated.consensus === true && reassessments === 1, 'debate must stop once consensus is reached');
  const rubric = service.evaluateRubric({value: 5}, {rules: [
    {id: 'positive', test: (candidate) => candidate.value > 0},
    {id: 'small', test: (candidate) => candidate.value < 3},
  ]});
  assertCheck.equal(rubric.passed, false, 'the rubric must reject an out-of-range candidate');
  assertCheck.equal(JSON.stringify(rubric.failures), '["small"]', 'the rubric must report the failed rule id');
  let attempts = 0;
  const retried = service.retryWithRubric((attempt) => {
    attempts = attempt;
    return {passed: attempt >= 2};
  });
  assertCheck.ok(retried.passed === true && retried.attempts === 2 && attempts === 2, 'retryWithRubric must stop at the first passing attempt');
  const bounded = service.retryWithRubric(() => ({passed: false}));
  assertCheck.ok(bounded.passed === false && bounded.attempts === 3, 'retryWithRubric must stop at the default of three attempts');

  return {ok: true};
}

// ---------- real Agent-task check (formal admission phase) ----------

/**
 * Data: the probe deterministic runTask helper and the real Agent loop; Algorithm:
 * drive one successful bash turn and one genuinely failing bash turn, then read the
 * service against the Agent's own session and the model-visible prompt section.
 */
export async function integrationCheck(ctx, assertCheck, helpers = {}) {
  const {runTask} = helpers;
  if (typeof runTask !== 'function') return runtimeCheck(ctx, assertCheck, helpers);

  const service = ctx.reflect.get(SERVICE);
  assertCheck.ok(service && typeof service.getSummary === 'function', "the plugin must provide '" + SERVICE + "'");
  const bash = ctx.tools.get('bash');
  assertCheck.ok(bash && bash.parameters, 'the probe profile must expose the native bash tool');

  let live = null;
  const first = await runTask({
    prompt: 'Run one bash probe and report the result.',
    responses: [{tool: 'bash', arguments: {command: "printf 'evaluation-probe'", description: 'probe live evaluation feedback'}}, 'probe finished'],
    after: (agent) => {
      live = {
        events: service.getEvents(agent.session).map((event) => event.type),
        summary: service.getSummary(agent.session),
      };
    },
  });
  assertCheck.equal(first.requests.length, 2, 'the task must take one tool step and one final text step');
  assertCheck.ok(live && live.events.length === first.events.length, 'the service must observe every native session event of the task');
  assertCheck.equal(live.summary.turns, 1, 'the task is one turn');
  assertCheck.equal(live.summary.toolCalls, 1, 'the task made one native tool call');
  assertCheck.equal(live.summary.toolFailures, 0, 'the successful probe must not report a tool failure');
  const firstPrompt = textOfRequest(first.requests[first.requests.length - 1]);
  assertCheck.match(firstPrompt, /Evaluation feedback/, 'the model-visible prompt must carry the evaluation feedback section');
  assertCheck.match(firstPrompt, /turns=1/, 'the section must reflect the live turn count');
  assertCheck.match(firstPrompt, /toolCalls=1/, 'the section must reflect the real tool call');
  assertCheck.match(firstPrompt, /toolFailures=0/, 'the section must not invent failures for a successful call');

  let failureLive = null;
  const failureRun = await runTask({
    prompt: 'Re-run the probe in the missing workspace and report the failure.',
    responses: [
      {tool: 'bash', arguments: {command: "printf 'unreachable'", description: 'probe a genuine failing tool result', workdir: MISSING_WORKDIR}},
      'failure reported',
    ],
    after: (agent) => {
      failureLive = {
        events: service.getEvents(agent.session).map((event) => event.type),
        summary: service.getSummary(agent.session),
      };
    },
  });
  const failed = failureRun.events.filter((event) => event.type === 'tool/result');
  assertCheck.equal(failed.length, 1, 'the failing probe must record exactly one native tool/result');
  assertCheck.equal(failed[0].data.message.isError, true, 'the missing workspace must produce a genuine failed tool result');
  assertCheck.ok(failureLive && failureLive.events.length === failureRun.events.length, 'the service must observe every native session event of the failing task');
  assertCheck.equal(failureLive.summary.toolFailures, 1, 'the service must count the real native failed tool result');
  assertCheck.equal(failureLive.summary.turns, 1, 'the failing task must still be one real turn');
  const failurePrompt = textOfRequest(failureRun.requests[failureRun.requests.length - 1]);
  assertCheck.match(failurePrompt, /toolFailures=1/, 'the section must report the real native tool failure');
  assertCheck.match(failurePrompt, /failures=(?!none)/, 'the section must list a failure marker instead of failures=none');
}