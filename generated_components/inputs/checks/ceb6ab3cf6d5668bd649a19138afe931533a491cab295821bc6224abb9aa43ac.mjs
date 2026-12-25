export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = ctx.reflect.get('maskLegalAction');
  assert.ok(service && typeof service.select === 'function', 'maskLegalAction service must be registered');

  const toolName = 'mask_legal_action_sample';
  const definitions = ctx.tools.definitions();
  assert.ok(definitions.some((def) => def.name === toolName), 'mask_legal_action_sample tool must be registered');

  // Synthetic supernet G: current container v1, legal outgoing edge v1 -> v2 only.
  // Legal set A(s_t) = {(v2, lab), (v2, scan), EARLY EXIT}; (v9, external) is infeasible
  // but carries a non-zero pre-normalization weight (20).
  const fixture = {
    state: { currentContainer: 'v1' },
    edges: [{ from: 'v1', to: 'v2' }],
    weights: [
      { action: { container: 'v2', tool: 'lab' }, weight: 50 },
      { action: { container: 'v2', tool: 'scan' }, weight: 30 },
      { action: { container: 'v9', tool: 'external' }, weight: 20 },
      { action: { earlyExit: true }, weight: 10 }
    ],
    draw: 0.8
  };

  const near = (actual, expected, label) => {
    assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-12, `${label}: expected ${expected}, got ${actual}`);
  };

  // Mask enabled (default): total legal weight = 50 + 30 + 10 = 90.
  // Uniform draw 0.8 -> 50/90 < 0.8 <= (50+30)/90 -> (v2, scan) with probability 30/90.
  const enabled = service.select({ ...fixture });
  assert.deepEqual(enabled.action, { container: 'v2', tool: 'scan' });
  near(enabled.probability, 30 / 90, 'enabled sampled probability');
  assert.equal(enabled.distribution.length, 4);
  near(enabled.distribution[0].probability, 50 / 90, 'enabled legal lab probability');
  near(enabled.distribution[1].probability, 30 / 90, 'enabled legal scan probability');
  assert.equal(enabled.distribution[2].probability, 0, 'infeasible transition must be zeroed before normalization');
  near(enabled.distribution[3].probability, 10 / 90, 'early exit probability');
  near(
    enabled.distribution.reduce((sum, row) => sum + row.probability, 0),
    1,
    'enabled distribution must sum to 1'
  );

  // Mask disabled (negative control): no zeroing, total weight = 50 + 30 + 20 + 10 = 110.
  // Uniform draw 0.8 -> 50/110 + 30/110 = 0.727 < 0.8 <= 100/110 -> (v9, external) with 20/110.
  const disabled = service.select({ ...fixture, maskEnabled: false });
  assert.deepEqual(disabled.action, { container: 'v9', tool: 'external' });
  near(disabled.probability, 20 / 110, 'disabled sampled probability');
  assert.ok(disabled.distribution[2].probability > 0, 'unmasked infeasible transition must keep positive probability');
  near(disabled.distribution[2].probability, 20 / 110, 'disabled infeasible probability');
  near(disabled.distribution[0].probability, 50 / 110, 'disabled legal lab probability');
  near(disabled.distribution[3].probability, 10 / 110, 'disabled early exit probability');
  assert.notEqual(enabled.action.container, disabled.action.container);

  // Exhaustive uniform sweep: masked sampling must never return an infeasible action.
  const isLegal = (action) => {
    if (action && action.earlyExit === true) return true;
    return Boolean(action) && action.container === 'v2' && (action.tool === 'lab' || action.tool === 'scan');
  };
  for (let step = 0; step < 100; step += 1) {
    const draw = step / 100;
    const drawn = service.select({ ...fixture, draw });
    assert.ok(isLegal(drawn.action), `masked sampling returned infeasible action at draw ${draw}`);
    assert.ok(drawn.probability > 0, `masked sampling returned non-positive probability at draw ${draw}`);
    assert.equal(drawn.distribution[2].probability, 0, `infeasible probability not zero at draw ${draw}`);
    const unmasked = service.select({ ...fixture, draw, maskEnabled: false });
    const unmaskedInfeasible = unmasked.distribution[2].probability;
    assert.ok(unmaskedInfeasible > 0, `unmasked infeasible probability must stay positive at draw ${draw}`);
  }

  // EARLY EXIT remains legal even when G has no outgoing edges, and the only legal candidate wins.
  const noEdges = service.select({
    state: { currentContainer: 'v1' },
    edges: [],
    weights: [
      { action: { container: 'v2', tool: 'lab' }, weight: 100 },
      { action: { earlyExit: true }, weight: 1 }
    ],
    draw: 0
  });
  assert.deepEqual(noEdges.action, { earlyExit: true });
  assert.equal(noEdges.distribution[0].probability, 0, 'edge-less transition must be masked out');
  near(noEdges.probability, 1, 'only legal early exit must have probability 1');

  // Custom earlyExitAction overrides the default marker and is treated as legal.
  const customExit = service.select({
    state: { currentContainer: 'v1' },
    edges: [],
    weights: [
      { action: { kind: 'STOP' }, weight: 3 },
      { action: { container: 'v9', tool: 'external' }, weight: 100 },
      { action: { earlyExit: true }, weight: 7 }
    ],
    earlyExitAction: { kind: 'STOP' },
    draw: 0.99
  });
  assert.deepEqual(customExit.action, { kind: 'STOP' });
  near(customExit.probability, 1, 'custom early exit must be the only legal action');
  assert.equal(customExit.distribution[0].probability, 1);
  assert.equal(customExit.distribution[1].probability, 0);
  assert.equal(customExit.distribution[2].probability, 0, 'default early-exit marker is not legal when overridden');

  // Tool entry must produce the same observable masked result via the real host execution path.
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(fixture) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool call result missing');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.deepEqual(item.value.action, { container: 'v2', tool: 'scan' });
  near(item.value.probability, 30 / 90, 'tool sampled probability');
  assert.equal(item.value.distribution[2].probability, 0, 'tool result must expose zeroed infeasible probability');

  // Boundary / invalid inputs must be rejected by both the service and the tool entry.
  const invalidCases = [
    { state: { currentContainer: '' }, edges: [], weights: [{ action: { earlyExit: true }, weight: 1 }], draw: 0 },
    { state: { currentContainer: 'v1' }, edges: [], weights: [{ action: { earlyExit: true }, weight: -1 }], draw: 0 },
    { state: { currentContainer: 'v1' }, edges: [], weights: [{ action: { container: 'v2', tool: 'x' }, weight: 1 }], draw: 0 },
    { state: { currentContainer: 'v1' }, edges: [], weights: [{ action: { earlyExit: true }, weight: 1 }, { action: { earlyExit: true }, weight: 1 }], draw: 0 },
    { ...fixture, draw: 1 }
  ];
  for (const invalid of invalidCases) {
    assert.throws(() => service.select(invalid), 'invalid input must be rejected by the service');
  }
  const invalidCallId = globalThis.crypto.randomUUID();
  const invalidBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: invalidCallId, name: toolName, arguments: JSON.stringify({ state: { currentContainer: 'v1' }, edges: [], weights: [{ action: { container: 'v9', tool: 'external' }, weight: 1 }] }) }],
    signal: new AbortController().signal
  });
  const invalidHit = invalidBatch.results.find((entry) => entry.callId === invalidCallId);
  assert.ok(invalidHit, 'invalid tool call result missing');
  assert.equal(invalidHit.result.isError, true, 'no positive-weight legal candidate must be rejected as a tool error');

  // agent/created hook in the real host must install the method on the newly created Agent.
  const sessionId = `mask-legal-action-${globalThis.crypto.randomUUID()}`;
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId, signal: new AbortController().signal });
    assert.ok(created && created.agent, 'ctx.agents.create must return an agent');
    assert.equal(typeof created.agent.maskLegalActionSample, 'function', 'agent/created hook must install maskLegalActionSample');
    const hooked = created.agent.maskLegalActionSample(fixture);
    assert.deepEqual(hooked.action, { container: 'v2', tool: 'scan' });
    near(hooked.probability, 30 / 90, 'agent hook sampled probability');
    assert.equal(hooked.distribution[2].probability, 0, 'agent hook must expose masked infeasible probability');
    const hookedUnmasked = created.agent.maskLegalActionSample({ ...fixture, maskEnabled: false });
    assert.deepEqual(hookedUnmasked.action, { container: 'v9', tool: 'external' });
    assert.ok(hookedUnmasked.distribution[2].probability > 0);
  } finally {
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  function unwrap(raw) {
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

  const near = (actual, expected, label) => {
    assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-12, `${label}: expected ${expected}, got ${actual}`);
  };

  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'mask_legal_action_sample';

  // Synthetic supernet G: current container C1 has legal edges C1 -> C2 and C1 -> C3.
  // Legal set A(s_t) = {(C2, toolA), (C2, toolX), (C3, toolB), EARLY EXIT}; (C8, ghost) is excluded.
  // (C2, toolX) is legal because C2 is reachable from C1. Pre-normalization legal weights sum
  // to 40 + 15 + 20 + 40 = 115.
  const enabledArgs = {
    state: { currentContainer: 'C1', step: `t-${suffix}` },
    edges: [
      { from: 'C1', to: 'C2' },
      { from: 'C1', to: 'C3' },
      { from: 'C7', to: 'C8' }
    ],
    weights: [
      { action: { container: 'C2', tool: 'toolA' }, weight: 40 },
      { action: { container: 'C3', tool: 'toolB' }, weight: 20 },
      { action: { container: 'C8', tool: 'ghost' }, weight: 30 },
      { action: { container: 'C2', tool: 'toolX' }, weight: 15 },
      { action: { earlyExit: true }, weight: 40 }
    ],
    draw: 0.5
  };

  const unmaskedArgs = { ...enabledArgs, maskEnabled: false };

  const enabledResult = await runTask({
    prompt: `Run synthetic legal-action mask sampling for state ${suffix}.`,
    responses: [
      { tool: toolName, arguments: enabledArgs },
      'Masked legal action sampling completed.'
    ]
  });

  assert.ok(enabledResult && Array.isArray(enabledResult.requests), 'runTask must return requests');
  assert.ok(Array.isArray(enabledResult.events), 'runTask must return events');
  assert.ok(enabledResult.requests.length >= 2, 'tool round-trip must produce at least two model requests');

  const enabledCall = enabledResult.events.find((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(enabledCall?.data?.callId, 'tool/call event for mask_legal_action_sample missing');
  const decodedArgs = JSON.parse(enabledCall.data.arguments);
  assert.equal(decodedArgs.state.currentContainer, 'C1');
  assert.ok(Array.isArray(decodedArgs.edges) && decodedArgs.edges.length === 3);
  assert.ok(Array.isArray(decodedArgs.weights) && decodedArgs.weights.length === 5);

  const enabledMessage = enabledResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === enabledCall.data.callId
  )?.data?.message;
  assert.ok(enabledMessage, 'tool/result event for enabled call missing');
  assert.notEqual(enabledMessage.isError, true, 'enabled tool call must succeed');
  const enabledPayload = unwrap(enabledMessage.content);
  assert.ok(enabledPayload && Array.isArray(enabledPayload.distribution), 'enabled payload must contain distribution');
  assert.equal(enabledPayload.distribution.length, 5);

  // Mask enabled: legal total = 40 + 15 + 20 + 40 = 115. Draw 0.5 -> after 40/115 (toolA) and 60/115 (toolB)
  // the 0.5 boundary selects (C3, toolB) with probability 20/115.
  assert.deepEqual(enabledPayload.action, { container: 'C3', tool: 'toolB' });
  near(enabledPayload.probability, 20 / 115, 'enabled sampled probability');
  near(enabledPayload.distribution[0].probability, 40 / 115, 'enabled toolA probability');
  near(enabledPayload.distribution[1].probability, 20 / 115, 'enabled toolB probability');
  assert.equal(enabledPayload.distribution[2].probability, 0, 'infeasible container transition must be zeroed');
  near(enabledPayload.distribution[3].probability, 15 / 115, 'tool in reachable container C2 must remain legal');
  near(enabledPayload.distribution[4].probability, 40 / 115, 'enabled early-exit probability');
  near(
    enabledPayload.distribution.reduce((sum, row) => sum + row.probability, 0),
    1,
    'enabled distribution must sum to 1'
  );

  // Negative control through a second real task: unmasked total weight = 40+20+30+15+40 = 145.
  // Draw 0.5 -> cumulative 40/145 + 20/145 + 30/145 = 90/145 > 0.5 and 40/145+20/145 = 60/145 < 0.5,
  // so the infeasible (C8, ghost) action is sampled with positive probability 30/145.
  const unmaskedResult = await runTask({
    prompt: `Run synthetic unmasked sampling control for state ${suffix}.`,
    responses: [
      { tool: toolName, arguments: unmaskedArgs },
      'Unmasked sampling completed.'
    ]
  });

  assert.ok(unmaskedResult.requests.length >= 2, 'unmasked control must produce at least two model requests');
  const unmaskedCall = unmaskedResult.events.find((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(unmaskedCall?.data?.callId, 'tool/call event for unmasked control missing');
  const unmaskedMessage = unmaskedResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === unmaskedCall.data.callId
  )?.data?.message;
  assert.ok(unmaskedMessage, 'tool/result event for unmasked control missing');
  assert.notEqual(unmaskedMessage.isError, true, 'unmasked control call must succeed');
  const unmaskedPayload = unwrap(unmaskedMessage.content);
  assert.deepEqual(unmaskedPayload.action, { container: 'C8', tool: 'ghost' }, 'unmasked sampling must be able to pick the infeasible transition');
  near(unmaskedPayload.probability, 30 / 145, 'unmasked sampled probability');
  assert.ok(unmaskedPayload.distribution[2].probability > 0, 'unmasked infeasible transition must have positive probability');
  near(unmaskedPayload.distribution[2].probability, 30 / 145, 'unmasked infeasible probability');
  near(unmaskedPayload.distribution[3].probability, 15 / 145, 'unmasked off-edge tool probability');
  near(unmaskedPayload.distribution[4].probability, 40 / 145, 'unmasked early-exit probability');
  near(
    unmaskedPayload.distribution.reduce((sum, row) => sum + row.probability, 0),
    1,
    'unmasked distribution must sum to 1'
  );

  // The enabled and disabled runs must expose distinct normalized distributions for the same weights.
  assert.notEqual(
    enabledPayload.distribution[2].probability,
    unmaskedPayload.distribution[2].probability,
    'mask state must change the normalized distribution of the infeasible transition'
  );

  // A second enabled task in the same runtime must keep the infeasible action masked and
  // must not leak state from the previous unmasked task.
  const repeatArgs = {
    state: { currentContainer: 'C1', step: `t2-${suffix}` },
    edges: [
      { from: 'C1', to: 'C2' },
      { from: 'C1', to: 'C3' }
    ],
    weights: [
      { action: { container: 'C2', tool: 'toolA' }, weight: 40 },
      { action: { container: 'C3', tool: 'toolB' }, weight: 20 },
      { action: { container: 'C8', tool: 'ghost' }, weight: 30 },
      { action: { container: 'C2', tool: 'toolX' }, weight: 15 },
      { action: { earlyExit: true }, weight: 40 }
    ],
    draw: 0.95
  };
  const repeatResult = await runTask({
    prompt: `Re-run masked sampling for state ${suffix}.`,
    responses: [
      { tool: toolName, arguments: repeatArgs },
      'Repeated masked sampling completed.'
    ]
  });
  const repeatCall = repeatResult.events.find((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(repeatCall?.data?.callId, 'tool/call event for repeated enabled task missing');
  const repeatMessage = repeatResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === repeatCall.data.callId
  )?.data?.message;
  assert.ok(repeatMessage, 'tool/result event for repeated enabled task missing');
  assert.notEqual(repeatMessage.isError, true);
  const repeatPayload = unwrap(repeatMessage.content);
  assert.equal(repeatPayload.distribution[2].probability, 0, 'repeated task must still zero infeasible probability');
  near(repeatPayload.distribution[3].probability, 15 / 115, 'repeated task must keep tool in reachable container C2 legal');
  // Draw 0.95 -> last legal action EARLY EXIT with probability 40/115.
  assert.deepEqual(repeatPayload.action, { earlyExit: true });
  near(repeatPayload.probability, 40 / 115, 'repeated task sampled probability');

  // Rejection path through the real host: no positive-weight legal candidate is an error result
  // and must not prevent the turn from completing.
  const rejectedResult = await runTask({
    prompt: `Run synthetic masking with no legal positive-weight action for state ${suffix}.`,
    responses: [
      {
        tool: toolName,
        arguments: {
          state: { currentContainer: 'C1', step: `reject-${suffix}` },
          edges: [{ from: 'C1', to: 'C2' }],
          weights: [
            { action: { container: 'C9', tool: 'elsewhere' }, weight: 5 },
            { action: { earlyExit: true }, weight: 0 }
          ]
        }
      },
      'Rejected sample handled.'
    ]
  });
  assert.ok(rejectedResult.requests.length >= 2);
  const rejectedCall = rejectedResult.events.find((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(rejectedCall?.data?.callId, 'tool/call event for rejection task missing');
  const rejectedMessage = rejectedResult.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === rejectedCall.data.callId
  )?.data?.message;
  assert.ok(rejectedMessage, 'tool/result event for rejection task missing');
  assert.equal(rejectedMessage.isError, true, 'no positive-weight legal action must be reported as a tool error');

  const turnEnds = rejectedResult.events.filter((e) => e.type === 'turn/end');
  assert.ok(turnEnds.length >= 1, 'rejection task must still emit a turn end');
  const lastTurnEnd = turnEnds[turnEnds.length - 1];
  assert.equal(lastTurnEnd.data.reason?.kind, 'completed', 'turn must complete after a rejected sample');
}
