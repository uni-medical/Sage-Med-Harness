// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  checkToolName,
  createFeedbackState,
  inspectToolResult,
  applyToolResult,
  inspectCandidateAnswer,
  applyFinalAnswer
} from './index.mjs';

test('plugin metadata and exports', function () {
  assert.equal(name, 'evaluation-feedback');
  assert.ok(inject.includes('tools'));
  assert.equal(typeof apply, 'function');
  assert.equal(checkToolName, 'evaluationFeedback_check');
});

test('positive', function () {
  let state = createFeedbackState();
  const partial = applyToolResult(state, {
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 2, n_events_total: 9, n_rows_returned: 2, n_rows_total: 9 }
  });
  assert.equal(partial.decision, 'recheck');
  assert.equal(partial.allowed, false);
  assert.ok(partial.requirements.some(function (r) { return r.kind === 'partial'; }));
  assert.ok(typeof partial.correction === 'string' && partial.correction.includes('max_rows'));
  assert.ok(partial.added.includes('partial'));
  const blocked = applyFinalAnswer(partial.state, 'There are 2 events.');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.requiredActions.includes('partial'));
  const complete = applyToolResult(partial.state, {
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 9, n_events_total: 9, n_rows_returned: 9, n_rows_total: 9 }
  });
  assert.equal(complete.decision, 'ok');
  assert.equal(complete.allowed, true);
  assert.equal(complete.requirements.length, 0);
  assert.ok(complete.cleard.includes('partial'));
  const allowed = applyFinalAnswer(complete.state, 'There are 9 events.');
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.correction, null);

  const video = applyToolResult(createFeedbackState(), {
    toolName: 'query_video_minute',
    text: 'Patient raised arm at 10:02.'
  });
  assert.equal(video.decision, 'recheck');
  assert.ok(video.requirements.some(function (r) { return r.kind === 'video_crosscheck'; }));
  const videoAgain = applyToolResult(video.state, {
    toolName: 'query_video_minute',
    text: 'Second look at the same minute.'
  });
  assert.equal(videoAgain.decision, 'recheck');
  assert.ok(videoAgain.requirements.some(function (r) { return r.kind === 'video_crosscheck'; }));
  const videoCrossed = applyToolResult(videoAgain.state, {
    toolName: 'get_patient_metadata',
    result: { text: 'Admission window 10:00-10:10.' }
  });
  assert.equal(videoCrossed.decision, 'ok');
  assert.equal(videoCrossed.allowed, true);

  const noneBlocked = applyFinalAnswer(createFeedbackState(), 'Conclusion: none.');
  assert.equal(noneBlocked.allowed, false);
  assert.ok(noneBlocked.requiredActions.includes('none_recheck'));
  const noneRechecked = applyToolResult(noneBlocked.state, {
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 1, n_events_total: 1 }
  });
  assert.equal(noneRechecked.decision, 'ok');
  const noneAllowed = applyFinalAnswer(noneRechecked.state, 'Conclusion: none.');
  assert.equal(noneAllowed.allowed, true);
});

test('negative', function () {
  const clean = applyToolResult(createFeedbackState(), {
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 5, n_events_total: 5, n_rows_returned: 5, n_rows_total: 5 }
  });
  assert.equal(clean.decision, 'ok');
  assert.equal(clean.allowed, true);
  assert.equal(clean.correction, null);
  assert.equal(clean.requirements.length, 0);
  assert.equal(clean.added.length, 0);
  const allowed = applyFinalAnswer(clean.state, 'There are 5 hourly reports.');
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.correction, null);
  assert.equal(allowed.requiredActions.length, 0);
});

test('error or empty result requires adjustment and clears on success', function () {
  const errored = applyToolResult(createFeedbackState(), {
    toolName: 'query_rows',
    isError: true,
    result: { content: [] }
  });
  assert.equal(errored.decision, 'recheck');
  assert.ok(errored.requirements.some(function (r) { return r.kind === 'error_empty'; }));
  const empty = applyToolResult(createFeedbackState(), {
    toolName: 'query_rows',
    result: { n_rows_returned: 0, n_rows_total: 0, n_events_returned: 0, n_events_total: 0 }
  });
  assert.equal(empty.decision, 'recheck');
  assert.ok(empty.requirements.some(function (r) { return r.kind === 'error_empty'; }));
  const retried = applyToolResult(errored.state, {
    toolName: 'query_rows',
    result: { n_rows_returned: 1, n_rows_total: 1 }
  });
  assert.equal(retried.decision, 'ok');
  assert.ok(retried.cleard.includes('error_empty'));
});

test('serialized JSON metadata and trunced marker trigger partial requirement', function () {
  const feature = inspectToolResult({
    toolName: 'find_events',
    result: JSON.stringify({ n_events_returned: 3, n_events_total: 8, _truncated: true })
  });
  assert.equal(feature.eventsReturned, 3);
  assert.equal(feature.eventsTotal, 8);
  assert.equal(feature.isTruncated, true);
  assert.equal(feature.isPartial, true);
  const out = applyToolResult(createFeedbackState(), {
    toolName: 'find_events',
    result: JSON.stringify({ n_events_returned: 3, n_events_total: 8, _truncated: true })
  });
  assert.equal(out.decision, 'recheck');
  assert.ok(out.requirements.some(function (r) { return r.kind === 'partial'; }));
});

