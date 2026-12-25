export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute is required');
  assert.ok(typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions is required');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create is required');

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  const toolDef = defs.find((entry) => entry && entry.name === 'sessionInterruptControl');
  assert.ok(toolDef, 'sessionInterruptControl must be registered');

  const suffix = globalThis.crypto.randomUUID();
  const sessionId = `synthetic-control-${suffix}`;
  const otherId = `synthetic-other-${suffix}`;
  const unregisteredId = `synthetic-unregistered-${suffix}`;
  const signal = new AbortController().signal;

  const callTool = async (input, agent) => {
    const callId = `probe-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'sessionInterruptControl',
        arguments: JSON.stringify(input)
      }],
      ...(agent ? { agent } : {}),
      signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'sessionInterruptControl result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  let created = null;
  let cancelCalls = 0;
  let cancelObservable = false;

  try {
    let result = await callTool({ action: 'setEnabled', enabled: false });
    assert.equal(result.ok, true);
    assert.equal(result.enabled, false);

    result = await callTool({ action: 'registerSession', sessionId });
    assert.equal(result.ok, true);
    assert.equal(result.registered, true);
    assert.equal(result.active, false);
    assert.equal(result.interrupted, false);
    assert.equal(result.status, 'registered');

    result = await callTool({ action: 'registerSession', sessionId: otherId });
    assert.equal(result.ok, true);
    assert.equal(result.registered, true);
    assert.equal(result.active, false);

    created = await ctx.agents.create({ sessionId, meta: { synthetic: true } });
    assert.ok(created && created.agent, 'synthetic agent was not created');
    await Promise.resolve();

    if (typeof created.agent.cancel === 'function') {
      try {
        const originalCancel = created.agent.cancel;
        created.agent.cancel = function (...args) {
          cancelCalls += 1;
          return originalCancel.apply(this, args);
        };
        cancelObservable = typeof created.agent.cancel === 'function' && created.agent.cancel !== originalCancel;
      } catch {}
    }

    result = await callTool({ action: 'status', sessionId }, created.agent);
    assert.equal(result.active, true, 'synthetic session should be active after host creation');
    assert.equal(result.interrupted, false);
    assert.equal(result.status, 'active');

    result = await callTool({ action: 'stop', sessionId }, created.agent);
    assert.equal(result.interrupted, false);
    assert.equal(result.reason, 'control-disabled');
    assert.equal(result.control?.status, 'active');
    if (cancelObservable) {
      assert.equal(cancelCalls, 0, 'disabled control must not cancel the agent');
    }

    result = await callTool({ action: 'status', sessionId }, created.agent);
    assert.equal(result.active, true);
    assert.equal(result.interrupted, false);

    result = await callTool({ action: 'setEnabled', enabled: true });
    assert.equal(result.ok, true);
    assert.equal(result.enabled, true);

    result = await callTool({ action: 'stop' });
    assert.equal(result.interrupted, false);
    assert.equal(result.reason, 'missing-session-id');

    result = await callTool({ action: 'stop', sessionId: otherId });
    assert.equal(result.interrupted, false);
    assert.equal(result.reason, 'not-active-session');

    result = await callTool({ action: 'stop', sessionId: otherId }, created.agent);
    assert.equal(result.interrupted, false);
    assert.equal(result.reason, 'agent-session-mismatch');
    if (cancelObservable) {
      assert.equal(cancelCalls, 0, 'mismatched stop must not cancel the agent');
    }

    result = await callTool({ action: 'stop', sessionId: unregisteredId });
    assert.equal(result.interrupted, false);
    assert.equal(result.reason, 'not-synthetic-session');

    result = await callTool({ action: 'stop', sessionId }, created.agent);
    assert.equal(result.interrupted, true);
    assert.equal(result.control?.status, 'interrupted');
    assert.equal(result.control?.active, false);
    assert.equal(result.control?.activeSessionId, null);
    if (cancelObservable) {
      assert.equal(cancelCalls, 1, 'enabled control must cancel the matching active agent exactly once');
    }

    result = await callTool({ action: 'status', sessionId }, created.agent);
    assert.equal(result.interrupted, true);
    assert.equal(result.active, false);
    assert.equal(result.status, 'interrupted');
    assert.equal(result.activeSessionId, null);

    result = await callTool({ action: 'stop', sessionId }, created.agent);
    assert.equal(result.interrupted, false);
    assert.equal(result.reason, 'already-interrupted');
    if (cancelObservable) {
      assert.equal(cancelCalls, 1, 'repeated stop must not cancel the agent again');
    }
  } finally {
    try {
      await callTool({ action: 'setEnabled', enabled: false });
    } catch {}
    if (created && typeof created.dispose === 'function') {
      try {
        await Promise.resolve(created.dispose());
      } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  function unwarp(raw) {
    let value = raw;
    for (let index = 0; index < 4; index += 1) {
      if (Array.isArray(value) && typeof value[0]?.text === 'string') {
        try {
          value = JSON.parse(value[0].text);
          continue;
        } catch {
          return value;
        }
      }
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
          continue;
        } catch {
          return value;
        }
      }
      if (value && typeof value.content === 'string') {
        try {
          value = JSON.parse(value.content);
          continue;
        } catch {
          return value;
        }
      }
      if (value && Array.isArray(value.content) && typeof value.content[0]?.text === 'string') {
        try {
          value = JSON.parse(value.content[0].text);
          continue;
        } catch {
          return value;
        }
      }
      return value;
    }
    return value;
  }

  try {
    const result = await runTask({
      prompt: 'Call sessionInterruptControl to enable the runtime control, then confirm the action.',
      responses: [
        {
          tool: 'sessionInterruptControl',
          arguments: { action: 'setEnabled', enabled: true }
        },
        'Control has been enabled.'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
    assert.ok(result.requests.length >= 2, 'runTask must complete tool round and confirmation round');
    assert.ok(Array.isArray(result.events), 'runTask must return an events array');

    const call = result.events.find((event) => (
      event &&
      event.type === 'tool/call' &&
      event.data &&
      event.data.name === 'sessionInterruptControl'
    ));
    assert.ok(call && call.data && call.data.callId, 'tool call event with callId is required');

    const messageEvent = result.events.find((event) => (
      event &&
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call.data.callId
    ));
    const message = messageEvent && messageEvent.data ? messageEvent.data.message : null;
    assert.ok(message, 'matching tool result event is required');
    assert.notEqual(message.isError, true, message.error?.message);

    const payload = unwarp(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool result payload must be an object');
    assert.equal(payload.ok, true, 'setEnabled tool must report success');
    assert.equal(payload.enabled, true, 'control must be enabled after the tool call');
  } finally {
    try {
      const callId = `reset-${globalThis.crypto.randomUUID()}`;
      await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: 'sessionInterruptControl',
          arguments: JSON.stringify({ action: 'setEnabled', enabled: false })
        }],
        signal: new AbortController().signal
      });
    } catch {}
  }
}
