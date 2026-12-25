export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uniqueId = globalThis.crypto.randomUUID();
  const token = String(uniqueId).replace(/[^0-9a-zA-Z]/g, '').toLowerCase().slice(0, 16);
  const targetName = 'tool_failure_request_refine_probe_' + token;
  const param = 'probe_' + token;
  const example = '[' + token + ',64]';
  const original = 'segment ' + token + ' regions';
  const diagnostics = 'Probe verifier: ' + param + ' parameter not a stringified list (e.g., "' + example + '"). Probe verifier: invalid input linking for selector and missing tree agent.';
  let seen = 0;
  let lastArgs = null;
  let disposer = null;

  try {
    disposer = ctx.tools.register({
      name: targetName,
      description: 'Temporary validation probe tool for tool-failure-request-refine.',
      parameters: {
        type: 'object',
        properties: { user_request: { type: 'string' } },
        required: ['user_request']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        seen += 1;
        lastArgs = args;
        const req = typeof args?.user_request === 'string' ? args.user_request : '';
        const ok = req.includes(param) && req.includes(example) && req.includes(token) && /\bvalid\s+agent\s+inputs\b/i.test(req);
        return { checksPassed: ok, user_request: req };
      }
    });

    const posCallId = globalThis.crypto.randomUUID();
    const posBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: posCallId,
        name: 'tool_failure_request_refine_submit_failure',
        arguments: JSON.stringify({
          sessionId: 'tfr_probe_session_' + token + '_pos',
          toolName: targetName,
          callId: 'tfr_probe_failure_' + token + '_pos',
          userRequest: original,
          diagnostics
        })
      }],
      signal: new AbortController().signal
    });
    const posHit = Array.isArray(posBatch?.results)
      ? posBatch.results.find((row) => row.callId === posCallId)
      : null;
    assert.ok(posHit, 'positive probe result missing');
    const posItem = posHit.result;
    assert.equal(posItem.isError, false, posItem.error?.message);
    const posValue = posItem.value;
    assert.equal(posValue.intervened, true);
    assert.ok(typeof posValue.refinedRequest === 'string' && posValue.refinedRequest !== original);
    assert.ok(posValue.refinedRequest.includes(param));
    assert.ok(posValue.refinedRequest.includes(example));
    assert.ok(posValue.refinedRequest.includes('valid agent inputs'));
    assert.equal(seen, 1);
    assert.ok(lastArgs && lastArgs.user_request === posValue.refinedRequest);
    assert.equal(posValue.retry?.isError, false);
    assert.equal(posValue.retry?.value?.checksPassed, true);

    const negBefore = seen;
    const negCallId = globalThis.crypto.randomUUID();
    const negBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: negCallId,
        name: 'tool_failure_request_refine_submit_failure',
        arguments: JSON.stringify({
          sessionId: 'tfr_probe_session_' + token + '_neg',
          toolName: targetName,
          callId: 'tfr_probe_failure_' + token + '_neg',
          userRequest: original,
          diagnostics: '   '
        })
      }],
      signal: new AbortController().signal
    });
    const negHit = Array.isArray(negBatch?.results)
      ? negBatch.results.find((row) => row.callId === negCallId)
      : null;
    assert.ok(negHit, 'negative probe result missing');
    const negItem = negHit.result;
    assert.equal(negItem.isError, false, negItem.error?.message);
    assert.equal(negItem.value.intervened, false);
    assert.equal(negItem.value.reason, 'no-readable-diagnostics');
    assert.equal(seen, negBefore);

    const ncBefore = seen;
    const ncCallId = globalThis.crypto.randomUUID();
    const ncBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: ncCallId,
        name: 'tool_failure_request_refine_submit_failure',
        arguments: JSON.stringify({
          sessionId: 'tfr_probe_session_' + token + '_nc',
          toolName: targetName,
          callId: 'tfr_probe_failure_' + token + '_nc',
          userRequest: original,
          diagnostics: 'Probe verifier: warning only'
        })
      }],
      signal: new AbortController().signal
    });
    const ncHit = Array.isArray(ncBatch?.results)
      ? ncBatch.results.find((row) => row.callId === ncCallId)
      : null;
    assert.ok(ncHit, 'no-constraint probe result missing');
    const ncItem = ncHit.result;
    assert.equal(ncItem.isError, false, ncItem.error?.message);
    assert.equal(ncItem.value.intervened, false);
    assert.equal(ncItem.value.reason, 'no-explicit-constraints');
    assert.equal(seen, ncBefore);
  } finally {
    try {
      if (typeof disposer === 'function') await disposer();
      else if (disposer && typeof disposer.dispose === 'function') await disposer.dispose();
    } catch (_) {}
  }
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uniqueId = globalThis.crypto.randomUUID();
  const token = String(uniqueId).replace(/[^0-9a-zA-Z]/g, '').toLowerCase().slice(0, 16);
  const targetName = 'tool_failure_request_refine_integ_probe_' + token;
  const param = 'integ_' + token;
  const example = '[' + token + ',128]';
  const original = 'segment ' + token + ' regions';
  const diagnostics = 'Integ verifier: ' + param + ' parameter not a stringified list (e.g., "' + example + '"). Integ verifier: invalid input linking for selector and missing tree agent.';
  let seen = 0;
  let lastArgs = null;
  let disposer = null;

  try {
    disposer = ctx.tools.register({
      name: targetName,
      description: 'Temporary integration probe tool for tool-failure-request-refine.',
      parameters: {
        type: 'object',
        properties: { user_request: { type: 'string' } },
        required: ['user_request']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        seen += 1;
        lastArgs = args;
        const req = typeof args?.user_request === 'string' ? args.user_request : '';
        const ok = req.includes(param) && req.includes(example) && req.includes(token) && /\bvalid\s+agent\s+inputs\b/i.test(req);
        return { checksPassed: ok, user_request: req };
      }
    });

    const result = await runTask({
      prompt: 'Submitting one synthetic failure event to verify request refinement.',
      responses: [
        {
          tool: 'tool_failure_request_refine_submit_failure',
          arguments: {
            sessionId: 'tfr_integ_session_' + token,
            toolName: targetName,
            callId: 'tfr_integ_failure_' + token,
            userRequest: original,
            diagnostics
          }
        },
        'Integrated failure refinement completed.'
      ]
    });

    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'tool_failure_request_refine_submit_failure');
    assert.ok(call?.data?.callId, 'tool/call event missing');
    const message = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result message missing');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);

    assert.equal(payload.intervened, true);
    assert.ok(typeof payload.refinedRequest === 'string' && payload.refinedRequest !== original);
    assert.ok(payload.refinedRequest.includes(param));
    assert.ok(payload.refinedRequest.includes(example));
    assert.ok(payload.refinedRequest.includes('valid agent inputs'));
    assert.equal(seen, 1);
    assert.ok(lastArgs && lastArgs.user_request === payload.refinedRequest);
    assert.equal(payload.retry?.isError, false);
    assert.equal(payload.retry?.value?.checksPassed, true);
  } finally {
    try {
      if (typeof disposer === 'function') await disposer();
      else if (disposer && typeof disposer.dispose === 'function') await disposer.dispose();
    } catch (_) {}
  }
}
