// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  SUBMIT_TOOL_NAME,
  normalizeEvaluation,
  transitionEvaluation,
  buildFeedbackMessage,
  parseToolResultContent,
  parseEvaluationArgument,
  evaluationRoleForTool,
  interpretSessionEvent
} from './index.mjs';

const initial = () => ({ candidateId: 'cand-1', revision: 0, pendingFeedback: null, passed: false });

test('positive', () => {
  const before = initial();
  const step = transitionEvaluation(before, { candidateId: 'cand-1', passed: false, feedback: 'missing required section' });
  assert.equal(step.result.injected, true, 'failure must inject feedback');
  assert.equal(step.result.redo, true, 'failure must request local redo');
  assert.equal(step.result.passed, false);
  assert.equal(step.result.revision, 1);
  assert.equal(step.state.revision, 1);
  assert.equal(step.state.candidateId, 'cand-1');
  assert.equal(step.state.pendingFeedback, step.result.feedbackMessage);
  assert.ok(step.result.feedbackMessage.includes('missing required section'), 'feedback detail preserved');
  assert.ok(step.result.feedbackMessage.includes('cand-1'), 'candidate id preserved');

  const calls = Object.create(null);
  const callEvent = interpretSessionEvent({ type: 'tool/call', data: { callId: 'call-1', name: 'quality-check' } }, calls, {});
  assert.equal(callEvent.kind, 'tool-call');
  assert.equal(callEvent.callId, 'call-1');
  assert.equal(callEvent.toolName, 'quality-check');
  calls[callEvent.callId] = callEvent.toolName;
  const resultEvent = interpretSessionEvent({
    type: 'tool/result',
    data: { message: { toolCallId: 'call-1', content: JSON.stringify({ candidateId: 'cand-1', passed: false, feedback: 'missing required section' }), isError: false } }
  }, calls, {});
  assert.equal(resultEvent.kind, 'evaluation');
  const eventStep = transitionEvaluation(before, resultEvent.evaluation);
  assert.equal(eventStep.result.injected, true);
  assert.equal(eventStep.state.revision, 1);
});

test('negative', () => {
  const before = initial();
  const step = transitionEvaluation(before, { candidateId: 'cand-1', passed: true });
  assert.equal(step.result.injected, false);
  assert.equal(step.result.redo, false);
  assert.equal(step.result.passed, true);
  assert.equal(step.result.feedbackMessage, null);
  assert.equal(step.state.revision, 0);
  assert.equal(step.state.pendingFeedback, null);
  assert.equal(step.state.passed, true);

  const calls = Object.create(null);
  calls['call-2'] = 'weather-report';
  const ignored = interpretSessionEvent({
    type: 'tool/result',
    data: { message: { toolCallId: 'call-2', content: 'sunny', isError: false } }
  }, calls, {});
  assert.equal(ignored.kind, 'ignore');
});

test('revision loop and clearing on pass', () => {
  const first = transitionEvaluation(initial(), { candidateId: 'cand-x', passed: false, feedback: 'fix one' });
  const second = transitionEvaluation(first.state, { candidateId: 'cand-x', passed: false, feedback: 'fix two' });
  assert.equal(second.state.revision, 2);
  assert.ok(second.result.feedbackMessage.includes('fix two'));
  const final = transitionEvaluation(second.state, { candidateId: 'cand-x', passed: true });
  assert.equal(final.result.injected, false);
  assert.equal(final.result.passed, true);
  assert.equal(final.state.revision, 2);
  assert.equal(final.state.pendingFeedback, null);
});

test('improvement feedback triggers even when pass flag is true', () => {
  const step = transitionEvaluation(initial(), { candidateId: 'cand-1', passed: true, feedback: 'clarify paragraph' });
  assert.equal(step.result.injected, true);
  assert.equal(step.result.redo, true);
  assert.equal(step.state.revision, 1);
  assert.ok(step.result.feedbackMessage.includes('clarify paragraph'));
});

test('candidate change resets revision', () => {
  const previous = { candidateId: 'cand-a', revision: 3, pendingFeedback: 'old', passed: false };
  const step = transitionEvaluation(previous, { candidateId: 'cand-b', passed: false, feedback: 'new' });
  assert.equal(step.state.candidateId, 'cand-b');
  assert.equal(step.state.revision, 1);
});

