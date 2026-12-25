// LOCKED: false
const feedbackToolName = 'medMemEvalFeedback';
const feedbackPluginName = 'med-mem-eval-feedback';

function decodeToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      void error;
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      void error;
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      void error;
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      void error;
      return raw;
    }
  }
  if (raw && typeof raw.text === 'string') {
    try {
      return JSON.parse(raw.text);
    } catch (error) {
      void error;
      return raw;
    }
  }
  return raw;
}

function contentText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      if (part && typeof part.text === 'string') {
        return part.text;
      }
      return '';
    })
    .filter((part) => part.length > 0)
    .join(' ');
}

function findAssistantTexts(source) {
  const texts = [];
  const seen = new Set();
  const visit = (node) => {
    if (node === null || node === undefined) {
      return;
    }
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (trimmed.length > 1 && trimmed.length < 200000 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
        try {
          visit(JSON.parse(trimmed));
        } catch (error) {
          void error;
        }
      }
      return;
    }
    if (typeof node !== 'object') {
      return;
    }
    if (seen.has(node)) {
      return;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    const type = String(node.type ?? node.event?.type ?? '').toLowerCase();
    const role = node.role ?? node.message?.role ?? node.data?.role ?? node.data?.message?.role ?? node.event?.data?.role ?? node.event?.data?.message?.role;
    if (role === 'assistant' || type.includes('assistant')) {
      const text = contentText(
        node.text ??
          node.content ??
          node.message?.text ??
          node.message?.content ??
          node.data?.text ??
          node.data?.content ??
          node.data?.response ??
          node.data?.message?.text ??
          node.data?.message?.content ??
          node.event?.data?.text ??
          node.event?.data?.content ??
          node.event?.data?.message?.content
      );
      if (text.trim().length > 0) {
        texts.push(text);
      }
    }
    for (const key of Object.keys(node)) {
      visit(node[key]);
    }
  };
  visit(source);
  return texts;
}

async function callFeedbackTool(ctx, assert, toolName, signal, callId, args, agent) {
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }
    ],
    signal,
    ...(agent ? { agent } : {})
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result for call ' + callId);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

