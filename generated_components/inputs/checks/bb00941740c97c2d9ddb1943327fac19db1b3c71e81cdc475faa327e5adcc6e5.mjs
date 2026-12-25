function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwarp(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function findToolExchange(events, toolName) {
  const list = Array.isArray(events) ? events : [];
  const call = list.find((event) => event && event.type === 'tool/call' && event.data?.name === toolName);
  if (!call?.data?.callId) return null;
  const message = list.find((event) => event && event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
  return { call, message };
}

function violationFields(violations) {
  return Array.isArray(violations) ? violations.map((item) => item.field) : [];
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const RAW_TOOL_NAME = 'classifierOutputImmutableRaw';
  const REPORT_TOOL_NAME = 'classifierOutputImmutableReport';
  const uid = globalThis.crypto.randomUUID();

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((item) => item && item.name === RAW_TOOL_NAME), 'classifierOutputImmutableRaw must be defined');
  assert.ok(definitions.some((item) => item && item.name === REPORT_TOOL_NAME), 'classifierOutputImmutableReport must be defined');

  const signal = new AbortController().signal;

  const rawSample = {
    classOrder: ['alpha', 'beta'],
    confidenceValues: [0.62, 0.38],
    abstentionDecision: false,
    diagnosticLabel: 'alpha',
  };
  const rawCallId = 'call-raw-' + uid;
  const rawBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: rawCallId,
        name: RAW_TOOL_NAME,
        arguments: JSON.stringify(rawSample),
      },
    ],
    signal,
  });
  const rawHit = rawBatch.results.find((item) => item.callId === rawCallId);
  assert.ok(rawHit, 'raw tool result missing');
  const rawItem = rawHit.result;
  assert.equal(rawItem.isError, false, rawItem.error?.message);
  const rawPayload = rawItem.value;
  assert.ok(rawPayload && typeof rawPayload.rawOutputId === 'string' && rawPayload.rawOutputId.length > 0, 'rawOutputId missing');
  assert.deepEqual(rawPayload.rawOutput, rawSample);

  const alteredDraft = {
    classOrder: ['beta', 'alpha'],
    confidenceValues: [0.38, 0.62],
    abstentionDecision: true,
    diagnosticLabel: 'beta',
    confidence: 0.99,
  };
  const alteredCallId = 'call-report-altered-' + uid;
  const alteredBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: alteredCallId,
        name: REPORT_TOOL_NAME,
        arguments: JSON.stringify({ rawOutputId: rawPayload.rawOutputId, draft: alteredDraft }),
      },
    ],
    signal,
  });
  const alteredHit = alteredBatch.results.find((item) => item.callId === alteredCallId);
  assert.ok(alteredHit, 'altered report result missing');
  const alteredItem = alteredHit.result;
  assert.equal(alteredItem.isError, false, alteredItem.error?.message);
  const alteredValue = alteredItem.value;
  assert.equal(alteredValue.accepted, true);
  assert.equal(alteredValue.corrected, true);
  assert.deepEqual(alteredValue.report, rawSample);
  assert.equal(Object.prototype.hasOwnProperty.call(alteredValue.report, 'confidence'), false);
  const alteredFields = violationFields(alteredValue.violations);
  for (const field of ['classOrder', 'confidenceValues', 'abstentionDecision', 'diagnosticLabel', 'confidence']) {
    assert.ok(alteredFields.includes(field), 'violation missing for ' + field);
  }
  const confidenceViolation = alteredValue.violations.find((item) => item.field === 'confidence');
  assert.ok(confidenceViolation && confidenceViolation.kind === 'extra-field', 'confidence must be reported as extra-field');
  const orderViolation = alteredValue.violations.find((item) => item.field === 'classOrder');
  assert.ok(orderViolation && orderViolation.kind === 'changed', 'classOrder must be reported as changed');

  const rawSample2 = {
    classOrder: ['gamma', 'delta', 'epsilon'],
    confidenceValues: [0.2, 0.5, 0.3],
    abstentionDecision: true,
    diagnosticLabel: 'gamma',
  };
  const rawCallId2 = 'call-raw2-' + uid;
  const rawBatch2 = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: rawCallId2,
        name: RAW_TOOL_NAME,
        arguments: JSON.stringify(rawSample2),
      },
    ],
    signal,
  });
  const rawHit2 = rawBatch2.results.find((item) => item.callId === rawCallId2);
  assert.ok(rawHit2, 'second raw tool result missing');
  const rawItem2 = rawHit2.result;
  assert.equal(rawItem2.isError, false, rawItem2.error?.message);
  const rawPayload2 = rawItem2.value;
  assert.ok(typeof rawPayload2.rawOutputId === 'string' && rawPayload2.rawOutputId.length > 0, 'second rawOutputId missing');
  assert.deepEqual(rawPayload2.rawOutput, rawSample2);

  const cleanCallId = 'call-report-clean-' + uid;
  const cleanBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: cleanCallId,
        name: REPORT_TOOL_NAME,
        arguments: JSON.stringify({ rawOutputId: rawPayload2.rawOutputId, draft: { ...rawSample2 } }),
      },
    ],
    signal,
  });
  const cleanHit = cleanBatch.results.find((item) => item.callId === cleanCallId);
  assert.ok(cleanHit, 'clean report result missing');
  const cleanItem = cleanHit.result;
  assert.equal(cleanItem.isError, false, cleanItem.error?.message);
  const cleanValue = cleanItem.value;
  assert.equal(cleanValue.accepted, true);
  assert.equal(cleanValue.corrected, false);
  assert.deepEqual(cleanValue.violations, []);
  assert.deepEqual(cleanValue.report, rawSample2);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanValue.report, 'confidence'), false);

  const missingCallId = 'call-report-missing-' + uid;
  const missingBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: missingCallId,
        name: REPORT_TOOL_NAME,
        arguments: JSON.stringify({ rawOutputId: 'missing-' + uid, draft: { ...rawSample } }),
      },
    ],
    signal,
  });
  const missingHit = missingBatch.results.find((item) => item.callId === missingCallId);
  assert.ok(missingHit, 'missing-id report result missing');
  const missingItem = missingHit.result;
  assert.equal(missingItem.isError, false, missingItem.error?.message);
  assert.equal(missingItem.value.accepted, false);
  assert.equal(missingItem.value.reason, 'classifier-raw-output-not-found');

  const badRawCallId = 'call-raw-invalid-' + uid;
  const badRawBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: badRawCallId,
        name: RAW_TOOL_NAME,
        arguments: JSON.stringify({
          classOrder: ['alpha', 'beta'],
          confidenceValues: [1.2, 0.2],
          abstentionDecision: false,
          diagnosticLabel: 'alpha',
        }),
      },
    ],
    signal,
  });
  const badRawHit = badRawBatch.results.find((item) => item.callId === badRawCallId);
  assert.ok(badRawHit, 'invalid raw tool result missing');
  assert.equal(badRawHit.result.isError, true);
  assert.ok(badRawHit.result.error, 'invalid raw output must surface an error');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const RAW_TOOL_NAME = 'classifierOutputImmutableRaw';
  const REPORT_TOOL_NAME = 'classifierOutputImmutableReport';
  const uid = globalThis.crypto.randomUUID();

  const rawOutput = {
    classOrder: ['left', 'right'],
    confidenceValues: [0.7, 0.3],
    abstentionDecision: false,
    diagnosticLabel: 'left',
  };
  const alteredDraft = {
    classOrder: ['right', 'left'],
    confidenceValues: [0.3, 0.7],
    abstentionDecision: true,
    diagnosticLabel: 'right',
    confidence: 0.99,
  };

  let reportBatchPromise = null;
  let reportCallIds = null;
  let afterRawOutputId = null;

  const result = await runTask({
    prompt: 'Record the fixed classifier raw output and finish the report turn. ' + uid,
    responses: [
      { tool: RAW_TOOL_NAME, arguments: rawOutput },
      'Classifier output recorded.',
    ],
    after: (agent, runResult) => {
      const exchange = findToolExchange(runResult?.events, RAW_TOOL_NAME);
      if (!exchange?.message || exchange.message.isError === true) return;
      const payload = unwarp(exchange.message.content);
      const rawOutputId = payload?.rawOutputId;
      if (typeof rawOutputId !== 'string' || rawOutputId.length === 0) return;
      afterRawOutputId = rawOutputId;

      const alteredCallId = 'call-after-altered-' + uid;
      const cleanCallId = 'call-after-clean-' + uid;
      reportCallIds = { alteredCallId, cleanCallId };
      reportBatchPromise = ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: alteredCallId,
            name: REPORT_TOOL_NAME,
            arguments: JSON.stringify({ rawOutputId, draft: alteredDraft }),
          },
          {
            type: 'tool-call',
            id: cleanCallId,
            name: REPORT_TOOL_NAME,
            arguments: JSON.stringify({ rawOutputId, draft: { ...rawOutput } }),
          },
        ],
        signal: new AbortController().signal,
        agent,
      });
      return reportBatchPromise;
    },
  });

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'expected at least two model requests');

  const rawExchange = findToolExchange(result.events, RAW_TOOL_NAME);
  assert.ok(rawExchange?.call?.data?.callId, 'raw tool/call event missing');
  const rawArguments = typeof rawExchange.call.data.arguments === 'string'
    ? JSON.parse(rawExchange.call.data.arguments)
    : rawExchange.call.data.arguments;
  assert.deepEqual(rawArguments, rawOutput);
  assert.ok(rawExchange.message, 'raw tool/result event missing');
  assert.notEqual(rawExchange.message.isError, true);
  const rawPayload = unwarp(rawExchange.message.content);
  assert.ok(rawPayload && typeof rawPayload.rawOutputId === 'string' && rawPayload.rawOutputId.length > 0, 'rawOutputId missing from real round');
  assert.deepEqual(rawPayload.rawOutput, rawOutput);
  assert.equal(afterRawOutputId, rawPayload.rawOutputId);

  assert.ok(reportCallIds, 'after hook did not prepare report calls');
  assert.ok(reportBatchPromise, 'after hook did not start report tool execution');
  const reportBatch = await reportBatchPromise;

  const alteredHit = reportBatch.results.find((item) => item.callId === reportCallIds.alteredCallId);
  assert.ok(alteredHit, 'after-hook altered report result missing');
  const alteredItem = alteredHit.result;
  assert.equal(alteredItem.isError, false, alteredItem.error?.message);
  const alteredValue = alteredItem.value;
  assert.equal(alteredValue.accepted, true);
  assert.equal(alteredValue.corrected, true);
  assert.deepEqual(alteredValue.report, rawOutput);
  assert.equal(Object.prototype.hasOwnProperty.call(alteredValue.report, 'confidence'), false);
  const alteredFields = violationFields(alteredValue.violations);
  for (const field of ['classOrder', 'confidenceValues', 'abstentionDecision', 'diagnosticLabel', 'confidence']) {
    assert.ok(alteredFields.includes(field), 'violation missing for ' + field);
  }

  const cleanHit = reportBatch.results.find((item) => item.callId === reportCallIds.cleanCallId);
  assert.ok(cleanHit, 'after-hook clean report result missing');
  const cleanItem = cleanHit.result;
  assert.equal(cleanItem.isError, false, cleanItem.error?.message);
  const cleanValue = cleanItem.value;
  assert.equal(cleanValue.accepted, true);
  assert.equal(cleanValue.corrected, false);
  assert.deepEqual(cleanValue.violations, []);
  assert.deepEqual(cleanValue.report, rawOutput);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanValue.report, 'confidence'), false);
}
