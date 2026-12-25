// Independent ESM acceptance checks for contain-failure-and-fallback (role: orchestration)
// Deterministic, no imports, no external dependencies.

function pickToolCallId(events, toolName) {
  const calls = (events || []).filter(
    (e) => e && e.type === 'tool/call' && e.data && e.data.name === toolName,
  );
  return calls.length ? calls[calls.length - 1] : null;
}

function findResultByCallId(events, callId) {
  return (events || []).find(
    (e) =>
      e &&
      e.type === 'tool/result' &&
      e.data &&
      e.data.message &&
      e.data.message.toolCallId === callId,
  );
}

function unwrap(raw) {
  if (raw && typeof raw === 'object' && raw.content !== undefined) return unwrap(raw.content);
  if (Array.isArray(raw)) {
    // unwrap [[[{type:'text', text:'...'}]]]
    if (typeof raw[0] === 'string') return unwrap(raw[0]);
    if (raw[0] && typeof raw[0].text === 'string') return unwrap(raw[0].text);
    if (raw[0] && typeof raw[0].content === 'string') return unwrap(raw[0].content);
    if (raw[0] && Array.isArray(raw[0].content)) {
      // nested content arrays
      const first = raw[0].content;
      if (Array.isArray(first)) {
        const v = first
          .filter(Boolean)
          .map((m) => (typeof m === 'string' ? m : m && typeof m.text === 'string' ? m.text : ''))
          .join('');
        return unwrap(v);
      }
    }
  }
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        return JSON.parse(t);
      } catch {
        // prose text
      }
    }
    return t;
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // Create an isolated session/agent for this check run.
  const created = await ctx.agents.create({ sessionId: 'cf-check-' + Date.now() + '-' + Math.random() });
  const agent = created && created.agent;
  const sessionId = (created && created.sessionId) || (agent && agent.sessionId);

  try {
    // ---- 1. Registered tool list must contain the containment tools ----
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must be an array');
    const names = defs.map((d) => d && d.name).filter(Boolean);
    assert.ok(names.includes('medContain.obligations'), 'medContain.obligations registered');
    assert.ok(names.includes('medContain.captureFail'), 'medContain.captureFail registered');
    assert.ok(names.includes('medContain.resolveObligation'), 'medContain.resolveObligation registered');

    // ---- 2. Normal path: capture a transient failure -> retry within budget ----
    const failCallId = 'cf-fail-1-' + Date.now();
    const b1 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: failCallId,
          name: 'medContain.captureFail',
          arguments: JSON.stringify({ toolName: 'callFamily', error: 'timeout unavailable', sessionId }),
        },
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const h1 = b1 && b1.results ? b1.results.find((r) => r.callId === failCallId) : null;
    assert.ok(h1, 'captureFail call should produce a result');
    assert.equal(h1.result.isError, false, h1.result.error && h1.result.error.messaje);
    // First transient failure within default budgetBase=3 -> must retry, never mark success/closed.
    assert.equal(h1.result.value.action, 'retry');
    assert.equal(h1.result.value.obligation.state, 'open');

    // ---- 3. Obligation stays visible and not closed (failure is not success) ----
    const lookId = 'cf-look-1-' + Date.now();
    const b2 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: lookId,
          name: 'medContain.obligations',
          arguments: JSON.stringify({ sessionId }),
        },
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const h2 = b2 && b2.results ? b2.results.find((r) => r.callId === lookId) : null;
    assert.ok(h2, 'obligations call should produce a result');
    assert.equal(h2.result.isError, false, h2.result.error && h2.result.error.messaje);
    assert.ok(Array.isArray(h2.result.value.obligations), 'obligations is an array');
    assert.ok(h2.result.value.obligations.length >= 1, 'at least one obligation retained');
    const ob = h2.result.value.obligations[0];
    assert.notEqual(ob.state, 'closed');
    assert.notEqual(ob.state, 'resolved');

    // ---- 4. Edge / rejection path: resolve without signed approval must be rejected ----
    const resolveBadId = 'cf-resolve-bad-' + Date.now();
    const b3 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: resolveBadId,
          name: 'medContain.resolveObligation',
          arguments: JSON.stringify({ obligationId: ob.id, sessionId }),
        },
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const h3 = b3 && b3.results ? b3.results.find((r) => r.callId === resolveBadId) : null;
    assert.ok(h3, 'resolveObligation call should produce a result');
    assert.equal(h3.result.isError, false, h3.result.error && h3.result.error.messaje);
    assert.equal(h3.result.value.ok, false);
    assert.equal(h3.result.value.reason, 'approval_required');

    // ---- 5. Edge / rejection path: unknown obligation cannot be closed ----
    const resolveMissingId = 'cf-resolve-miss-' + Date.now();
    const b4 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: resolveMissingId,
          name: 'medContain.resolveObligation',
          arguments: JSON.stringify({ obligationId: 'no-such-obligation', sessionId }),
        },
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const h4 = b4 && b4.results ? b4.results.find((r) => r.callId === resolveMissingId) : null;
    assert.ok(h4, 'resolveObligation call should produce a result');
    assert.equal(h4.result.isError, false, h4.result.error && h4.result.error.messaje);
    assert.equal(h4.result.value.ok, false);

    // ---- 6. Explicit signed approval path closes the obligation ----
    const resolveOkId = 'cf-resolve-ok-' + Date.now();
    const b5 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: resolveOkId,
          name: 'medContain.resolveObligation',
          arguments: JSON.stringify({
            obligationId: ob.id,
            approval: { approver: 'nurse-1', role: 'clinician', scope: 'follow-up' },
            sessionId,
          }),
        },
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const h5 = b5 && b5.results ? b5.results.find((r) => r.callId === resolveOkId) : null;
    assert.ok(h5, 'resolveObligation call should produce a result');
    assert.equal(h5.result.isError, false, h5.result.error && h5.result.error.messaje);
    assert.equal(h5.result.value.ok, true);
    assert.equal(h5.result.value.close.state, 'closed');

    // ---- 7. Negative control: no failure event -> no new obligation created ----
    const freshSession = 'cf-neg-' + Date.now() + '-' + Math.random();
    const negLookId = 'cf-neg-look-' + Date.now();
    const b6 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: negLookId,
          name: 'medContain.obligations',
          arguments: JSON.stringify({ sessionId: freshSession }),
        },
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const h6 = b6 && b6.results ? b6.results.find((r) => r.callId === negLookId) : null;
    assert.ok(h6, 'obligations look up should produce a result');
    assert.equal(h6.result.isError, false, h6.result.error && h6.result.error.messaje);
    assert.equal(h6.result.value.obligations.length, 0);
    assert.equal(h6.result.value.records.length, 0);
  } finally {
    if (agent && typeof agent.dispose === 'function') {
      try {
        await agent.dispose();
      } catch {
        // best-effort cleanup only
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const result = await runTask({
    prompt: 'Capture a transient tool failure for callFamily and report the resulting fallback action.',
    responses: [
      {
        tool: 'medContain.captureFail',
        arguments: {
          toolName: 'callFamily',
          error: 'timeout unavailable',
          sessionId: 'cf-integ-1',
        },
      },
      'Capture complete.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'result.requests should be an array');
  assert.ok(result.requests.length >= 2, 'expected at least two requests (tool call + confirmation)');
  assert.ok(result.events.length > 0, 'expected events');

  const call = pickToolCallId(result.events, 'medContain.captureFail');
  assert.ok(call && call.data && call.data.callId, 'tool/call event for medContain.captureFail should exist');

  const message = findResultByCallId(result.events, call.data.callId);
  assert.ok(message, 'tool/result event matched by callId should exist');
  assert.notEqual(message.data.message.isError, true);

  const payload = unwrap(message.data.message.content);
  // Derived expectation for a transient first failure (budgetBase=3): explicit sequence entry point is retry;
  // the retained obligation is visible and not marked success/closed.
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload should be an object');
  assert.equal(payload.action, 'retry');
  assert.ok(payload.obligation, 'payload.obligation should exist');
  assert.notEqual(payload.obligation.state, 'closed');
  assert.notEqual(payload.obligation.state, 'resolved');
}
