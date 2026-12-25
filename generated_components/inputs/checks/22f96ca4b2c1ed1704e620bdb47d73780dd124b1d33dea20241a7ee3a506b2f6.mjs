export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'medContextMemory_endSession';
  const MU_MARKER = '[medContextMemory:Mu]';
  const uid = (prefix) => prefix + '-' + globalThis.crypto.randomUUID();

  const callTool = async (toolName, input, hostCtx, hostAssert) => {
    const callId = uid('call');
    const batch = await hostCtx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    hostAssert.ok(hit, 'tool result is missing');
    const item = hit.result;
    hostAssert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === TOOL_NAME),
    'medContextMemory_endSession must be registered'
  );

  const clientA = uid('medCM-clientA');
  const clientB = uid('medCM-clientB');
  const sessionA = uid('medCM-sessionA');
  const sessionA2 = uid('medCM-sessionA2');
  const sessionB = uid('medCM-sessionB');
  const summaryA = uid('medCM-summaryA');
  const summaryA2 = uid('medCM-summaryA2');
  const summaryB = uid('medCM-summaryB');
  const stateA = uid('medCM-stateA');
  const stateB = uid('medCM-stateB');
  const goalA = uid('medCM-goalA');
  const goalB = uid('medCM-goalB');
  const themeA = uid('medCM-themeA');
  const themeB = uid('medCM-themeB');

  const turnsA = [
    { role: 'client', content: 'first synthetic client turn' },
    { role: 'counselor', content: 'first synthetic counselor turn' }
  ];
  const payloadA = {
    clientId: clientA,
    sessionId: sessionA,
    turns: turnsA,
    memory: {
      summary: summaryA,
      clientState: stateA,
      goals: [goalA],
      unresolvedThemes: [themeA]
    }
  };
  const expectedTurnCountA = turnsA.length; // stored turn count must equal realized turns length

  const before = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA, sessionId: sessionA }));
  assert.ok(!before.includes(MU_MARKER), 'Mu must not be injected before the session-boundary update');
  assert.ok(!before.includes(summaryA), 'no previous summary should be injected for a fresh client');

  const writtenA = await callTool(TOOL_NAME, payloadA, ctx, assert);
  assert.equal(writtenA.ok, true, writtenA.reason);
  assert.equal(writtenA.memory.clientId, clientA);
  assert.equal(writtenA.memory.sessionId, sessionA);
  assert.equal(writtenA.memory.turnCount, expectedTurnCountA);

  const assembledByClient = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA }));
  assert.ok(assembledByClient.includes(MU_MARKER), 'Mu block must appear after boundary write');
  assert.ok(assembledByClient.includes(summaryA), 'summary must be injected');
  assert.ok(assembledByClient.includes(stateA), 'client state must be injected');
  assert.ok(assembledByClient.includes(goalA), 'goal must be injected');
  assert.ok(assembledByClient.includes(themeA), 'unresolved theme must be injected');
  assert.ok(assembledByClient.includes(sessionA), 'source session id must be injected');

  const assembledBySession = JSON.stringify(await ctx.systemPrompt.assemble({ sessionId: sessionA }));
  assert.ok(assembledBySession.includes(MU_MARKER), 'sessionId mapping must resolve the client Mu');
  assert.ok(assembledBySession.includes(summaryA), 'sessionId mapping must inject the stored memory');

  const payloadB = {
    clientId: clientB,
    sessionId: sessionB,
    turns: [{ role: 'client', content: 'other synthetic client turn' }],
    memory: {
      summary: summaryB,
      clientState: stateB,
      goals: [goalB],
      unresolvedThemes: [themeB]
    }
  };
  const writtenB = await callTool(TOOL_NAME, payloadB, ctx, assert);
  assert.equal(writtenB.ok, true, writtenB.reason);
  assert.equal(writtenB.memory.turnCount, payloadB.turns.length);

  const assembledA = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA }));
  const assembledB = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientB }));
  assert.ok(assembledA.includes(summaryA), 'client A must keep its own memory');
  assert.ok(!assembledA.includes(summaryB), 'client A must not receive client B memory');
  assert.ok(assembledB.includes(summaryB), 'client B must receive its own memory');
  assert.ok(!assembledB.includes(summaryA), 'client B must not receive client A memory');

  const unknown = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: uid('medCM-unknown') }));
  assert.ok(!unknown.includes(MU_MARKER), 'unknown client must not receive any Mu');

  const payloadA2 = {
    clientId: clientA,
    sessionId: sessionA2,
    turns: [{ role: 'client', content: 'second synthetic session turn' }],
    memory: {
      summary: summaryA2,
      clientState: stateA,
      goals: [goalA],
      unresolvedThemes: [themeA]
    }
  };
  const expectedTurnCountA2 = payloadA2.turns.length;
  const writtenA2 = await callTool(TOOL_NAME, payloadA2, ctx, assert);
  assert.equal(writtenA2.ok, true, writtenA2.reason);
  assert.equal(writtenA2.memory.turnCount, expectedTurnCountA2);
  const assembledA2 = JSON.stringify(await ctx.systemPrompt.assemble({ sessionId: sessionA2 }));
  assert.ok(assembledA2.includes(summaryA2), 'updated Mu must appear for the same client');
  assert.ok(!assembledA2.includes(summaryA), 'overwrite must replace the earlier summary');

  const invalid = await callTool(
    TOOL_NAME,
    {
      clientId: clientA,
      sessionId: uid('medCM-badSession'),
      turns: [],
      memory: {
        summary: uid('medCM-badSummary'),
        clientState: stateA,
        goals: [goalA],
        unresolvedThemes: [themeA]
      }
    },
    ctx,
    assert
  );
  assert.equal(invalid.ok, false);
  assert.ok(typeof invalid.reason === 'string' && invalid.reason.length > 0);
  const afterInvalid = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA, sessionId: sessionA2 }));
  assert.ok(afterInvalid.includes(summaryA2), 'rejected update must leave existing Mu intact');

  const invalidClient = await callTool(
    TOOL_NAME,
    {
      clientId: '   ',
      sessionId: uid('medCM-badClientSession'),
      turns: [{ role: 'client', content: 'turn for invalid client' }],
      memory: {
        summary: uid('medCM-badClientSummary'),
        clientState: stateA,
        goals: [goalA],
        unresolvedThemes: [themeA]
      }
    },
    ctx,
    assert
  );
  assert.equal(invalidClient.ok, false);
  assert.ok(typeof invalidClient.reason === 'string' && invalidClient.reason.length > 0);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'medContextMemory_endSession';
  const MU_MARKER = '[medContextMemory:Mu]';
  const uid = (prefix) => prefix + '-' + globalThis.crypto.randomUUID();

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

  const clientId = uid('medCM-int-client');
  const sessionId = uid('medCM-int-session');
  const summary = uid('medCM-int-summary');
  const clientState = uid('medCM-int-state');
  const goal = uid('medCM-int-goal');
  const theme = uid('medCM-int-theme');
  const turns = [
    { role: 'client', content: 'integration synthetic client turn' },
    { role: 'counselor', content: 'integration synthetic counselor turn' }
  ];
  const expectedTurnCount = turns.length; // turnCount must equal realized turns length
  const toolArgs = {
    clientId,
    sessionId,
    turns,
    memory: {
      summary,
      clientState,
      goals: [goal],
      unresolvedThemes: [theme]
    }
  };

  const result = await runTask({
    prompt: 'Run a session-boundary memory update for this synthetic client and then confirm completion.',
    responses: [
      { tool: TOOL_NAME, arguments: toolArgs },
      'Memory update complete.'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
  assert.ok(result.requests.length >= 2, 'expected at least two requests for tool call and confirmation');
  assert.ok(Array.isArray(result.events), 'result.events must be an array');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === TOOL_NAME);
  assert.ok(call?.data?.callId, 'tool/call event for ' + TOOL_NAME + ' is missing');

  const message = result.events.find(
    (event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result event linked by toolCallId is missing');
  assert.notEqual(message.isError, true, message?.error?.message);

  const payload = unwrap(message.content);
  assert.ok(payload && payload.ok === true, 'boundary update must succeed' + (payload?.reason ? ': ' + payload.reason : ''));
  assert.equal(payload.memory.clientId, clientId);
  assert.equal(payload.memory.sessionId, sessionId);
  assert.equal(payload.memory.turnCount, expectedTurnCount);

  const assembled = JSON.stringify(await ctx.systemPrompt.assemble({ clientId, sessionId }));
  assert.ok(assembled.includes(MU_MARKER), 'Mu block must be injected into the prompt after the boundary update');
  assert.ok(assembled.includes(summary), 'summary must appear in the injected context');
  assert.ok(assembled.includes(clientState), 'client state must appear in the injected context');
  assert.ok(assembled.includes(goal), 'goal must appear in the injected context');
  assert.ok(assembled.includes(theme), 'unresolved theme must appear in the injected context');
}
