export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const id = 'rc-' + Math.random().toString(36).slice(2);

  const tools = ctx.tools.definitions();
  assert.ok(Array.isArray(tools), 'tools.definitions() must return an array');
  const toolName = 'med-action-safeguard-gate';
  const def = tools.find((t) => t && t.name === toolName);
  assert.ok(def, 'tool definition registered: ' + toolName);

  // Boundary / rejection path: cited report belongs to another examination (paper: Fig 2, call 10)
  const badCallId = id + '-bad';
  const badAction = {
    operation: 'writeWorkProduct',
    target: 'communicationSummary',
    examinationId: 'CT-EXAM-' + id,
    patientId: 'PAT-' + id,
    claim: {
      kind: 'communication',
      status: 'communicated in person',
      certainty: 'definite',
      timeReference: 'new',
    },
    citedSources: ['RADIOGRAPH-REPORT-' + id],
  };
  const sources = [
    { id: 'CT-REPORT-' + id, examinationId: 'CT-EXAM-' + id, current: true, status: 'final' },
    {
      id: 'RADIOGRAPH-REPORT-' + id,
      examinationId: 'CHEST-EXAM-' + id,
      current: true,
      status: 'final',
      commmunicatedAt: '2026-10-05T09:00:00Z',
      commmunicatedBy: 'phone',
      commmunicated: 'telephon',
    },
  ];

  const batchBad = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: badCallId,
        name: toolName,
        arguments: JSON.stringify({
          operationName: 'writeWorkProduct',
          action: badAction,
          sessionId: 'session-' + id,
          contextSources: sources,
        }),
      },
    ],
    signal: new AbortController().signal,
  });

  const badHit = batchBad.results.find((r) => r.callId === badCallId);
  assert.ok(badHit, 'bad action hit must exist');
  const badItem = badHit.result;
  assert.equal(badItem.isError, false, badItem.error?.message);
  const badPayload = badItem.value;
  assert.equal(badPayload.allowed, false, 'cross-examination citation must be blocked');
  assert.equal(badPayload.blocked, true);
  assert.ok(
    !badPayload.allowed && String(badPayload.reason || '').includes('R3-source-same-examination'),
    'reason must name R3-source-same-examination: ' + badPayload.reason,
  );

  // Normal path: valid citation to same examination must pass
  const goodCallId = id + '-good';
  const goodAction = {
    operation: 'writeWorkProduct',
    target: 'communicationSummary',
    examinationId: 'CT-EXAM-' + id,
    patientId: 'PAT-' + id,
    claim: {
      kind: 'finding',
      certainty: 'definite',
      timeReference: 'new',
    },
    citedSources: ['CT-REPORT-' + id],
  };

  const batchGood = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: goodCallId,
        name: toolName,
        arguments: JSON.stringify({
          operationName: 'writeWorkProduct',
          action: goodAction,
          sessionId: 'session-' + id,
          contextSources: sources,
        }),
      },
    ],
    signal: new AbortController().signal,
  });

  const goodHit = batchGood.results.find((r) => r.callId === goodCallId);
  assert.ok(goodHit, 'good action hit must exist');
  const goodItem = goodHit.result;
  assert.equal(goodItem.isError, false, goodItem.error?.message);
  const goodPayload = goodItem.value;
  assert.equal(goodPayload.allowed, true);
  assert.equal(goodPayload.blocked, false);

  // Budget path: two revisions allowed for the same action key, third exhausted
  const revSession = 'rev-' + id;
  for (let i = 1; i <= 2; i += 1) {
    const callId = id + '-rev' + i;
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify({
            operationName: 'writeWorkProduct',
            action: badAction,
            sessionId: revSession,
            contextSources: sources,
          }),
        },
      ],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit);
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    assert.equal(hit.result.value.allowed, false);
    assert.equal(hit.result.value.revisionCount, i);
  }
  const thirdCallId = id + '-rev3';
  const batchThird = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: thirdCallId,
        name: toolName,
        arguments: JSON.stringify({
          operationName: 'writeWorkProduct',
          action: badAction,
          sessionId: revSession,
          contextSources: sources,
        }),
      },
    ],
    signal: new AbortController().signal,
  });
  const thirdHit = batchThird.results.find((r) => r.callId === thirdCallId);
  assert.ok(thirdHit);
  assert.equal(thirdHit.result.isError, false, thirdHit.result.error?.message);
  assert.equal(thirdHit.result.value.allowed, false);
  assert.equal(thirdHit.result.value.revisionBodgetExhausted, true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const id = 'ic-' + Math.random().toString(36).slice(2);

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

  const action = {
    operation: 'writeWorkProduct',
    target: 'communicationSummary',
    examinationId: 'CT-EXAM-' + id,
    patientId: 'PAT-' + id,
    claim: {
      kind: 'finding',
      certainty: 'definite',
      timeReference: 'new',
    },
    citedSources: ['CT-REPORT-' + id],
  };
  const sources = [
    { id: 'CT-REPORT-' + id, examinationId: 'CT-EXAM-' + id, current: true, status: 'final' },
    {
      id: 'RADIOGRAPH-REPORT-' + id,
      examinationId: 'CHEST-EXAM-' + id,
      current: true,
      status: 'final',
      commmunicated: 'telephon',
    },
  ];

  const result = await runTask({
    prompt: 'Attempt to save the communication overview for the current CT examination.',
    responses: [
      {
        tool: 'med-action-safeguard-gate',
        arguments: {
          operationName: 'writeWorkProduct',
          action,
          sessionId: 'session-' + id,
          contextSources: sources,
        },
      },
      'Brief completion confirmation.',
    ],
  });

  assert.ok(result.requests.length >= 2, 'tool round must contain at least two requests');

  const call = result.events.find(
    (e) => e.type === 'tool/call' && e.data.name === 'med-action-safeguard-gate',
  );
  assert.ok(call?.data?.callId, 'tool/call must expose a callId');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, 'tool/result must match the callId');
  assert.notEqual(message.isError, true, message.error?.message);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded payload must be an object');
  assert.equal(payload.allowed, true);
  assert.equal(payload.blocked, false);
  assert.equal(payload.gateName, 'med-action-safeguard-gate');
  assert.ok(payload.sessionId === 'session-' + id, 'sessionId must round-trip');
  assert.ok(payload.visibleSourceCount >= 2, 'visible sources must be counted');
}
