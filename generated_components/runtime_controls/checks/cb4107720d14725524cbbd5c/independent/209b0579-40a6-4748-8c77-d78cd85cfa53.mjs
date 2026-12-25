// Independent, deterministic acceptance checks for adaptive-query-revision.
// Pure ESM, no imports, no external I/O.

const TOOL_NAME = 'adaptive-query-revision-search-result';
const FOLLOWUP_MARKER = 'adaptive query revision request (synthetic orchestration)';

function normKeywords(value) {
  if (Array.isArray(value)) value = value.join(' ');
  if (typeof value !== 'string') return null;
  return value.trim().split(' ').filter((part) => part.length > 0).join(' ');
}

function decodePayload(raw) {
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

async function callTool(ctx, agent, name, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  return { callId, hit };
}

function assertRejectedToolResult(assert, hit, label) {
  assert.ok(hit, label + ' result is missing');
  const item = hit.result;
  if (item.isError === true) {
    assert.ok(item.error, label + ' isError must carry error');
  } else {
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.accepted, false, label + ' must be rejected');
  }
}

function findToolResultMessage(result, call) {
  return result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  const def = defs.find((entry) => entry.name === TOOL_NAME);
  assert.ok(def, 'adaptive-query-revision tool must be registered');

  const suffix = globalThis.crypto.randomUUID();
  const queryId = `rt-${suffix}`;

  // Enabled path, first search: explicit synthetic policy 3 relevant / 2 rewrites.
  // 1 relevant of 3 candidates is below 3 with 0 rewrites used -> retry, attempt 1.
  const first = await callTool(ctx, null, TOOL_NAME, {
    queryId,
    keywords: 'alpha kinase',
    candidateCount: 3,
    relevantCount: 1,
    requiredRelevantCount: 3,
    maxRewrites: 2,
    enabled: true
  });
  assert.ok(first.hit, 'first tool result is missing');
  assert.equal(first.hit.result.isError, false, first.hit.result.error?.message);
  const firstValue = first.hit.result.value;
  assert.equal(firstValue.accepted, true);
  assert.equal(firstValue.decision.action, 'retry');
  assert.equal(firstValue.decision.reason, 'coverage-insufficient');
  assert.equal(firstValue.decision.attempt, 1);
  assert.equal(firstValue.state.searches.length, 1);
  assert.equal(firstValue.state.rewritesRequested, 1);
  assert.ok(firstValue.state.pendingRequest, 'pending additional-search-request must exist');
  assert.equal(firstValue.state.pendingRequest.kind, 'adaptive-query-revision/additional-search-request');
  assert.equal(firstValue.state.pendingRequest.rewriteOwner, 'currentModel');
  assert.equal(firstValue.state.pendingRequest.mustChangeKeywords, true);
  assert.equal(firstValue.state.pendingRequest.attempt, 1);
  assert.equal(firstValue.state.firstKeywords, 'alpha kinase');
  assert.equal(firstValue.state.latestKeywords, 'alpha kinase');

  // Same query with revised keywords: cumulative 1+2=3 relevant meets required 3.
  const second = await callTool(ctx, null, TOOL_NAME, {
    queryId,
    keywords: 'alpha kinase pathway',
    candidateCount: 4,
    relevantCount: 2,
    requiredRelevantCount: 3,
    maxRewrites: 2,
    enabled: true
  });
  assert.ok(second.hit, 'second tool result is missing');
  assert.equal(second.hit.result.isError, false, second.hit.result.error?.message);
  const secondValue = second.hit.result.value;
  assert.equal(secondValue.accepted, true);
  assert.equal(secondValue.decision.action, 'stop');
  assert.equal(secondValue.decision.reason, 'coverage-met');
  assert.equal(secondValue.state.searches.length, 2);
  assert.deepEqual(
    secondValue.state.searches.map((s) => [s.keywords, s.candidateCount, s.relevantCount]),
    [['alpha kinase', 3, 1], ['alpha kinase pathway', 4, 2]]
  );
  assert.equal(secondValue.state.candidateCount, 7); // 3 + 4
  assert.equal(secondValue.state.relevantCount, 3); // 1 + 2
  assert.equal(secondValue.state.keywordsChangedFromFirst, true);
  assert.equal(secondValue.state.firstKeywords, 'alpha kinase');
  assert.equal(secondValue.state.latestKeywords, 'alpha kinase pathway');
  assert.equal(secondValue.state.pendingRequest, null);

  // A later recording under a raised explicit threshold still accumulates state.
  const third = await callTool(ctx, null, TOOL_NAME, {
    queryId,
    keywords: 'alpha kinase pathway evidence',
    candidateCount: 2,
    relevantCount: 1,
    requiredRelevantCount: 4,
    maxRewrites: 2,
    enabled: true
  });
  assert.ok(third.hit, 'third tool result is missing');
  assert.equal(third.hit.result.isError, false, third.hit.result.error?.message);
  const thirdValue = third.hit.result.value;
  assert.equal(thirdValue.accepted, true);
  assert.equal(thirdValue.decision.action, 'stop');
  assert.equal(thirdValue.decision.reason, 'coverage-met'); // 1 + 2 + 1 = 4 >= 4
  assert.equal(thirdValue.state.searches.length, 3);
  assert.deepEqual(
    thirdValue.state.searches.map((s) => [s.candidateCount, s.relevantCount]),
    [[3, 1], [4, 2], [2, 1]]
  );
  assert.equal(thirdValue.state.candidateCount, 9); // 3 + 4 + 2
  assert.equal(thirdValue.state.relevantCount, 4); // 1 + 2 + 1
  assert.equal(thirdValue.state.pendingRequest, null);

  // Disabled control: first search records state but never requests a rewrite.
  const disabledQueryId = `rt-dis-${suffix}`;
  const disabled = await callTool(ctx, null, TOOL_NAME, {
    queryId: disabledQueryId,
    keywords: 'gamma synthesis',
    candidateCount: 4,
    relevantCount: 1,
    requiredRelevantCount: 3,
    maxRewrites: 2,
    enabled: false
  });
  assert.ok(disabled.hit, 'disabled tool result is missing');
  assert.equal(disabled.hit.result.isError, false, disabled.hit.result.error?.message);
  const disabledValue = disabled.hit.result.value;
  assert.equal(disabledValue.accepted, true);
  assert.equal(disabledValue.decision.action, 'none');
  assert.equal(disabledValue.decision.reason, 'intervention-disabled');
  assert.notEqual(disabledValue.decision.followupSent, true);
  assert.equal(disabledValue.state.searches.length, 1);
  assert.equal(disabledValue.state.rewritesRequested, 0);
  assert.equal(disabledValue.state.pendingRequest, null);
  assert.equal(disabledValue.state.latestKeywords, 'gamma synthesis');

  // Missing policy: no requiredRelevantCount or maxRewrites -> must not invent defaults.
  const noPolicyQueryId = `rt-np-${suffix}`;
  const noPolicy = await callTool(ctx, null, TOOL_NAME, {
    queryId: noPolicyQueryId,
    keywords: 'theta pathway',
    candidateCount: 2,
    relevantCount: 0,
    enabled: true
  });
  assert.ok(noPolicy.hit, 'no-policy tool result is missing');
  assert.equal(noPolicy.hit.result.isError, false, noPolicy.hit.result.error?.message);
  const noPolicyValue = noPolicy.hit.result.value;
  assert.equal(noPolicyValue.accepted, true);
  assert.equal(noPolicyValue.decision.action, 'none');
  assert.equal(noPolicyValue.decision.reason, 'policy-required');
  assert.equal(noPolicyValue.state.rewritesRequested, 0);
  assert.equal(noPolicyValue.state.pendingRequest, null);

  // maxRewrites bound: after the one allowed rewrite, stop even though coverage is low.
  const maxQueryId = `rt-max-${suffix}`;
  const m1 = await callTool(ctx, null, TOOL_NAME, {
    queryId: maxQueryId,
    keywords: 'one term',
    candidateCount: 3,
    relevantCount: 1,
    requiredRelevantCount: 5,
    maxRewrites: 1,
    enabled: true
  });
  assert.ok(m1.hit, 'max-bound first result is missing');
  assert.equal(m1.hit.result.isError, false, m1.hit.result.error?.message);
  assert.equal(m1.hit.result.value.decision.action, 'retry');
  const m2 = await callTool(ctx, null, TOOL_NAME, {
    queryId: maxQueryId,
    keywords: 'two term',
    candidateCount: 3,
    relevantCount: 1,
    requiredRelevantCount: 5,
    maxRewrites: 1,
    enabled: true
  });
  assert.ok(m2.hit, 'max-bound second result is missing');
  assert.equal(m2.hit.result.isError, false, m2.hit.result.error?.message);
  const m2Value = m2.hit.result.value;
  assert.equal(m2Value.decision.action, 'stop');
  assert.equal(m2Value.decision.reason, 'max-rewrites-reached');
  assert.equal(m2Value.state.rewritesRequested, 1);
  assert.equal(m2Value.state.searches.length, 2);
  assert.equal(m2Value.state.pendingRequest, null);

  // Invalid/rejected inputs.
  const bad = await callTool(ctx, null, TOOL_NAME, {
    queryId: `rt-bad-${suffix}`,
    keywords: 'delta',
    candidateCount: 1,
    relevantCount: 2,
    requiredRelevantCount: 3,
    maxRewrites: 2,
    enabled: true
  });
  assertRejectedToolResult(assert, bad.hit, 'relevantCount > candidateCount');

  const blank = await callTool(ctx, null, TOOL_NAME, {
    queryId: `rt-blank-${suffix}`,
    keywords: '   ',
    candidateCount: 1,
    relevantCount: 0,
    requiredRelevantCount: 3,
    maxRewrites: 2,
    enabled: true
  });
  assertRejectedToolResult(assert, blank.hit, 'blank keywords');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const suffix = globalThis.crypto.randomUUID();
  const queryId = `int-${suffix}`;
  const firstKeywords = 'alpha kinase';
  const secondKeywords = 'alpha kinase pathway';

  // First scripted turn records insufficient coverage. The plugin must decide retry
  // and enqueue a host follow-up; the second scripted turn records the revised search.
  const result = await runTask({
    prompt: 'Record the supplied synthetic Paper Search coverage and react according to the adaptive query revision policy.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          queryId,
          keywords: firstKeywords,
          candidateCount: 3,
          relevantCount: 1,
          requiredRelevantCount: 3,
          maxRewrites: 2,
          enabled: true
        }
      },
      'Recorded the synthetic search coverage.',
      {
        tool: TOOL_NAME,
        arguments: {
          queryId,
          keywords: secondKeywords,
          candidateCount: 4,
          relevantCount: 2,
          requiredRelevantCount: 3,
          maxRewrites: 2,
          enabled: true
        }
      },
      'Completed the adaptive keyword rewrite and additional synthetic Paper Search.'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
  assert.ok(Array.isArray(result.events), 'result.events must be an array');
  assert.equal(result.requests.length, 4, 'expected initial tool step, follow-up rewrite turn and second tool step');

  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data?.name === TOOL_NAME);
  assert.equal(calls.length, 2, 'expected exactly two adaptive search recordings (initial and revised)');
  const firstCallArgs = JSON.parse(calls[0].data.arguments);
  const secondCallArgs = JSON.parse(calls[1].data.arguments);
  assert.equal(firstCallArgs.queryId, queryId);
  assert.equal(firstCallArgs.enabled, true);
  assert.equal(normKeywords(firstCallArgs.keywords), firstKeywords);
  assert.equal(secondCallArgs.queryId, queryId);
  assert.equal(secondCallArgs.enabled, true);
  assert.equal(normKeywords(secondCallArgs.keywords), secondKeywords);
  assert.notEqual(normKeywords(secondCallArgs.keywords), normKeywords(firstCallArgs.keywords));

  const firstMessage = findToolResultMessage(result, calls[0]);
  const secondMessage = findToolResultMessage(result, calls[1]);
  assert.ok(firstMessage, 'tool/result message missing for the first tool call');
  assert.ok(secondMessage, 'tool/result message missing for the second tool call');
  const firstCallPos = result.events.indexOf(calls[0]);
  const firstResultPos = result.events.findIndex((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === calls[0].data.callId);
  const secondCallPos = result.events.indexOf(calls[1]);
  const secondResultPos = result.events.findIndex((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === calls[1].data.callId);
  assert.ok(
    firstCallPos >= 0 && firstCallPos < firstResultPos && firstResultPos < secondCallPos && secondCallPos < secondResultPos,
    'tool call and result events must follow the initial then revised search order'
  );

  assert.notEqual(firstMessage.isError, true, 'first registered tool call must not fail');
  const firstPayload = decodePayload(firstMessage.content);
  assert.ok(firstPayload && typeof firstPayload === 'object', 'first tool result payload must decode to an object');
  assert.equal(firstPayload.accepted, true);
  assert.equal(firstPayload.decision.action, 'retry');
  assert.equal(firstPayload.decision.reason, 'coverage-insufficient');
  assert.equal(firstPayload.decision.attempt, 1);
  assert.equal(firstPayload.decision.followupSent, true, 'host follow-up for rewrite request must be sent');
  assert.equal(firstPayload.state.searches.length, 1);
  assert.equal(firstPayload.state.rewritesRequested, 1);
  assert.equal(firstPayload.state.pendingRequest?.rewriteOwner, 'currentModel');
  assert.equal(firstPayload.state.pendingRequest?.mustChangeKeywords, true);

  // The follow-up must be a genuinely new model request after the initial tool step,
  // carrying the previous keywords and the request for a rewrite plus extra Paper Search.
  const followupIndex = result.requests.findIndex((request) => JSON.stringify(request ?? {}).includes(FOLLOWUP_MARKER));
  assert.ok(followupIndex >= 2, 'follow-up rewrite request must be a new model request after the initial tool step');
  assert.ok(followupIndex < result.requests.length - 1, 'the follow-up turn must also receive a post-tool model request');
  const followupText = JSON.stringify(result.requests[followupIndex] ?? {});
  assert.ok(followupText.includes(firstKeywords), 'follow-up must reference the previous keywords');
  assert.ok(followupText.includes('rewrite'), 'follow-up must ask currentModel to rewrite keywords');
  assert.ok(followupText.includes('additional Paper Search'), 'follow-up must ask for an additional Paper Search');

  assert.notEqual(secondMessage.isError, true, 'second registered tool call must not fail');
  const secondPayload = decodePayload(secondMessage.content);
  assert.ok(secondPayload && typeof secondPayload === 'object', 'second tool result payload must decode to an object');
  assert.equal(secondPayload.accepted, true);
  assert.equal(secondPayload.decision.action, 'stop');
  assert.equal(secondPayload.decision.reason, 'coverage-met');
  assert.equal(secondPayload.state.searches.length, 2);
  assert.deepEqual(
    secondPayload.state.searches.map((s) => [s.keywords, s.candidateCount, s.relevantCount]),
    [[firstKeywords, 3, 1], [secondKeywords, 4, 2]]
  );
  assert.equal(secondPayload.state.candidateCount, 7); // 3 + 4
  assert.equal(secondPayload.state.relevantCount, 3); // 1 + 2
  assert.equal(secondPayload.state.keywordsChangedFromFirst, true);
  assert.equal(secondPayload.state.latestKeywords, secondKeywords);
  assert.equal(secondPayload.state.firstKeywords, firstKeywords);
  assert.equal(secondPayload.state.pendingRequest, null);

  // Disabled control in a second real turn: enabled=false must not request a rewrite
  // or start an additional search turn.
  const disabledQueryId = `int-dis-${suffix}`;
  const disabledResult = await runTask({
    prompt: 'Record the supplied synthetic Paper Search coverage for the disabled-intervention control.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          queryId: disabledQueryId,
          keywords: 'gamma synthesis',
          candidateCount: 4,
          relevantCount: 1,
          requiredRelevantCount: 3,
          maxRewrites: 2,
          enabled: false
        }
      },
      'Recorded the disabled-control synthetic search coverage.'
    ]
  });

  assert.ok(Array.isArray(disabledResult.requests), 'disabled result.requests must be an array');
  assert.ok(Array.isArray(disabledResult.events), 'disabled result.events must be an array');
  assert.equal(disabledResult.requests.length, 2, 'disabled intervention must not start an additional follow-up turn');
  const disabledFollowupIndex = disabledResult.requests.findIndex((request) => JSON.stringify(request ?? {}).includes(FOLLOWUP_MARKER));
  assert.equal(disabledFollowupIndex, -1, 'disabled intervention must not send a rewrite follow-up');
  const disabledCalls = disabledResult.events.filter((e) => e.type === 'tool/call' && e.data?.name === TOOL_NAME);
  assert.equal(disabledCalls.length, 1, 'disabled intervention must record only the first search');
  const disabledMessage = findToolResultMessage(disabledResult, disabledCalls[0]);
  assert.ok(disabledMessage, 'disabled tool/result message missing');
  assert.notEqual(disabledMessage.isError, true, 'disabled-control tool call must not fail');
  const disabledPayload = decodePayload(disabledMessage.content);
  assert.ok(disabledPayload && typeof disabledPayload === 'object', 'disabled payload must decode to an object');
  assert.equal(disabledPayload.accepted, true);
  assert.equal(disabledPayload.decision.action, 'none');
  assert.equal(disabledPayload.decision.reason, 'intervention-disabled');
  assert.notEqual(disabledPayload.decision.followupSent, true, 'disabled intervention must not send a rewrite follow-up');
  assert.equal(disabledPayload.state.searches.length, 1);
  assert.equal(disabledPayload.state.rewritesRequested, 0);
  assert.equal(disabledPayload.state.pendingRequest, null);
  assert.equal(disabledPayload.state.latestKeywords, 'gamma synthesis');
}