function collectPluginToolPayloads(events) {
  const out = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'tool/result') {
      continue;
    }
    const message = event.data?.message;
    if (!message) {
      continue;
    }
    const payload = decodeToolContent(message.content);
    if (payload && typeof payload === 'object' && payload.plugin === feedbackPluginName) {
      out.push({ message, payload });
    }
  }
  return out;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((entry) => entry === feedbackToolName || entry?.name === feedbackToolName),
    'feedback tool must be registered'
  );

  const suffix = globalThis.crypto.randomUUID();
  const signal = new AbortController().signal;
  const sessionId = 'eval-runtime-session-' + suffix;
  const patientId = 'eval-runtime-patient-' + suffix;
  const interactionId = 'eval-runtime-interaction-' + suffix;
  const responseText = 'There is a clear new finding visible in the lower lobe of the lung.';

  const before = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-before-' + suffix, {
    action: 'query',
    sessionId,
    patientId,
    queryVector: [1, 0],
    topK: 5
  });
  assert.equal(before.count, 0);
  assert.deepEqual(before.items, []);

  const accepted = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-submit-' + suffix, {
    action: 'submit',
    sessionId,
    patientId,
    id: interactionId,
    timestamp: '2026-01-01T00:00:00.000Z',
    query: 'current clinical query',
    response: responseText,
    decision: 'accepted',
    imageRef: 'image-' + suffix,
    imageDescription: 'chest image',
    visualVector: [1, 0]
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.written, true);
  assert.deepEqual(accepted.reasons, []);
  assert.equal(accepted.counts.episodic, 1);
  assert.equal(accepted.counts.visual, 1);

  const after = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-after-' + suffix, {
    action: 'query',
    sessionId,
    patientId,
    queryVector: [1, 0],
    topK: 5
  });
  assert.equal(after.count, 1);
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].id, interactionId);
  assert.equal(after.items[0].response, responseText);
  assert.ok(after.contextText.includes(responseText), 'retrieved contextual memory includes accepted response');

  const duplicateId = 'eval-runtime-repeat-' + suffix;
  const duplicateResponse = 'Another clear new finding is visible again in the same lower lobe of the lung.';
  const duplicate = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-duplicate-' + suffix, {
    action: 'submit',
    sessionId,
    patientId,
    id: duplicateId,
    timestamp: '2026-01-01T00:01:00.000Z',
    query: 'repeat clinical query',
    response: duplicateResponse,
    decision: 'accepted',
    imageRef: 'image-repeat-' + suffix,
    imageDescription: 'chest image',
    visualVector: [1, 0]
  });
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.written, false);
  assert.ok(duplicate.reasons.includes('not_novel'), 'duplicate high-similarity candidate must be skipped');
  assert.equal(duplicate.counts.episodic, 1);
  assert.equal(duplicate.counts.visual, 1);

  const afterDuplicate = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-after-duplicate-' + suffix, {
    action: 'query',
    sessionId,
    patientId,
    queryVector: [1, 0],
    topK: 5
  });
  assert.equal(afterDuplicate.count, 1);
  assert.equal(afterDuplicate.items.length, 1);
  assert.equal(afterDuplicate.items[0].id, interactionId);
  assert.ok(!afterDuplicate.items.some((item) => item.id === duplicateId), 'skipped candidate must not be retrievable');
  assert.ok(afterDuplicate.contextText.includes(responseText), 'next retrieval still returns the accepted memory');

  const shortSessionId = 'eval-runtime-short-session-' + suffix;
  const shortPatientId = 'eval-runtime-short-patient-' + suffix;
  const tooShort = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-short-' + suffix, {
    action: 'submit',
    sessionId: shortSessionId,
    patientId: shortPatientId,
    id: 'eval-runtime-short-interaction-' + suffix,
    response: '',
    visualVector: [1, 0]
  });
  assert.equal(tooShort.accepted, false);
  assert.equal(tooShort.written, false);
  assert.ok(tooShort.reasons.includes('too_short'), 'empty response must fail minimum length');
  assert.ok(tooShort.reasons.includes('missing_keyword'), 'empty response must miss keyword');
  assert.equal(tooShort.counts.episodic, 0);
  assert.equal(tooShort.counts.visual, 0);
  const afterShort = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-short-query-' + suffix, {
    action: 'query',
    sessionId: shortSessionId,
    patientId: shortPatientId,
    queryVector: [1, 0],
    topK: 5
  });
  assert.equal(afterShort.count, 0);

  const keywordSessionId = 'eval-runtime-keyword-session-' + suffix;
  const keywordPatientId = 'eval-runtime-keyword-patient-' + suffix;
  const missingKeyword = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-keyword-' + suffix, {
    action: 'submit',
    sessionId: keywordSessionId,
    patientId: keywordPatientId,
    id: 'eval-runtime-keyword-interaction-' + suffix,
    response: 'No notable abnormal changes.',
    visualVector: [1, 0]
  });
  assert.equal(missingKeyword.accepted, false);
  assert.equal(missingKeyword.written, false);
  assert.ok(missingKeyword.reasons.includes('missing_keyword'), 'response without keyword must be skipped');
  assert.equal(missingKeyword.counts.episodic, 0);
  assert.equal(missingKeyword.counts.visual, 0);
  const afterMissingKeyword = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-keyword-query-' + suffix, {
    action: 'query',
    sessionId: keywordSessionId,
    patientId: keywordPatientId,
    queryVector: [1, 0],
    topK: 5
  });
  assert.equal(afterMissingKeyword.count, 0);

  const invalidSessionId = 'eval-runtime-invalid-session-' + suffix;
  const invalidPatientId = 'eval-runtime-invalid-patient-' + suffix;
  const invalidVector = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-invalid-' + suffix, {
    action: 'submit',
    sessionId: invalidSessionId,
    patientId: invalidPatientId,
    id: 'eval-runtime-invalid-interaction-' + suffix,
    response: 'There is a clear finding visible in the lung.',
    visualVector: [0, 0]
  });
  assert.equal(invalidVector.accepted, false);
  assert.equal(invalidVector.written, false);
  assert.ok(invalidVector.reasons.includes('invalid_vector'), 'zero vector must be rejected');
  assert.equal(invalidVector.counts.episodic, 0);
  assert.equal(invalidVector.counts.visual, 0);
  const afterInvalid = await callFeedbackTool(ctx, assert, feedbackToolName, signal, 'eval-runtime-invalid-query-' + suffix, {
    action: 'query',
    sessionId: invalidSessionId,
    patientId: invalidPatientId,
    queryVector: [1, 0],
    topK: 5
  });
  assert.equal(afterInvalid.count, 0);
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((entry) => entry === feedbackToolName || entry?.name === feedbackToolName),
    'feedback tool must be registered'
  );
  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be provided');

  const suffix = globalThis.crypto.randomUUID();
  const patientId = 'eval-integration-patient-' + suffix;
  const interactionId = 'eval-integration-interaction-' + suffix;
  const duplicateId = 'eval-integration-repeat-' + suffix;
  const responseText = 'There is a clear new finding visible in the lower lobe of the lung.';
  const duplicateResponse = 'Another clear new finding is visible again in the same lower lobe of the lung.';
  const deliveredReply = responseText;
  const prompt = 'Query current memory, submit the finding, query memory again, attempt a repeated finding, and then answer.';
  let runSessionId = null;

  const result = await runTask({
    prompt,
    responses: [
      {
        tool: feedbackToolName,
        arguments: {
          action: 'query',
          patientId,
          queryVector: [1, 0],
          topK: 5
        }
      },
      {
        tool: feedbackToolName,
        arguments: {
          action: 'submit',
          patientId,
          id: interactionId,
          timestamp: '2026-01-01T00:00:00.000Z',
          query: 'current clinical query',
          response: responseText,
          decision: 'accepted',
          imageRef: 'image-' + suffix,
          imageDescription: 'chest image',
          visualVector: [1, 0]
        }
      },
      {
        tool: feedbackToolName,
        arguments: {
          action: 'query',
          patientId,
          queryVector: [1, 0],
          topK: 5
        }
      },
      {
        tool: feedbackToolName,
        arguments: {
          action: 'submit',
          patientId,
          id: duplicateId,
          timestamp: '2026-01-01T00:01:00.000Z',
          query: 'repeat clinical query',
          response: duplicateResponse,
          decision: 'accepted',
          imageRef: 'image-repeat-' + suffix,
          imageDescription: 'chest image',
          visualVector: [1, 0]
        }
      },
      {
        tool: feedbackToolName,
        arguments: {
          action: 'query',
          patientId,
          queryVector: [1, 0],
          topK: 5
        }
      },
      deliveredReply
    ],
    after: (agent) => {
      runSessionId = typeof agent?.id === 'string' ? agent.id : null;
    }
  });
  assert.ok(typeof runSessionId === 'string' && runSessionId.length > 0, 'after callback must expose the real agent id');
  assert.ok(result.requests.length >= 6, 'runTask must issue one model request per scripted response');

  const callEvents = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === feedbackToolName);
  assert.equal(callEvents.length, 5, 'turn must record five real feedback tool calls');
  const records = callEvents.map((call) => {
    const decodedArgs = JSON.parse(call.data.arguments);
    const message = result.events.find(
      (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool result event must exist for ' + call.data.callId);
    assert.notEqual(message.isError, true, message.error?.message);
    const payload = decodeToolContent(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool payload must be an object');
    return { call, args: decodedArgs, message, payload };
  });
  assert.deepEqual(records.map((record) => record.args.action), ['query', 'submit', 'query', 'submit', 'query']);
  for (const record of records) {
    assert.equal(record.payload.sessionId, runSessionId, 'tool action must run in the real agent session');
  }
  assert.equal(records[1].args.response, responseText, 'submit call must carry the exact candidate text');
  assert.deepEqual(records[1].args.visualVector, [1, 0]);
  assert.equal(records[3].args.response, duplicateResponse, 'repeat submit must carry the exact repeat text');
  assert.deepEqual(records[3].args.visualVector, [1, 0]);

  const before = records[0].payload;
  assert.equal(before.count, 0);
  assert.deepEqual(before.items, []);

  const submitted = records[1].payload;
  assert.equal(submitted.accepted, true);
  assert.equal(submitted.written, true);
  assert.deepEqual(submitted.reasons, []);
  assert.deepEqual(submitted.counts, { episodic: 1, visual: 1 });

  const after = records[2].payload;
  assert.equal(after.count, 1);
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].id, interactionId);
  assert.equal(after.items[0].response, responseText);
  assert.equal(after.contextText, '1. ' + responseText);

  const duplicate = records[3].payload;
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.written, false);
  assert.ok(duplicate.reasons.includes('not_novel'), 'high-similarity repeat must be rejected in the turn');
  assert.equal(duplicate.counts.episodic, 1);
  assert.equal(duplicate.counts.visual, 1);

  const afterDuplicate = records[4].payload;
  assert.equal(afterDuplicate.count, 1);
  assert.equal(afterDuplicate.items.length, 1);
  assert.equal(afterDuplicate.items[0].id, interactionId);
  assert.ok(!afterDuplicate.items.some((item) => item.id === duplicateId), 'rejected repeat must not enter later retrieval');
  assert.equal(afterDuplicate.contextText, '1. ' + responseText);

  const session = await ctx.sessionQuery.readSession(runSessionId);
  const sessionReplyTexts = findAssistantTexts(session);
  assert.ok(sessionReplyTexts.length > 0, 'session log must contain the assistant reply');
  assert.equal(
    sessionReplyTexts[sessionReplyTexts.length - 1],
    deliveredReply,
    'generated reply must be delivered to the session unchanged'
  );

  const baselinePatientId = 'eval-baseline-patient-' + suffix;
  const baselineInteractionId = 'eval-baseline-interaction-' + suffix;
  const baselineDuplicateId = 'eval-baseline-repeat-' + suffix;
  const baselineResponses = [
    {
      tool: feedbackToolName,
      arguments: {
        action: 'query',
        patientId: baselinePatientId,
        queryVector: [1, 0],
        topK: 5
      }
    },
    {
      tool: feedbackToolName,
      arguments: {
        action: 'submit',
        patientId: baselinePatientId,
        id: baselineInteractionId,
        timestamp: '2026-01-01T00:00:00.000Z',
        query: 'current clinical query',
        response: responseText,
        decision: 'accepted',
        imageRef: 'image-baseline-' + suffix,
        imageDescription: 'chest image',
        visualVector: [1, 0]
      }
    },
    {
      tool: feedbackToolName,
      arguments: {
        action: 'query',
        patientId: baselinePatientId,
        queryVector: [1, 0],
        topK: 5
      }
    },
    {
      tool: feedbackToolName,
      arguments: {
        action: 'submit',
        patientId: baselinePatientId,
        id: baselineDuplicateId,
        timestamp: '2026-01-01T00:01:00.000Z',
        query: 'repeat clinical query',
        response: duplicateResponse,
        decision: 'accepted',
        imageRef: 'image-baseline-repeat-' + suffix,
        imageDescription: 'chest image',
        visualVector: [1, 0]
      }
    },
    {
      tool: feedbackToolName,
      arguments: {
        action: 'query',
        patientId: baselinePatientId,
        queryVector: [1, 0],
        topK: 5
      }
    },
    deliveredReply
  ];
  const baseline = await runBaselineTask({ prompt, responses: baselineResponses });
  assert.ok(Array.isArray(baseline.events), 'baseline events must be an array');
  assert.ok(baseline.requests.length >= 2, 'baseline task must execute a real turn');
  assert.equal(
    collectPluginToolPayloads(baseline.events).length,
    0,
    'baseline without plugin must not produce feedback plugin payloads'
  );
  const baselineCalls = baseline.events.filter((event) => event.type === 'tool/call' && event.data?.name === feedbackToolName);
  for (const call of baselineCalls) {
    const message = baseline.events.find(
      (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'baseline tool call must have a result event');
    assert.equal(message.isError, true, 'baseline must not execute the feedback plugin tool successfully');
  }
}