test('normalization combines issues and feedback text', () => {
  const normalized = normalizeEvaluation({ passed: false, issues: ['missing unit', 'no stats'], comments: 'revise section' });
  assert.equal(normalized.passed, false);
  assert.ok(normalized.feedback.includes('missing unit'));
  assert.ok(normalized.feedback.includes('no stats'));
  assert.ok(normalized.feedback.includes('revise section'));
  const plain = normalizeEvaluation('please fix citation');
  assert.equal(plain.passed, null);
  assert.equal(plain.feedback, 'please fix citation');
  const status = normalizeEvaluation({ status: 'FAIL' });
  assert.equal(status.passed, false);
});

test('tool content parsing and argument parsing', () => {
  const blockParsed = parseToolResultContent([{ type: 'text', text: JSON.stringify({ passed: true, feedback: '' }) }]);
  assert.equal(blockParsed.passed, true);
  const fromJson = parseEvaluationArgument('{"passed":false,"feedback":"bad"}');
  assert.equal(fromJson.passed, false);
  assert.equal(fromJson.feedback, 'bad');
  const plain = parseEvaluationArgument('please add details');
  assert.equal(plain.feedback, 'please add details');
  let invalidThrow = false;
  try {
    parseEvaluationArgument(42);
  } catch (_error) {
    invalidThrow = true;
  }
  assert.equal(invalidThrow, true);
});

test('tool routing excludes own submit tool and respects configured lists', () => {
  assert.equal(evaluationRoleForTool('quality-review', {}), 'reviewer');
  assert.equal(evaluationRoleForTool('rule-checker', {}), 'checker');
  assert.equal(evaluationRoleForTool('weather-report', {}), null);
  assert.equal(evaluationRoleForTool(SUBMIT_TOOL_NAME, {}), null);
  assert.equal(evaluationRoleForTool('custom-eval', { evaluationTools: ['custom-eval'] }), 'checker');
  assert.equal(evaluationRoleForTool('rule-checker', { evaluationTools: ['custom-eval'] }), null);
  const calls = Object.create(null);
  calls['own-1'] = SUBMIT_TOOL_NAME;
  const own = interpretSessionEvent({
    type: 'tool/result',
    data: { message: { toolCallId: 'own-1', content: JSON.stringify({ passed: false, feedbackMessage: 'x' }), isError: false } }
  }, calls, {});
  assert.equal(own.kind, 'ignore');
});

test('review plain text and checker error are evaluation inputs', () => {
  const reviewCalls = Object.create(null);
  reviewCalls['r1'] = 'quality-review';
  const reviewEvent = interpretSessionEvent({
    type: 'tool/result',
    data: { message: { toolCallId: 'r1', content: 'please clarify this paragraph', isError: false } }
  }, reviewCalls, {});
  assert.equal(reviewEvent.kind, 'evaluation');
  const reviewStep = transitionEvaluation(initial(), reviewEvent.evaluation);
  assert.equal(reviewStep.result.injected, true);

  const checkCalls = Object.create(null);
  checkCalls['c1'] = 'rule-checker';
  const errorEvent = interpretSessionEvent({
    type: 'tool/result',
    data: { message: { toolCallId: 'c1', content: 'runtime error: missing variable', isError: true } }
  }, checkCalls, {});
  assert.equal(errorEvent.kind, 'evaluation');
  const errorStep = transitionEvaluation(initial(), errorEvent.evaluation);
  assert.equal(errorStep.result.injected, true);
  assert.ok(errorStep.result.feedbackMessage.includes('missing variable'));
});

export async function runtimeCheck(ctx, assert) {
  const probeId = 'probeval-' + randomUUID();
  const candidateId = 'candidate-' + probeId;

  const executeTool = async (suffix, args) => {
    const callId = probeId + '-' + suffix;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: SUBMIT_TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool batch result must exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const failed = await executeTool('fail', {
    evaluation: { candidateId, passed: false, feedback: 'missing required detail' }
  });
  assert.equal(failed.candidateId, candidateId);
  assert.equal(failed.injected, true);
  assert.equal(failed.redo, true);
  assert.equal(failed.revision, 1);
  assert.equal(failed.passed, false);
  assert.ok(typeof failed.feedbackMessage === 'string' && failed.feedbackMessage.includes('missing required detail'), 'feedback detail must drive next turn');

  const passed = await executeTool('pass', {
    evaluation: { candidateId, passed: true }
  });
  assert.equal(passed.injected, false);
  assert.equal(passed.redo, false);
  assert.equal(passed.revision, 1);
  assert.equal(passed.passed, true);
  assert.equal(passed.feedbackMessage, null);
}