test('partial requirement is not cleared by a different tool', function () {
  const partial = applyToolResult(createFeedbackState(), {
    toolName: 'list_rows',
    result: { n_rows_returned: 1, n_rows_total: 4 }
  });
  const other = applyToolResult(partial.state, {
    toolName: 'get_patient_metadata',
    result: { text: 'metadata available' }
  });
  assert.equal(other.decision, 'recheck');
  assert.ok(other.requirements.some(function (r) { return r.kind === 'partial'; }));
  const same = applyToolResult(other.state, {
    toolName: 'list_rows',
    result: { n_rows_returned: 4, n_rows_total: 4 }
  });
  assert.equal(same.decision, 'ok');
  assert.equal(same.allowed, true);
});

test('candidate answer detection covers none and non-none statements', function () {
  assert.equal(inspectCandidateAnswer('none').assertsNone, true);
  assert.equal(inspectCandidateAnswer('No events were found.').assertsNone, true);
  assert.equal(inspectCandidateAnswer('The patient had 4 events.').assertsNone, false);
  assert.equal(inspectCandidateAnswer({ conclusion: 'none' }).assertsNone, true);
});

test('final answer is blocked while another requirement remains', function () {
  const errored = applyToolResult(createFeedbackState(), {
    toolName: 'query_rows',
    isError: true
  });
  const blocked = applyFinalAnswer(errored.state, 'There are 2 events.');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.requiredActions.includes('error_empty'));
});

export async function runtimeCheck(ctx, assert) {
  const uniqueId = function () { return globalThis.crypto.randomUUID(); };
  const run = async function (args, id) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: id, name: checkToolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(function (r) { return r.callId === id; });
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const positiveSession = 'ef-runtime-pos-' + uniqueId();
  let value = await run({
    mode: 'tool_result',
    sessionId: positiveSession,
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 2, n_events_total: 9, n_rows_returned: 2, n_rows_total: 9 }
  }, uniqueId());
  assert.equal(value.decision, 'recheck');
  assert.ok(typeof value.correction === 'string' && value.correction.length > 0);
  assert.ok(value.requirements.some(function (r) { return r.kind === 'partial'; }));
  value = await run({
    mode: 'final_answer',
    sessionId: positiveSession,
    answer: 'There are 2 events.'
  }, uniqueId());
  assert.equal(value.allowed, false);
  assert.ok(value.requiredActions.includes('partial'));
  value = await run({
    mode: 'tool_result',
    sessionId: positiveSession,
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 9, n_events_total: 9, n_rows_returned: 9, n_rows_total: 9 }
  }, uniqueId());
  assert.equal(value.decision, 'ok');
  assert.equal(value.allowed, true);
  assert.equal(value.requirements.length, 0);
  value = await run({
    mode: 'final_answer',
    sessionId: positiveSession,
    answer: 'There are 9 events.'
  }, uniqueId());
  assert.equal(value.allowed, true);

  value = await run({
    mode: 'final_answer',
    sessionId: positiveSession,
    answer: 'none'
  }, uniqueId());
  assert.equal(value.allowed, false);
  assert.ok(value.requiredActions.includes('none_recheck'));
  value = await run({
    mode: 'tool_result',
    sessionId: positiveSession,
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 1, n_events_total: 1 }
  }, uniqueId());
  assert.equal(value.decision, 'ok');
  value = await run({
    mode: 'final_answer',
    sessionId: positiveSession,
    answer: 'none'
  }, uniqueId());
  assert.equal(value.allowed, true);

  const videoSession = 'ef-runtime-video-' + uniqueId();
  value = await run({
    mode: 'tool_result',
    sessionId: videoSession,
    toolName: 'query_video_minute',
    result: { text: 'Patient raised arm at 10:02.' }
  }, uniqueId());
  assert.equal(value.decision, 'recheck');
  assert.ok(value.requirements.some(function (r) { return r.kind === 'video_crosscheck'; }));
  value = await run({
    mode: 'tool_result',
    sessionId: videoSession,
    toolName: 'query_video_minute',
    result: { text: 'Second look at the same minute.' }
  }, uniqueId());
  assert.equal(value.decision, 'recheck');
  value = await run({
    mode: 'tool_result',
    sessionId: videoSession,
    toolName: 'get_patient_metadata',
    result: { text: 'Admission window 10:00-10:10.' }
  }, uniqueId());
  assert.equal(value.decision, 'ok');
  assert.equal(value.allowed, true);
  value = await run({
    mode: 'final_answer',
    sessionId: videoSession,
    answer: 'The patient raised the arm.'
  }, uniqueId());
  assert.equal(value.allowed, true);

  const negativeSession = 'ef-runtime-neg-' + uniqueId();
  value = await run({
    mode: 'tool_result',
    sessionId: negativeSession,
    toolName: 'list_hourly_reports',
    result: { n_events_returned: 4, n_events_total: 4, n_rows_returned: 4, n_rows_total: 4 }
  }, uniqueId());
  assert.equal(value.decision, 'ok');
  assert.equal(value.correction, null);
  assert.equal(value.requirements.length, 0);
  value = await run({
    mode: 'final_answer',
    sessionId: negativeSession,
    answer: 'There are 4 reports.'
  }, uniqueId());
  assert.equal(value.allowed, true);
}