function reasonOfToolResult(item) {
  const error = item?.error;
  const errorText = typeof error === 'string'
    ? error
    : typeof error?.message === 'string'
      ? error.message
      : '';
  const valueText = typeof item?.value?.reason === 'string' ? item.value.reason : '';
  return `${errorText} ${valueText}`;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

function reasonFromMessage(message) {
  if (!message) return '';
  const error = message.error;
  if (typeof error === 'string') return error;
  if (typeof error?.message === 'string') return error.message;
  const payload = unwrap(message.content);
  if (typeof payload === 'string') return payload;
  if (typeof payload?.reason === 'string') return payload.reason;
  if (typeof payload?.error === 'string') return payload.error;
  if (typeof payload?.error?.message === 'string') return payload.error.message;
  try {
    return JSON.stringify(payload ?? message);
  } catch {
    return '';
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(ctx && ctx.tools, 'ctx.tools is required');

  const uid = globalThis.crypto.randomUUID();
  const probeName = `med-info-request-probe-${uid}`;
  const sessionA = `session-a-${uid}`;
  const sessionB = `session-b-${uid}`;
  const turnOne = `turn-one-${uid}`;
  const turnTwo = `turn-two-${uid}`;
  let runs = 0;
  let disposeProbe = null;

  const registration = await ctx.tools.register({
    name: probeName,
    description: 'single-request-per-turn runtimeCheck probe',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        requestTurnId: { type: 'string' },
        itemId: { type: 'string' },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      runs += 1;
      return {
        ran: runs,
        sessionId: args.sessionId,
        requestTurnId: args.requestTurnId ?? null,
        itemId: args.itemId ?? null,
      };
    },
  });
  if (typeof registration === 'function') disposeProbe = registration;

  const executeProbe = async (args, label) => {
    const callId = `call-${uid}-${label}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: probeName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute must return results');
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, `missing ${label} result`);
    return hit.result;
  };

  const blocked = (item) => item?.isError === true || item?.value?.allowed === false;

  try {
    const first = await executeProbe(
      { sessionId: sessionA, requestTurnId: turnOne, itemId: 'item-a' },
      'first',
    );
    assert.equal(first.isError, false, first.error?.message);
    assert.equal(first.value?.ran, 1);
    assert.equal(first.value?.itemId, 'item-a');
    assert.equal(runs, 1);

    const second = await executeProbe(
      { sessionId: sessionA, requestTurnId: turnOne, itemId: 'item-b' },
      'second',
    );
    assert.equal(blocked(second), true, 'second same-turn request must be blocked');
    assert.ok(reasonOfToolResult(second).includes('single-request-per-turn'), `guard reason missing: ${reasonOfToolResult(second)}`);
    assert.equal(runs, 1, 'blocked request must not execute the tool');

    const third = await executeProbe(
      { sessionId: sessionA, requestTurnId: turnTwo, itemId: 'item-c' },
      'third',
    );
    assert.equal(third.isError, false, third.error?.message);
    assert.equal(third.value?.ran, 2);
    assert.equal(third.value?.itemId, 'item-c');
    assert.equal(runs, 2);

    const fourth = await executeProbe(
      { sessionId: sessionB, requestTurnId: turnOne, itemId: 'item-d' },
      'fourth',
    );
    assert.equal(fourth.isError, false, fourth.error?.message);
    assert.equal(fourth.value?.ran, 3);
    assert.equal(fourth.value?.itemId, 'item-d');
    assert.equal(runs, 3);

    const fifth = await executeProbe(
      { sessionId: sessionA, requestTurnId: turnTwo, itemId: 'item-e' },
      'fifth',
    );
    assert.equal(blocked(fifth), true, 'second request in the new turn must be blocked');
    assert.equal(runs, 3);

    const sixth = await executeProbe(
      { sessionId: sessionA, itemId: 'item-f' },
      'sixth',
    );
    assert.equal(blocked(sixth), true, 'request without turn must be blocked');
    assert.ok(reasonOfToolResult(sixth).includes('missing-request-turn'), `missing-turn reason: ${reasonOfToolResult(sixth)}`);
    assert.equal(runs, 3);
  } finally {
    if (typeof disposeProbe === 'function') {
      try {
        disposeProbe();
      } catch {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.ok(ctx && ctx.tools, 'ctx.tools is required');
  assert.equal(typeof runTask, 'function', 'runTask is required');

  const uid = globalThis.crypto.randomUUID();
  const probeName = `med-info-request-probe-${uid}`;
  const sessionLabel = `session-int-${uid}`;
  const turnOne = `turn-int-one-${uid}`;
  const turnTwo = `turn-int-two-${uid}`;
  let runs = 0;
  let disposeProbe = null;

  const registration = await ctx.tools.register({
    name: probeName,
    description: 'single-request-per-turn integrationCheck probe',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        requestTurnId: { type: 'string' },
        itemId: { type: 'string' },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      runs += 1;
      return {
        ran: runs,
        sessionId: args.sessionId,
        requestTurnId: args.requestTurnId ?? null,
        itemId: args.itemId ?? null,
      };
    },
  });
  if (typeof registration === 'function') disposeProbe = registration;

  try {
    const result = await runTask({
      prompt: 'Request the synthetic clinical information items one at a time using the provided tool, then finish.',
      responses: [
        {
          tool: probeName,
          arguments: {
            sessionId: sessionLabel,
            requestTurnId: turnOne,
            itemId: 'item-int-1',
          },
        },
        {
          tool: probeName,
          arguments: {
            sessionId: sessionLabel,
            requestTurnId: turnOne,
            itemId: 'item-int-2',
          },
        },
        {
          tool: probeName,
          arguments: {
            sessionId: sessionLabel,
            requestTurnId: turnTwo,
            itemId: 'item-int-3',
          },
        },
        'Completed the synthetic case information request check.',
      ],
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');

    const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === probeName);
    assert.ok(calls.length >= 3, `expected at least three probe tool calls, got ${calls.length}`);

    const messageFor = (call) => result.events.find(
      (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId,
    )?.data?.message;

    const firstMessage = messageFor(calls[0]);
    assert.ok(firstMessage, 'missing first tool result');
    assert.notEqual(firstMessage.isError, true);
    const firstPayload = unwrap(firstMessage.content);
    assert.equal(firstPayload?.ran, 1);
    assert.equal(firstPayload?.itemId, 'item-int-1');
    assert.equal(runs, 2);

    const secondMessage = messageFor(calls[1]);
    assert.ok(secondMessage, 'missing second tool result');
    const secondReason = reasonFromMessage(secondMessage);
    const secondBlocked = secondMessage.isError === true
      || unwrap(secondMessage.content)?.allowed === false
      || secondReason.includes('single-request-per-turn');
    assert.equal(secondBlocked, true, 'second same-turn request in an agent turn must be blocked');
    assert.ok(secondReason.includes('single-request-per-turn'), `guard reason missing: ${secondReason}`);
    assert.equal(runs, 2, 'blocked second request must not execute the probe tool');

    const thirdMessage = messageFor(calls[2]);
    assert.ok(thirdMessage, 'missing third tool result');
    assert.notEqual(thirdMessage.isError, true);
    const thirdPayload = unwrap(thirdMessage.content);
    assert.equal(thirdPayload?.ran, 2);
    assert.equal(thirdPayload?.itemId, 'item-int-3');
    assert.equal(runs, 2);

    assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask is required');
    const baseItems = ['item-int-1', 'item-int-2', 'item-int-3'];
    const base = await runBaselineTask({
      prompt: 'Request the synthetic clinical information items one at a time using the provided tool, then finish.',
      responses: [...baseItems.map((value) => ({ tool: '__med_probe__', arguments: { value } })), 'Completed the synthetic case information request check.'],
    });
    assert.ok(Array.isArray(base?.requests) && Array.isArray(base.events) && base.requests.length >= 2, 'runBaselineTask must return requests');
    assert.equal(typeof base.probeTool, 'string', 'baseline probeTool missing');
    const baseCalls = base.events.filter((e) => e.type === 'tool/call' && e.data?.name === base.probeTool);
    assert.equal(baseCalls.length, 3, 'disabled baseline must dispatch three calls');
    for (const [i, value] of baseItems.entries()) {
      const baseMessage = base.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === baseCalls[i].data.callId)?.data?.message;
      assert.ok(baseMessage, 'missing baseline tool result');
      assert.notEqual(baseMessage.isError, true);
      assert.equal(unwrap(baseMessage.content)?.observation, value, 'disabled baseline must release every item');
    }
  } finally {
    if (typeof disposeProbe === 'function') {
      try {
        disposeProbe();
      } catch {
      }
    }
  }
}
