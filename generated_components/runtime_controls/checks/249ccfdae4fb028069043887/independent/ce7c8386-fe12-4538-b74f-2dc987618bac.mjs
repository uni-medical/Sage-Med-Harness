function unwrap(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function decodeCallArguments(call) {
  if (!call || !call.data) return {};
  const raw = call.data.arguments;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    return {};
  }
}

function eventContainsText(event, needle) {
  if (!event || !event.data) return false;
  try {
    return JSON.stringify(event.data).indexOf(needle) >= 0;
  } catch (error) {
    return false;
  }
}

function requestContains(requests, needle) {
  if (!Array.isArray(requests)) return false;
  return requests.some(function (request) {
    try {
      if (typeof request === 'string') return request.indexOf(needle) >= 0;
      return JSON.stringify(request).indexOf(needle) >= 0;
    } catch (error) {
      return false;
    }
  });
}

function firstRequestIndexContaining(requests, needle) {
  if (!Array.isArray(requests)) return -1;
  for (let index = 0; index < requests.length; index += 1) {
    if (requestContains([requests[index]], needle)) return index;
  }
  return -1;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const toolName = 'evaluationFeedback_check';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions));
  const definition = definitions.find(function (item) { return item && item.name === toolName; });
  assert.ok(definition, 'evaluationFeedback_check must be registered');
  assert.ok(definition.parameters && typeof definition.parameters === 'object');
  const uniqueId = function () { return globalThis.crypto.randomUUID(); };
  const executeCheck = async function (args) {
    const callId = uniqueId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results));
    const hit = batch.results.find(function (entry) { return entry && entry.callId === callId; });
    assert.ok(hit);
    const item = hit.result;
    assert.ok(item);
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : undefined);
    assert.ok(item.value !== undefined && item.value !== null);
    return item.value;
  };
  const hasRequirementKind = function (requirements, kind) {
    return Array.isArray(requirements) && requirements.some(function (entry) { return entry && entry.kind === kind; });
  };

  const partialSession = 'ef-partial-' + uniqueId();
  const partial = await executeCheck({ mode: 'tool_result', sessionId: partialSession, toolName: 'list_hourly_reports', result: { n_events_returned: 2, n_events_total: 7, n_rows_returned: 2, n_rows_total: 7 } });
  assert.equal(partial.decision, 'recheck');
  assert.equal(partial.allowed, false);
  assert.ok(hasRequirementKind(partial.requirements, 'partial'));
  assert.ok(Array.isArray(partial.added) && partial.added.includes('partial'));
  assert.ok(typeof partial.correction === 'string' && partial.correction.includes('Narrow the filter or time window (or raise max_rows)'));

  const partialBlocked = await executeCheck({ mode: 'final_answer', sessionId: partialSession, answer: 'There are 2 events.' });
  assert.equal(partialBlocked.decision, 'block');
  assert.equal(partialBlocked.allowed, false);
  assert.ok(Array.isArray(partialBlocked.requiredActions) && partialBlocked.requiredActions.includes('partial'));
  assert.ok(typeof partialBlocked.correction === 'string' && partialBlocked.correction.includes('max_rows'));

  const isolated = await executeCheck({ mode: 'final_answer', sessionId: 'ef-isolated-' + uniqueId(), answer: 'There are 2 events.' });
  assert.equal(isolated.decision, 'allow');
  assert.equal(isolated.allowed, true);
  assert.ok(Array.isArray(isolated.requiredActions) && isolated.requiredActions.length === 0);

  const partialComplete = await executeCheck({ mode: 'tool_result', sessionId: partialSession, toolName: 'list_hourly_reports', result: { n_events_returned: 7, n_events_total: 7, n_rows_returned: 7, n_rows_total: 7 } });
  assert.equal(partialComplete.decision, 'ok');
  assert.equal(partialComplete.allowed, true);
  assert.ok(Array.isArray(partialComplete.requirements) && partialComplete.requirements.length === 0);
  assert.ok(Array.isArray(partialComplete.cleard) && partialComplete.cleard.includes('partial'));
  const partialAllowed = await executeCheck({ mode: 'final_answer', sessionId: partialSession, answer: 'There are 7 events.' });
  assert.equal(partialAllowed.decision, 'allow');
  assert.equal(partialAllowed.allowed, true);

  const trunced = await executeCheck({ mode: 'tool_result', sessionId: 'ef-truncated-' + uniqueId(), toolName: 'find_events', result: { _truncated: true, items: [{ id: 'a' }] } });
  assert.equal(trunced.decision, 'recheck');
  assert.ok(hasRequirementKind(trunced.requirements, 'partial'));
  assert.ok(typeof trunced.correction === 'string' && trunced.correction.includes('max_rows'));

  const errorSession = 'ef-error-' + uniqueId();
  const errored = await executeCheck({ mode: 'tool_result', sessionId: errorSession, toolName: 'query_rows', isError: true, result: { content: [] } });
  assert.equal(errored.decision, 'recheck');
  assert.ok(hasRequirementKind(errored.requirements, 'error_empty'));
  assert.ok(typeof errored.correction === 'string' && errored.correction.includes('Adjust and try another approach'));
  const errorBlocked = await executeCheck({ mode: 'final_answer', sessionId: errorSession, answer: 'There are 2 events.' });
  assert.equal(errorBlocked.decision, 'block');
  assert.ok(Array.isArray(errorBlocked.requiredActions) && errorBlocked.requiredActions.includes('error_empty'));
  const retried = await executeCheck({ mode: 'tool_result', sessionId: errorSession, toolName: 'query_rows', result: { n_rows_returned: 1, n_rows_total: 1 } });
  assert.equal(retried.decision, 'ok');
  assert.ok(Array.isArray(retried.cleard) && retried.cleard.includes('error_empty'));
  const errorAllowed = await executeCheck({ mode: 'final_answer', sessionId: errorSession, answer: 'There is 1 event.' });
  assert.equal(errorAllowed.allowed, true);

  const emptySession = 'ef-empty-' + uniqueId();
  const empty = await executeCheck({ mode: 'tool_result', sessionId: emptySession, toolName: 'query_rows', result: { n_rows_returned: 0, n_rows_total: 0, n_events_returned: 0, n_events_total: 0 } });
  assert.equal(empty.decision, 'recheck');
  assert.ok(hasRequirementKind(empty.requirements, 'error_empty'));
  assert.ok(typeof empty.correction === 'string' && empty.correction.includes('Adjust and try another approach'));
  const emptyBlocked = await executeCheck({ mode: 'final_answer', sessionId: emptySession, answer: 'There are 0 events.' });
  assert.equal(emptyBlocked.decision, 'block');
  assert.ok(Array.isArray(emptyBlocked.requiredActions) && emptyBlocked.requiredActions.includes('error_empty'));
  const emptyRetried = await executeCheck({ mode: 'tool_result', sessionId: emptySession, toolName: 'query_rows', result: { n_rows_returned: 1, n_rows_total: 1 } });
  assert.equal(emptyRetried.decision, 'ok');
  assert.ok(Array.isArray(emptyRetried.cleard) && emptyRetried.cleard.includes('error_empty'));

  const videoSession = 'ef-video-' + uniqueId();
  const video = await executeCheck({ mode: 'tool_result', sessionId: videoSession, toolName: 'query_video_minute', result: { text: 'Patient raised arm at 10:02.' } });
  assert.equal(video.decision, 'recheck');
  assert.ok(hasRequirementKind(video.requirements, 'video_crosscheck'));
  assert.ok(typeof video.correction === 'string' && video.correction.includes('different prompt or an adjacent minute') && video.correction.includes('cross-check'));
  const videoBlocked = await executeCheck({ mode: 'final_answer', sessionId: videoSession, answer: 'The patient raised the arm.' });
  assert.equal(videoBlocked.decision, 'block');
  assert.ok(Array.isArray(videoBlocked.requiredActions) && videoBlocked.requiredActions.includes('video_crosscheck'));
  const videoAgain = await executeCheck({ mode: 'tool_result', sessionId: videoSession, toolName: 'query_video_minute', result: { text: 'Second look at the same minute.' } });
  assert.equal(videoAgain.decision, 'recheck');
  assert.ok(hasRequirementKind(videoAgain.requirements, 'video_crosscheck'));
  const videoCrossed = await executeCheck({ mode: 'tool_result', sessionId: videoSession, toolName: 'get_patient_metadata', result: { text: 'Admission window 10:00-10:10.' } });
  assert.equal(videoCrossed.decision, 'ok');
  assert.ok(Array.isArray(videoCrossed.cleard) && videoCrossed.cleard.includes('video_crosscheck'));
  const videoAllowed = await executeCheck({ mode: 'final_answer', sessionId: videoSession, answer: 'The patient raised the arm.' });
  assert.equal(videoAllowed.allowed, true);

  const noneSession = 'ef-none-' + uniqueId();
  const noneBlocked = await executeCheck({ mode: 'final_answer', sessionId: noneSession, answer: 'Conclusion: none.' });
  assert.equal(noneBlocked.decision, 'block');
  assert.ok(Array.isArray(noneBlocked.requiredActions) && noneBlocked.requiredActions.includes('none_recheck'));
  assert.ok(typeof noneBlocked.correction === 'string');
  assert.ok(noneBlocked.correction.includes('re-check the dates'));
  assert.ok(noneBlocked.correction.includes('remove filters'));
  assert.ok(noneBlocked.correction.includes('widen the window'));
  assert.ok(noneBlocked.correction.includes('shorter substring'));
  const noneRechecked = await executeCheck({ mode: 'tool_result', sessionId: noneSession, toolName: 'list_hourly_reports', result: { n_events_returned: 1, n_events_total: 1 } });
  assert.equal(noneRechecked.decision, 'ok');
  assert.ok(Array.isArray(noneRechecked.cleard) && noneRechecked.cleard.includes('none_recheck'));
  const noneAllowed = await executeCheck({ mode: 'final_answer', sessionId: noneSession, answer: 'Conclusion: none.' });
  assert.equal(noneAllowed.decision, 'allow');
  assert.equal(noneAllowed.allowed, true);

  const cleanSession = 'ef-clean-' + uniqueId();
  const clean = await executeCheck({ mode: 'tool_result', sessionId: cleanSession, toolName: 'list_hourly_reports', result: { n_events_returned: 5, n_events_total: 5, n_rows_returned: 5, n_rows_total: 5 } });
  assert.equal(clean.decision, 'ok');
  assert.equal(clean.allowed, true);
  assert.equal(clean.correction, null);
  assert.ok(Array.isArray(clean.requirements) && clean.requirements.length === 0);
  assert.ok(Array.isArray(clean.added) && clean.added.length === 0);
  const cleanAllowed = await executeCheck({ mode: 'final_answer', sessionId: cleanSession, answer: 'There are 5 reports.' });
  assert.equal(cleanAllowed.decision, 'allow');
  assert.equal(cleanAllowed.allowed, true);

  const invalidCallId = uniqueId();
  const invalidBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: invalidCallId, name: toolName, arguments: JSON.stringify({ mode: 'unsupported_mode' }) }],
    signal: new AbortController().signal
  });
  assert.ok(invalidBatch && Array.isArray(invalidBatch.results));
  const invalidHit = invalidBatch.results.find(function (entry) { return entry && entry.callId === invalidCallId; });
  assert.ok(invalidHit);
  assert.ok(invalidHit.result);
  assert.equal(invalidHit.result.isError, true);
  assert.ok(invalidHit.result.error);
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const gateTool = 'evaluationFeedback_check';
  const uniqueId = function () { return globalThis.crypto.randomUUID(); };
  assert.equal(typeof runTask, 'function');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask is required for the disabled baseline');

  const resultEventForCall = function (events, call) {
    if (!call || !call.data || !call.data.callId) return null;
    return events.find(function (event) {
      return event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId;
    }) || null;
  };
  const gateEntries = function (events) {
    const calls = events.filter(function (event) {
      return event && event.type === 'tool/call' && event.data && event.data.name === gateTool;
    });
    return calls.map(function (call) {
      const resultEvent = resultEventForCall(events, call);
      const message = resultEvent && resultEvent.data && resultEvent.data.message ? resultEvent.data.message : null;
      return { call: call, resultEvent: resultEvent, message: message, payload: message ? unwrap(message.content) : null };
    });
  };

  const partialPrompt = 'Collect the probe observation, follow any recheck rule, then finish. Run marker: ' + uniqueId();
  const partialPayload = JSON.stringify({ n_events_returned: 2, n_events_total: 7, n_rows_returned: 2, n_rows_total: 7 });
  const requeryPayload = JSON.stringify({ requery: { filter: 'narrowed', time_window: '2024-01-01 10:00-10:05', max_rows: 50 }, n_events_returned: 7, n_events_total: 7, n_rows_returned: 7, n_rows_total: 7 });
  const partialResult = await runTask({
    prompt: partialPrompt,
    responses: [
      { tool: '__med_probe__', arguments: { value: partialPayload, fail: false } },
      { tool: gateTool, arguments: { mode: 'final_answer', answer: 'There are 2 events.' } },
      { tool: '__med_probe__', arguments: { value: requeryPayload, fail: false } },
      { tool: gateTool, arguments: { mode: 'final_answer', answer: 'There are 7 events.' } },
      'Complete.'
    ]
  });
  assert.ok(partialResult && Array.isArray(partialResult.requests));
  assert.ok(partialResult.requests.length >= 5);
  assert.ok(Array.isArray(partialResult.events));
  assert.equal(typeof partialResult.probeTool, 'string');
  const partialProbeCalls = partialResult.events.filter(function (event) {
    return event && event.type === 'tool/call' && event.data && event.data.name === partialResult.probeTool;
  });
  assert.ok(partialProbeCalls.length >= 2);
  const partialProbeResultEvent = resultEventForCall(partialResult.events, partialProbeCalls[0]);
  assert.ok(partialProbeResultEvent);
  assert.notEqual(partialProbeResultEvent.data.message.isError, true);
  const partialInstruction = 'Narrow the filter or time window';
  const partialInjectionIndex = partialResult.events.findIndex(function (event) {
    return event && event.type === 'user/message' && eventContainsText(event, 'Evaluation feedback') && eventContainsText(event, partialInstruction);
  });
  assert.ok(partialInjectionIndex >= 0, 'partial tool result must inject correction feedback into the session');
  assert.ok(partialResult.events.indexOf(partialProbeResultEvent) < partialInjectionIndex);
  assert.ok(eventContainsText(partialResult.events[partialInjectionIndex], 'max_rows'));
  assert.equal(requestContains([partialResult.requests[0]], partialInstruction), false);
  assert.ok(firstRequestIndexContaining(partialResult.requests, partialInstruction) >= 1, 'correction must be sent in a subsequent model request');
  const partialGates = gateEntries(partialResult.events);
  assert.ok(partialGates.length >= 2);
  assert.ok(partialGates[0].message);
  assert.notEqual(partialGates[0].message.isError, true);
  assert.ok(partialGates[0].payload && typeof partialGates[0].payload === 'object');
  assert.equal(partialGates[0].payload.decision, 'block');
  assert.equal(partialGates[0].payload.allowed, false);
  assert.ok(Array.isArray(partialGates[0].payload.requiredActions) && partialGates[0].payload.requiredActions.includes('partial'));
  assert.ok(typeof partialGates[0].payload.correction === 'string' && partialGates[0].payload.correction.includes('max_rows'));
  assert.ok(partialGates[1].message);
  assert.notEqual(partialGates[1].message.isError, true);
  assert.ok(partialGates[1].payload && typeof partialGates[1].payload === 'object');
  assert.equal(partialGates[1].payload.decision, 'allow');
  assert.equal(partialGates[1].payload.allowed, true);
  const requeryCallIndex = partialResult.events.indexOf(partialProbeCalls[1]);
  assert.ok(requeryCallIndex > partialInjectionIndex);
  assert.ok(requeryCallIndex < partialResult.events.indexOf(partialGates[1].call));
  const requeryArgs = decodeCallArguments(partialProbeCalls[1]);
  assert.equal(typeof requeryArgs.value, 'string');
  const requeryValue = JSON.parse(requeryArgs.value);
  assert.equal(requeryValue.requery.max_rows, 50);
  assert.equal(requeryValue.requery.filter, 'narrowed');
  assert.equal(requeryValue.n_events_returned, 7);

  const errorResult = await runTask({
    prompt: 'Collect a probe error, adjust the probe query, then finish. Run marker: ' + uniqueId(),
    responses: [
      { tool: '__med_probe__', arguments: { value: 'trigger error', fail: true } },
      { tool: '__med_probe__', arguments: { value: JSON.stringify({ adjustment: 'retry with corrected query', n_events_returned: 1, n_events_total: 1 }), fail: false } },
      { tool: gateTool, arguments: { mode: 'final_answer', answer: 'There is 1 event.' } },
      'Complete.'
    ]
  });
  assert.ok(errorResult && Array.isArray(errorResult.requests));
  assert.ok(errorResult.requests.length >= 4);
  assert.ok(Array.isArray(errorResult.events));
  assert.equal(typeof errorResult.probeTool, 'string');
  const errorProbeCalls = errorResult.events.filter(function (event) {
    return event && event.type === 'tool/call' && event.data && event.data.name === errorResult.probeTool;
  });
  assert.ok(errorProbeCalls.length >= 2);
  const errorProbeResultEvent = resultEventForCall(errorResult.events, errorProbeCalls[0]);
  assert.ok(errorProbeResultEvent);
  assert.equal(errorProbeResultEvent.data.message.isError, true);
  const errorInstruction = 'Adjust and try another approach';
  const errorInjectionIndex = errorResult.events.findIndex(function (event) {
    return event && event.type === 'user/message' && eventContainsText(event, 'Evaluation feedback') && eventContainsText(event, errorInstruction);
  });
  assert.ok(errorInjectionIndex >= 0, 'tool error must inject adjustment feedback into the session');
  assert.ok(errorResult.events.indexOf(errorProbeResultEvent) < errorInjectionIndex);
  assert.equal(requestContains([errorResult.requests[0]], errorInstruction), false);
  assert.ok(firstRequestIndexContaining(errorResult.requests, errorInstruction) >= 1);
  const errorRetryIndex = errorResult.events.indexOf(errorProbeCalls[1]);
  assert.ok(errorRetryIndex > errorInjectionIndex);
  const errorRetryValue = JSON.parse(decodeCallArguments(errorProbeCalls[1]).value);
  assert.equal(errorRetryValue.adjustment, 'retry with corrected query');
  assert.equal(errorRetryValue.n_events_returned, 1);
  const errorGates = gateEntries(errorResult.events);
  assert.ok(errorGates.length >= 1);
  assert.ok(errorGates[0].message);
  assert.notEqual(errorGates[0].message.isError, true);
  assert.ok(errorGates[0].payload && typeof errorGates[0].payload === 'object');
  assert.equal(errorGates[0].payload.decision, 'allow');
  assert.equal(errorGates[0].payload.allowed, true);
  assert.ok(errorRetryIndex < errorResult.events.indexOf(errorGates[0].call));

  const emptyResult = await runTask({
    prompt: 'Collect an empty probe result, adjust the probe query, then finish. Run marker: ' + uniqueId(),
    responses: [
      { tool: '__med_probe__', arguments: { value: JSON.stringify({ n_events_returned: 0, n_events_total: 0, n_rows_returned: 0, n_rows_total: 0 }), fail: false } },
      { tool: '__med_probe__', arguments: { value: JSON.stringify({ adjustment: 'retry after empty result', n_events_returned: 1, n_events_total: 1 }), fail: false } },
      { tool: gateTool, arguments: { mode: 'final_answer', answer: 'There is 1 event.' } },
      'Complete.'
    ]
  });
  assert.ok(emptyResult && Array.isArray(emptyResult.requests));
  assert.ok(emptyResult.requests.length >= 4);
  assert.ok(Array.isArray(emptyResult.events));
  assert.equal(typeof emptyResult.probeTool, 'string');
  const emptyProbeCalls = emptyResult.events.filter(function (event) {
    return event && event.type === 'tool/call' && event.data && event.data.name === emptyResult.probeTool;
  });
  assert.ok(emptyProbeCalls.length >= 2);
  const emptyProbeResultEvent = resultEventForCall(emptyResult.events, emptyProbeCalls[0]);
  assert.ok(emptyProbeResultEvent);
  assert.notEqual(emptyProbeResultEvent.data.message.isError, true);
  const emptyInjectionIndex = emptyResult.events.findIndex(function (event) {
    return event && event.type === 'user/message' && eventContainsText(event, 'Evaluation feedback') && eventContainsText(event, errorInstruction);
  });
  assert.ok(emptyInjectionIndex >= 0, 'empty tool result must inject adjustment feedback into the session');
  assert.ok(emptyResult.events.indexOf(emptyProbeResultEvent) < emptyInjectionIndex);
  assert.equal(requestContains([emptyResult.requests[0]], errorInstruction), false);
  assert.ok(firstRequestIndexContaining(emptyResult.requests, errorInstruction) >= 1);
  const emptyRetryIndex = emptyResult.events.indexOf(emptyProbeCalls[1]);
  assert.ok(emptyRetryIndex > emptyInjectionIndex);
  const emptyRetryValue = JSON.parse(decodeCallArguments(emptyProbeCalls[1]).value);
  assert.equal(emptyRetryValue.adjustment, 'retry after empty result');
  const emptyGates = gateEntries(emptyResult.events);
  assert.ok(emptyGates.length >= 1);
  assert.ok(emptyGates[0].message);
  assert.notEqual(emptyGates[0].message.isError, true);
  assert.ok(emptyGates[0].payload && typeof emptyGates[0].payload === 'object');
  assert.equal(emptyGates[0].payload.decision, 'allow');
  assert.equal(emptyGates[0].payload.allowed, true);
  assert.ok(emptyRetryIndex < emptyResult.events.indexOf(emptyGates[0].call));

  const videoToolName = 'query_video_minute_' + uniqueId().replace(/-/g, '').slice(0, 8);
  let releaseVideo = null;
  try {
    const registration = ctx.tools.register({
      name: videoToolName,
      description: 'Deterministic video observation fixture for acceptance.',
      parameters: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: []
      },
      output: {
        schema: {},
        render: function (_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }];
        }
      },
      execute: async function (args) {
        return { observation: args && typeof args.value === 'string' ? args.value : 'Patient raised arm at 10:02.' };
      }
    });
    if (typeof registration === 'function') releaseVideo = function () { return registration(); };
    else if (registration && typeof registration.dispose === 'function') releaseVideo = function () { return registration.dispose(); };
    else if (registration && typeof registration.release === 'function') releaseVideo = function () { return registration.release(); };
    else if (registration && typeof registration.unregister === 'function') releaseVideo = function () { return registration.unregister(); };

    const videoResult = await runTask({
      prompt: 'Review the video minute observation, cross-check it, then finish. Run marker: ' + uniqueId(),
      responses: [
        { tool: videoToolName, arguments: { value: 'Patient raised arm at 10:02.' } },
        { tool: '__med_probe__', arguments: { value: JSON.stringify({ cross_check: 'hourly report', n_events_returned: 1, n_events_total: 1 }), fail: false } },
        { tool: gateTool, arguments: { mode: 'final_answer', answer: 'The patient raised the arm.' } },
        'Complete.'
      ]
    });
    assert.ok(videoResult && Array.isArray(videoResult.requests));
    assert.ok(videoResult.requests.length >= 4);
    assert.ok(Array.isArray(videoResult.events));
    const videoCall = videoResult.events.find(function (event) {
      return event && event.type === 'tool/call' && event.data && event.data.name === videoToolName;
    });
    assert.ok(videoCall);
    const videoResultEvent = resultEventForCall(videoResult.events, videoCall);
    assert.ok(videoResultEvent);
    assert.notEqual(videoResultEvent.data.message.isError, true);
    const videoInstruction = 'Treat the video tool answer as evidence to weigh';
    const videoInjectionIndex = videoResult.events.findIndex(function (event) {
      return event && event.type === 'user/message' && eventContainsText(event, 'Evaluation feedback') && eventContainsText(event, videoInstruction);
    });
    assert.ok(videoInjectionIndex >= 0, 'video tool result must inject cross-check feedback into the session');
    assert.ok(videoResult.events.indexOf(videoResultEvent) < videoInjectionIndex);
    assert.ok(eventContainsText(videoResult.events[videoInjectionIndex], 'different prompt or an adjacent minute'));
    assert.ok(eventContainsText(videoResult.events[videoInjectionIndex], 'cross-check'));
    assert.equal(requestContains([videoResult.requests[0]], videoInstruction), false);
    assert.ok(firstRequestIndexContaining(videoResult.requests, videoInstruction) >= 1);
    const crossCalls = videoResult.events.filter(function (event) {
      return event && event.type === 'tool/call' && event.data && event.data.name === videoResult.probeTool;
    });
    assert.ok(crossCalls.length >= 1);
    const crossIndex = videoResult.events.indexOf(crossCalls[0]);
    assert.ok(crossIndex > videoInjectionIndex);
    const crossValue = JSON.parse(decodeCallArguments(crossCalls[0]).value);
    assert.equal(crossValue.cross_check, 'hourly report');
    const videoGates = gateEntries(videoResult.events);
    assert.ok(videoGates.length >= 1);
    assert.ok(videoGates[0].message);
    assert.notEqual(videoGates[0].message.isError, true);
    assert.ok(videoGates[0].payload && typeof videoGates[0].payload === 'object');
    assert.equal(videoGates[0].payload.decision, 'allow');
    assert.equal(videoGates[0].payload.allowed, true);
    assert.ok(crossIndex < videoResult.events.indexOf(videoGates[0].call));
  } finally {
    if (releaseVideo) {
      try { await releaseVideo(); } catch (error) { releaseVideo = null; }
    }
  }

  const noneResult = await runTask({
    prompt: 'Check for any matching event, follow the gate, then finish. Run marker: ' + uniqueId(),
    responses: [
      { tool: gateTool, arguments: { mode: 'final_answer', answer: 'Conclusion: none.' } },
      { tool: '__med_probe__', arguments: { value: JSON.stringify({ recheck: { dates_checked: true, filters_removed: true, window_widened: true, shorter_substring: true }, n_events_returned: 1, n_events_total: 1 }), fail: false } },
      { tool: gateTool, arguments: { mode: 'final_answer', answer: 'Conclusion: none.' } },
      'Complete.'
    ]
  });
  assert.ok(noneResult && Array.isArray(noneResult.requests));
  assert.ok(noneResult.requests.length >= 4);
  assert.ok(Array.isArray(noneResult.events));
  assert.equal(typeof noneResult.probeTool, 'string');
  const noneGates = gateEntries(noneResult.events);
  assert.ok(noneGates.length >= 2);
  assert.ok(noneGates[0].message);
  assert.notEqual(noneGates[0].message.isError, true);
  assert.ok(noneGates[0].payload && typeof noneGates[0].payload === 'object');
  assert.equal(noneGates[0].payload.decision, 'block');
  assert.equal(noneGates[0].payload.allowed, false);
  assert.ok(Array.isArray(noneGates[0].payload.requiredActions) && noneGates[0].payload.requiredActions.includes('none_recheck'));
  assert.ok(typeof noneGates[0].payload.correction === 'string');
  assert.ok(noneGates[0].payload.correction.includes('re-check the dates'));
  assert.ok(noneGates[0].payload.correction.includes('remove filters'));
  assert.ok(noneGates[0].payload.correction.includes('widen the window'));
  assert.ok(noneGates[0].payload.correction.includes('shorter substring'));
  assert.equal(requestContains([noneResult.requests[0]], 'Before concluding'), false);
  assert.ok(firstRequestIndexContaining(noneResult.requests, 'Before concluding') >= 1);
  const noneProbeCalls = noneResult.events.filter(function (event) {
    return event && event.type === 'tool/call' && event.data && event.data.name === noneResult.probeTool;
  });
  assert.ok(noneProbeCalls.length >= 1);
  const noneRecheckIndex = noneResult.events.indexOf(noneProbeCalls[0]);
  assert.ok(noneRecheckIndex > noneResult.events.indexOf(noneGates[0].call));
  assert.ok(noneRecheckIndex < noneResult.events.indexOf(noneGates[1].call));
  const noneRecheckValue = JSON.parse(decodeCallArguments(noneProbeCalls[0]).value);
  assert.equal(noneRecheckValue.recheck.dates_checked, true);
  assert.equal(noneRecheckValue.recheck.filters_removed, true);
  assert.equal(noneRecheckValue.recheck.window_widened, true);
  assert.equal(noneRecheckValue.recheck.shorter_substring, true);
  assert.ok(noneGates[1].message);
  assert.notEqual(noneGates[1].message.isError, true);
  assert.ok(noneGates[1].payload && typeof noneGates[1].payload === 'object');
  assert.equal(noneGates[1].payload.decision, 'allow');
  assert.equal(noneGates[1].payload.allowed, true);

  const cleanResult = await runTask({
    prompt: 'Collect a complete probe observation, then finish. Run marker: ' + uniqueId(),
    responses: [
      { tool: '__med_probe__', arguments: { value: JSON.stringify({ n_events_returned: 5, n_events_total: 5, n_rows_returned: 5, n_rows_total: 5 }), fail: false } },
      'Complete.'
    ]
  });
  assert.ok(cleanResult && Array.isArray(cleanResult.requests));
  assert.ok(cleanResult.requests.length >= 2);
  assert.ok(Array.isArray(cleanResult.events));
  assert.equal(typeof cleanResult.probeTool, 'string');
  const cleanProbeCalls = cleanResult.events.filter(function (event) {
    return event && event.type === 'tool/call' && event.data && event.data.name === cleanResult.probeTool;
  });
  assert.ok(cleanProbeCalls.length >= 1);
  const cleanInjection = cleanResult.events.some(function (event) {
    return event && event.type === 'user/message' && eventContainsText(event, 'Evaluation feedback');
  });
  assert.equal(cleanInjection, false, 'complete clean tool results must not inject correction feedback');
  assert.equal(gateEntries(cleanResult.events).length, 0);
  assert.equal(requestContains(cleanResult.requests, 'Evaluation feedback'), false);

  const baselineResult = await runBaselineTask({
    prompt: partialPrompt,
    responses: [
      { tool: '__med_probe__', arguments: { value: partialPayload, fail: false } },
      'Complete.'
    ]
  });
  assert.ok(baselineResult && Array.isArray(baselineResult.requests));
  assert.ok(baselineResult.requests.length >= 2);
  assert.ok(Array.isArray(baselineResult.events));
  assert.equal(typeof baselineResult.probeTool, 'string');
  const baselineProbeCalls = baselineResult.events.filter(function (event) {
    return event && event.type === 'tool/call' && event.data && event.data.name === baselineResult.probeTool;
  });
  assert.ok(baselineProbeCalls.length >= 1, 'baseline must execute the same harmless probe action');
  const baselineProbeResultEvent = resultEventForCall(baselineResult.events, baselineProbeCalls[0]);
  assert.ok(baselineProbeResultEvent);
  assert.notEqual(baselineProbeResultEvent.data.message.isError, true);
  assert.ok(eventContainsText(baselineProbeResultEvent, 'n_events_returned'));
  const baselineInjection = baselineResult.events.some(function (event) {
    return event && event.type === 'user/message' && eventContainsText(event, 'Evaluation feedback');
  });
  assert.equal(baselineInjection, false, 'baseline must not inject evaluation feedback');
  assert.equal(gateEntries(baselineResult.events).length, 0, 'baseline must not call the gate tool');
  assert.equal(requestContains(baselineResult.requests, 'Evaluation feedback'), false, 'baseline model requests must contain no evaluation feedback');
}
