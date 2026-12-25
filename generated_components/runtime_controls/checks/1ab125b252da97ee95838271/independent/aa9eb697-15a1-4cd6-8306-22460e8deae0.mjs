const PLUGIN_PREFIX = 'evaluationFeedback';
const TOOL_NAME = 'evaluationFeedbackSelect';

function textOf(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch (_err) { return String(value); }
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_err) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_err) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_err) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_err) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.tools, 'ctx.tools is available');
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt is available');
  assert.ok(typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions is a function');

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions is an array');
  assert.ok(defs.some((d) => d.name === TOOL_NAME), 'evaluationFeedback tool is registered');

  const unique = globalThis.crypto.randomUUID();
  const tokenA = `ef-${unique}-A`;
  const tokenB = `ef-${unique}-B`;
  const before = textOf(await ctx.systemPrompt.assemble({}));
  assert.ok(!before.includes(tokenB), 'selected token is absent before feedback');

  const callId = globalThis.crypto.randomUUID();
  const args = {
    clientId: `client-${unique}`,
    modity: `modal-${unique}`,
    version: `adapter-${unique}`,
    candidateGroupId: `group-${unique}`,
    candidates: [
      { index: 0, text: tokenA, pointScore: 10 },
      { index: 1, text: tokenB, pointScore: 8 }
    ],
    pairwise: [
      { i: 0, j: 1, forward: 1, reverse: 1 }
    ]
  };

  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });

  assert.ok(batch && Array.isArray(batch.results), 'tool batch results is an array');
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'tool result is present for the call');
  const item = hit.result;
  assert.ok(item && typeof item === 'object', 'tool result envelope is an object');
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.ok(value && typeof value === 'object', 'tool value is an object');

  // Independent derivation: consistent pair (forward=reverse=1) creates edge 1 -> 0.
  // depth(1)=1, depth(0)=0, so graph-depth selection picks index 1 despite pointScore 8 < 10.
  assert.equal(value.selected.index, 1);
  assert.equal(value.selected.text, tokenB);
  assert.equal(value.selected.pointScore, 8);
  assert.equal(value.selected.depth, 1);
  assert.equal(value.graph.nodes.length, 2);
  assert.equal(value.graph.edges.length, 1);
  assert.equal(value.graph.edges[0].from, 1);
  assert.equal(value.graph.edges[0].to, 0);
  assert.equal(value.bpopEntry.clientId, args.clientId);
  assert.equal(value.bpopEntry.modity, args.modity);
  assert.equal(value.bpopEntry.version, args.version);
  assert.equal(value.bpopEntry.candidateGroupId, args.candidateGroupId);
  assert.equal(value.bpopEntry.sessionId, 'default');
  assert.equal(value.bpopEntry.selectedIndex, 1);
  assert.equal(value.bpopEntry.graph.edges.length, 1);

  const after = textOf(await ctx.systemPrompt.assemble({}));
  assert.ok(after.includes(`[${PLUGIN_PREFIX}] selected candidate #1;`), 'selected candidate metadata is injected into the prompt');
  assert.ok(after.includes(tokenB), 'selected candidate text is injected into the prompt');
  assert.ok(!after.includes(tokenA), 'unselected candidate text is not injected into the prompt');

  // Tie case: no pairwise edges, equal depth 0; higher pointScore 9 wins, then smaller index 0.
  const tieCallId = globalThis.crypto.randomUUID();
  const tieTokenLow = `ef-${unique}-low`;
  const tieTokenHigh0 = `ef-${unique}-high0`;
  const tieTokenHigh1 = `ef-${unique}-high1`;
  const tieArgs = {
    clientId: `client-tie-${unique}`,
    modity: `modal-tie-${unique}`,
    version: `adapter-tie-${unique}`,
    candidateGroupId: `group-tie-${unique}`,
    candidates: [
      { index: 2, text: tieTokenLow, pointScore: 5 },
      { index: 0, text: tieTokenHigh0, pointScore: 9 },
      { index: 1, text: tieTokenHigh1, pointScore: 9 }
    ],
    pairwise: []
  };

  const tieBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: tieCallId,
      name: TOOL_NAME,
      arguments: JSON.stringify(tieArgs)
    }],
    signal: new AbortController().signal
  });

  assert.ok(tieBatch && Array.isArray(tieBatch.results), 'tie tool batch results is an array');
  const tieHit = tieBatch.results.find((r) => r.callId === tieCallId);
  assert.ok(tieHit, 'tie tool result is present for the call');
  const tieItem = tieHit.result;
  assert.equal(tieItem.isError, false, tieItem.error?.message);
  const tieValue = tieItem.value;
  assert.ok(tieValue && typeof tieValue === 'object', 'tie tool value is an object');
  assert.equal(tieValue.selected.index, 0);
  assert.equal(tieValue.selected.text, tieTokenHigh0);
  assert.equal(tieValue.selected.pointScore, 9);
  assert.equal(tieValue.selected.depth, 0);
  assert.equal(tieValue.graph.edges.length, 0);
  assert.equal(tieValue.bpopEntry.candidateGroupId, tieArgs.candidateGroupId);

  const afterTie = textOf(await ctx.systemPrompt.assemble({}));
  assert.ok(afterTie.includes(tieTokenHigh0), 'tie-selected candidate text is injected into the prompt');
  assert.ok(!afterTie.includes(tieTokenLow), 'lower point candidate is not injected into the prompt');
  assert.ok(!afterTie.includes(tieTokenHigh1), 'larger-index tied candidate is not injected into the prompt');

  // Boundary/rejection path: duplicate candidate index must be rejected and must not alter state.
  const badCallId = globalThis.crypto.randomUUID();
  const badToken = `ef-${unique}-bad`;
  const badArgs = {
    clientId: `client-bad-${unique}`,
    modity: `modal-bad-${unique}`,
    version: `adapter-bad-${unique}`,
    candidateGroupId: `group-bad-${unique}`,
    candidates: [
      { index: 0, text: badToken, pointScore: 1 },
      { index: 0, text: `ef-${unique}-dup`, pointScore: 2 }
    ],
    pairwise: []
  };

  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: TOOL_NAME,
      arguments: JSON.stringify(badArgs)
    }],
    signal: new AbortController().signal
  });

  assert.ok(badBatch && Array.isArray(badBatch.results), 'invalid tool batch results is an array');
  const badHit = badBatch.results.find((r) => r.callId === badCallId);
  assert.ok(badHit, 'invalid tool result is present for the call');
  const badItem = badHit.result;
  assert.equal(badItem.isError, true, 'duplicate candidate index is rejected with isError true');

  const afterBad = textOf(await ctx.systemPrompt.assemble({}));
  assert.ok(!afterBad.includes(badToken), 'rejected input does not leak into the prompt');
  assert.ok(afterBad.includes(tieTokenHigh0), 'rejected input does not overwrite the prior selected response');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(typeof runTask === 'function', 'runTask is available');

  const unique = globalThis.crypto.randomUUID();
  const tokenA = `ef-int-${unique}-A`;
  const tokenB = `ef-int-${unique}-B`;
  const clientId = `client-int-${unique}`;
  const modalityValue = `modal-int-${unique}`;
  const version = `adapter-int-${unique}`;
  const candidateGroupId = `group-int-${unique}`;

  const result = await runTask({
    prompt: `Evaluate candidate group ${unique} and deliver the selected response.`,
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          clientId,
          modity: modalityValue,
          version,
          candidateGroupId,
          candidates: [
            { index: 0, text: tokenA, pointScore: 10 },
            { index: 1, text: tokenB, pointScore: 8 }
          ],
          pairwise: [
            { i: 0, j: 1, forward: 1, reverse: 1 }
          ]
        }
      },
      `Completed ${unique}`
    ]
  });

  assert.ok(result && typeof result === 'object', 'runTask returns an object');
  assert.ok(Array.isArray(result.requests), 'runTask result has a requests array');
  assert.ok(result.requests.length >= 2, 'runTask issued at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask result has an events array');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === TOOL_NAME);
  assert.ok(call?.data?.callId, 'tool/call event for evaluationFeedbackSelect is present');
  const message = result.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'matching tool/result event is present');
  assert.notEqual(message.isError, true, 'evaluationFeedback tool call succeeded');

  const payload = decodeToolPayload(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload is an object');
  assert.ok(payload.selected && typeof payload.selected === 'object', 'decoded payload has a selected candidate');

  // Independent derivation: pair (1 vs 0) consistently favors index 1, creating edge 1 -> 0.
  // depth(1)=1 > depth(0)=0, so index 1 is selected even though its pointScore 8 is below 10.
  assert.equal(payload.selected.index, 1);
  assert.equal(payload.selected.text, tokenB);
  assert.equal(payload.selected.pointScore, 8);
  assert.equal(payload.selected.depth, 1);
  assert.equal(payload.graph.edges.length, 1);
  assert.equal(payload.graph.edges[0].from, 1);
  assert.equal(payload.graph.edges[0].to, 0);
  assert.equal(payload.bpopEntry.clientId, clientId);
  assert.equal(payload.bpopEntry.modity, modalityValue);
  assert.equal(payload.bpopEntry.version, version);
  assert.equal(payload.bpopEntry.candidateGroupId, candidateGroupId);
  assert.equal(payload.bpopEntry.selectedIndex, 1);

  const laterRequestsText = result.requests.slice(1).map((r) => textOf(r)).join('\n');
  const injectionPrefix = `[${PLUGIN_PREFIX}] selected candidate #1; client=${clientId}; modality=${modalityValue}; version=${version}; candidateGroup=${candidateGroupId};`;
  assert.ok(laterRequestsText.includes(injectionPrefix), 'selected response metadata is injected into a subsequent prompt');
  assert.ok(laterRequestsText.includes(tokenB), 'subsequent prompt context includes the selected candidate text');
}
