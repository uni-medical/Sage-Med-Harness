const TOOL_NAME = 'sessionStateRestoreControl';
const RESTORE_HEADER = '[sessionStateRestore]';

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

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory');

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === TOOL_NAME),
    'session state restore tool is not registered',
  );

  const suffix = globalThis.crypto.randomUUID();

  const callTool = async (args, agent) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool result missing');
    return hit.result;
  };

  const assertOk = (item) => {
    assert.equal(item.isError, false, item.error?.message);
  };

  {
    const exchangeId = `ex-${suffix}`;
    const priorText = `synthetic-alpha-${suffix}`;
    const rawQuery = `Use {{ref:${exchangeId}}} now`;
    const expectedResolved = `Use ${priorText} now`;
    try {
      let item = await callTool({ action: 'clear' });
      assertOk(item);
      assert.equal(item.value.done, true);

      item = await callTool({ action: 'set-enabled', restoresEnabled: true });
      assertOk(item);
      assert.equal(item.value.enabled, true);

      item = await callTool({ action: 'update', exchange: { id: exchangeId, text: priorText } });
      assertOk(item);
      assert.equal(item.value.saved, true);
      assert.equal(item.value.exchangeCount, 1);

      item = await callTool({ action: 'followup', query: rawQuery });
      assertOk(item);
      assert.equal(item.value.restored, true);
      assert.equal(item.value.resolved, true);
      assert.equal(item.value.resolvedCount, 1);
      assert.deepEqual([...item.value.unresolved], []);
      assert.equal(item.value.resolvedQuery, expectedResolved);
      assert.equal(typeof item.value.context, 'string');
      assert.ok(item.value.context.includes(`[${exchangeId}] ${priorText}`));

      const positivePrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
      assert.ok(positivePrompt.includes(RESTORE_HEADER));
      assert.ok(positivePrompt.includes(priorText));
      assert.ok(positivePrompt.includes(`Resolved follow-up query: ${expectedResolved}`));

      item = await callTool({ action: 'set-enabled', restoresEnabled: false });
      assertOk(item);
      assert.equal(item.value.enabled, false);

      item = await callTool({ action: 'followup', query: rawQuery });
      assertOk(item);
      assert.equal(item.value.restored, false);
      assert.equal(item.value.reason, 'restore-disabled');
      assert.equal(item.value.resolved, false);
      assert.equal(item.value.resolvedQuery, rawQuery);
      assert.equal(item.value.context, null);

      const disabledPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
      assert.ok(!disabledPrompt.includes(RESTORE_HEADER));
      assert.ok(!disabledPrompt.includes(priorText));
      assert.ok(!disabledPrompt.includes(`Resolved follow-up query: ${expectedResolved}`));

      item = await callTool({ action: 'set-enabled', restoresEnabled: true });
      assertOk(item);
      assert.equal(item.value.enabled, true);

      const reenabledPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
      assert.ok(reenabledPrompt.includes(RESTORE_HEADER));
      assert.ok(reenabledPrompt.includes(`[${exchangeId}] ${priorText}`));
      assert.ok(!reenabledPrompt.includes('Resolved follow-up query'));
    } finally {
      try { await callTool({ action: 'clear' }); } catch {}
    }
  }

  {
    const key = `sess-mix-${suffix}`;
    const exchangeId = `mix-${suffix}`;
    const exchangeText = `synthetic-mix-${suffix}`;
    const missingId = `missing-${suffix}`;
    try {
      let item = await callTool({ action: 'clear', sessionId: key });
      assertOk(item);

      item = await callTool({ action: 'set-enabled', sessionId: key, restoresEnabled: true });
      assertOk(item);
      assert.equal(item.value.enabled, true);

      item = await callTool({ action: 'update', sessionId: key, exchange: { id: exchangeId, text: exchangeText } });
      assertOk(item);
      assert.equal(item.value.saved, true);

      item = await callTool({ action: 'followup', sessionId: key, query: `A {{ref:${exchangeId}}} B {{ref:${missingId}}}` });
      assertOk(item);
      assert.equal(item.value.restored, true);
      assert.equal(item.value.resolved, false);
      assert.equal(item.value.resolvedCount, 1);
      assert.equal(item.value.resolvedQuery, `A ${exchangeText} B {{ref:${missingId}}}`);
      assert.ok([...item.value.unresolved].includes(missingId));
      assert.equal(typeof item.value.context, 'string');
      assert.ok(item.value.context.includes(`[${exchangeId}] ${exchangeText}`));
    } finally {
      try { await callTool({ action: 'clear', sessionId: key }); } catch {}
    }
  }

  {
    const key = `sess-off-${suffix}`;
    const exchangeId = `off-${suffix}`;
    const rawQuery = `Use {{ref:${exchangeId}}}`;
    try {
      let item = await callTool({ action: 'set-enabled', sessionId: key, restoresEnabled: false });
      assertOk(item);
      assert.equal(item.value.enabled, false);

      item = await callTool({ action: 'update', sessionId: key, exchange: { id: exchangeId, text: `blocked-${suffix}` } });
      assertOk(item);
      assert.equal(item.value.saved, false);
      assert.equal(item.value.reason, 'restore-disabled');

      item = await callTool({ action: 'set-enabled', sessionId: key, restoresEnabled: true });
      assertOk(item);
      assert.equal(item.value.enabled, true);

      item = await callTool({ action: 'followup', sessionId: key, query: rawQuery });
      assertOk(item);
      assert.equal(item.value.restored, false);
      assert.equal(item.value.reason, 'no-saved-state');
      assert.equal(item.value.resolvedQuery, rawQuery);
      assert.equal(item.value.context, null);
    } finally {
      try { await callTool({ action: 'clear', sessionId: key }); } catch {}
    }
  }

  {
    const keyA = `sess-a-${suffix}`;
    const keyB = `sess-b-${suffix}`;
    const sharedId = `shared-${suffix}`;
    const textA = `alpha-${suffix}`;
    const textB = `beta-${suffix}`;
    try {
      let item = await callTool({ action: 'clear', sessionId: keyA });
      assertOk(item);
      item = await callTool({ action: 'clear', sessionId: keyB });
      assertOk(item);

      item = await callTool({ action: 'set-enabled', sessionId: keyA, restoresEnabled: true });
      assertOk(item);
      item = await callTool({ action: 'set-enabled', sessionId: keyB, restoresEnabled: true });
      assertOk(item);

      item = await callTool({ action: 'update', sessionId: keyA, exchange: { id: sharedId, text: textA } });
      assertOk(item);
      item = await callTool({ action: 'update', sessionId: keyB, exchange: { id: sharedId, text: textB } });
      assertOk(item);

      item = await callTool({ action: 'followup', sessionId: keyA, query: `ref {{ref:${sharedId}}}` });
      assertOk(item);
      assert.equal(item.value.restored, true);
      assert.equal(item.value.resolvedQuery, `ref ${textA}`);
      assert.ok(!item.value.context.includes(textB));

      item = await callTool({ action: 'followup', sessionId: keyB, query: `ref {{ref:${sharedId}}}` });
      assertOk(item);
      assert.equal(item.value.restored, true);
      assert.equal(item.value.resolvedQuery, `ref ${textB}`);
      assert.ok(!item.value.context.includes(textA));
    } finally {
      try { await callTool({ action: 'clear', sessionId: keyA }); } catch {}
      try { await callTool({ action: 'clear', sessionId: keyB }); } catch {}
    }
  }

  {
    const agentSessionId = `sess-agent-${suffix}`;
    const created = await ctx.agents.create({ sessionId: agentSessionId });
    const conflictA = `sess-conflict-a-${suffix}`;
    const conflictB = `sess-conflict-b-${suffix}`;
    const exchangeId = `agent-ex-${suffix}`;
    const exchangeText = `synthetic-agent-${suffix}`;
    try {
      const agent = created.agent;
      let item = await callTool({ action: 'clear' }, agent);
      assertOk(item);
      assert.equal(item.value.done, true);

      item = await callTool({ action: 'set-enabled', restoresEnabled: true }, agent);
      assertOk(item);
      assert.equal(item.value.enabled, true);

      item = await callTool(
        { action: 'update', sessionId: conflictA, exchange: { id: exchangeId, text: exchangeText } },
        agent,
      );
      assertOk(item);
      assert.equal(item.value.saved, true);
      assert.notEqual(item.value.sessionKey, conflictA);
      const agentKey = item.value.sessionKey;

      item = await callTool(
        { action: 'followup', sessionId: conflictB, query: `agent {{ref:${exchangeId}}}` },
        agent,
      );
      assertOk(item);
      assert.equal(item.value.restored, true);
      assert.equal(item.value.resolved, true);
      assert.equal(item.value.resolvedQuery, `agent ${exchangeText}`);
      assert.equal(item.value.sessionKey, agentKey);

      item = await callTool({ action: 'followup', sessionId: conflictA, query: `agent {{ref:${exchangeId}}}` });
      assertOk(item);
      assert.equal(item.value.restored, false);
      assert.equal(item.value.reason, 'no-saved-state');
      assert.equal(item.value.resolvedQuery, `agent {{ref:${exchangeId}}}`);
    } finally {
      try { await callTool({ action: 'clear' }, created.agent); } catch {}
      await created.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  const suffix = globalThis.crypto.randomUUID();

  const runScripted = async (prompt, responses) => {
    const result = await runTask({ prompt, responses });
    assert.ok(Array.isArray(result.requests), 'requests must be an array');
    assert.ok(Array.isArray(result.events), 'events must be an array');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    return result;
  };

  const collectToolFlow = (result, expectedActions) => {
    const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL_NAME);
    assert.equal(calls.length, expectedActions.length, 'unexpected session-state tool call count');

    const decoded = calls.map((call) => {
      assert.equal(typeof call.data.arguments, 'string');
      return JSON.parse(call.data.arguments);
    });
    for (let index = 0; index < expectedActions.length; index += 1) {
      assert.equal(decoded[index].action, expectedActions[index], `tool call ${index} action mismatch`);
    }

    const payloads = calls.map((call) => {
      const message = result.events.find(
        (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId,
      )?.data?.message;
      assert.ok(message, `tool result missing for ${call.data.callId}`);
      assert.notEqual(message.isError, true);
      const payload = unwrap(message.content);
      assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'tool result payload must be an object');
      return payload;
    });

    return { calls, decoded, payloads };
  };

  const requestTexts = (result) => result.requests.map((request) => JSON.stringify(request));
  const restoreRequestTexts = (result) => requestTexts(result).filter((text) => text.includes(RESTORE_HEADER));

  {
    const exchangeId = `int-pos-ex-${suffix}`;
    const priorText = `synthetic-int-pos-${suffix}`;
    const rawQuery = `Please use {{ref:${exchangeId}}} for the next step`;
    const resolvedQuery = `Please use ${priorText} for the next step`;
    const responses = [
      { tool: TOOL_NAME, arguments: { action: 'clear' } },
      { tool: TOOL_NAME, arguments: { action: 'set-enabled', restoresEnabled: true } },
      { tool: TOOL_NAME, arguments: { action: 'update', exchange: { id: exchangeId, text: priorText } } },
      { tool: TOOL_NAME, arguments: { action: 'followup', query: rawQuery } },
      { tool: TOOL_NAME, arguments: { action: 'clear' } },
      'Synthetic positive completion.',
    ];
    const result = await runScripted(`Positive synthetic session state task ${suffix}`, responses);
    const { payloads } = collectToolFlow(result, ['clear', 'set-enabled', 'update', 'followup', 'clear']);

    assert.equal(payloads[0].done, true);
    assert.equal(payloads[1].enabled, true);
    assert.equal(payloads[2].saved, true);
    assert.equal(payloads[2].exchange.id, exchangeId);
    assert.equal(payloads[2].exchangeCount, 1);
    assert.equal(payloads[3].restored, true);
    assert.equal(payloads[3].resolved, true);
    assert.equal(payloads[3].resolvedCount, 1);
    assert.deepEqual([...payloads[3].unresolved], []);
    assert.equal(payloads[3].resolvedQuery, resolvedQuery);
    assert.equal(typeof payloads[3].context, 'string');
    assert.ok(payloads[3].context.includes(`[${exchangeId}] ${priorText}`));
    assert.equal(payloads[4].done, true);

    const sessionKey = payloads[0].sessionKey;
    assert.ok(typeof sessionKey === 'string' && sessionKey.length > 0);
    for (const payload of payloads) {
      assert.equal(payload.sessionKey, sessionKey);
    }

    const restoreTexts = restoreRequestTexts(result);
    assert.equal(restoreTexts.length, 2, 'enabled saved state must be injected for both post-update requests');
    assert.ok(restoreTexts[0].includes(`[${exchangeId}] ${priorText}`));
    assert.ok(!restoreTexts[0].includes('Resolved follow-up query:'));
    assert.ok(restoreTexts[1].includes(`[${exchangeId}] ${priorText}`));
    assert.ok(restoreTexts[1].includes(`Resolved follow-up query: ${resolvedQuery}`));
  }

  {
    const exchangeId = `int-neg-ex-${suffix}`;
    const priorText = `synthetic-int-neg-${suffix}`;
    const rawQuery = `Please keep {{ref:${exchangeId}}} unresolved`;
    const responses = [
      { tool: TOOL_NAME, arguments: { action: 'clear' } },
      { tool: TOOL_NAME, arguments: { action: 'set-enabled', restoresEnabled: true } },
      { tool: TOOL_NAME, arguments: { action: 'update', exchange: { id: exchangeId, text: priorText } } },
      { tool: TOOL_NAME, arguments: { action: 'set-enabled', restoresEnabled: false } },
      { tool: TOOL_NAME, arguments: { action: 'followup', query: rawQuery } },
      { tool: TOOL_NAME, arguments: { action: 'clear' } },
      'Synthetic negative completion.',
    ];
    const result = await runScripted(`Negative synthetic session state task ${suffix}`, responses);
    const { payloads } = collectToolFlow(
      result,
      ['clear', 'set-enabled', 'update', 'set-enabled', 'followup', 'clear'],
    );

    assert.equal(payloads[0].done, true);
    assert.equal(payloads[1].enabled, true);
    assert.equal(payloads[2].saved, true);
    assert.equal(payloads[3].enabled, false);
    assert.equal(payloads[4].restored, false);
    assert.equal(payloads[4].reason, 'restore-disabled');
    assert.equal(payloads[4].resolved, false);
    assert.equal(payloads[4].resolvedQuery, rawQuery);
    assert.equal(payloads[4].context, null);
    assert.equal(payloads[5].done, true);

    const restoreTexts = restoreRequestTexts(result);
    assert.equal(restoreTexts.length, 1, 'state must be injected only before disabling');
    assert.ok(restoreTexts[0].includes(`[${exchangeId}] ${priorText}`));
    const texts = requestTexts(result);
    assert.ok(!texts[texts.length - 1].includes(RESTORE_HEADER), 'disabled follow-up still injected state');
  }

  {
    const missingId = `int-missing-${suffix}`;
    const rawQuery = `Unresolved {{ref:${missingId}}}`;
    const responses = [
      { tool: TOOL_NAME, arguments: { action: 'clear' } },
      { tool: TOOL_NAME, arguments: { action: 'set-enabled', restoresEnabled: true } },
      { tool: TOOL_NAME, arguments: { action: 'followup', query: rawQuery } },
      { tool: TOOL_NAME, arguments: { action: 'clear' } },
      'Synthetic empty completion.',
    ];
    const result = await runScripted(`Empty synthetic session state task ${suffix}`, responses);
    const { payloads } = collectToolFlow(result, ['clear', 'set-enabled', 'followup', 'clear']);

    assert.equal(payloads[0].done, true);
    assert.equal(payloads[1].enabled, true);
    assert.equal(payloads[2].restored, false);
    assert.equal(payloads[2].reason, 'no-saved-state');
    assert.equal(payloads[2].resolved, false);
    assert.equal(payloads[2].resolvedQuery, rawQuery);
    assert.equal(payloads[2].context, null);
    assert.equal(payloads[3].done, true);
    assert.equal(restoreRequestTexts(result).length, 0, 'empty session state must not be injected');
  }
}
