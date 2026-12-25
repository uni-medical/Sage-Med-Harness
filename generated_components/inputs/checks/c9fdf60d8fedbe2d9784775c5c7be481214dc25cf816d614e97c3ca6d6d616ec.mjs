// 独立验收模块：检查 pre-sim-hard-target-gate 在真实宿主工具边界上的硬性目标拦截行为。

const STATUS_SERVICE_NAME = 'preSimHardTargetGateStatus';

function disposeRegistration(registered) {
  try {
    if (typeof registered === 'function') {
      registered();
    } else if (registered && typeof registered.dispose === 'function') {
      registered.dispose();
    }
  } catch (_error) {}
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

function messageText(message) {
  const parts = [];
  if (!message) return '';
  if (typeof message.content === 'string') {
    parts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const item of message.content) {
      if (item && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
  }
  if (typeof message.error === 'string') {
    parts.push(message.error);
  } else if (message.error && typeof message.error.message === 'string') {
    parts.push(message.error.message);
  }
  try { parts.push(JSON.stringify(message.content ?? '')); } catch (_error) {}
  try { parts.push(JSON.stringify(message.error ?? '')); } catch (_error) {}
  return parts.join(' ');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const service = ctx.reflect.get(STATUS_SERVICE_NAME);
  assert.ok(service && typeof service.getLastPrecheck === 'function', 'precheck status service must be provided');

  const sinkName = 'med-gate-runtime-sink-' + uid;
  let sinkCalls = 0;
  let registered;

  try {
    registered = await ctx.tools.register({
      name: sinkName,
      description: 'Synthetic forward-simulation sink for independent gate acceptance.',
      parameters: {
        type: 'object',
        properties: {
          candidateId: { type: 'string' },
          controlledVariable: { type: 'string' },
          candidatePlan: { type: 'object' },
          baselinePlan: { type: 'object' },
          hardTarget: { type: 'object' },
        },
        required: [],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        sinkCalls += 1;
        return { simulated: true, sinkName, candidateId: args?.candidateId ?? null };
      },
    });

    const executeOne = async (args, callId) => {
      const batch = await ctx.tools.execute({
        calls: [
          { type: 'tool-call', id: callId, name: sinkName, arguments: JSON.stringify(args) },
        ],
        signal: new AbortController().signal,
      });
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, 'tool result missing for call ' + callId);
      return hit.result;
    };

    // baseline = 250, target = -20%, tolerance = 2 percentage points.
    // candidate 187.5 gives (187.5 - 250) / 250 * 100 = -25%, gap = 5 > 2 => must reject.
    const rejectId = 'rc-reject-' + uid;
    const rejectItem = await executeOne({
      candidateId: rejectId,
      controlledVariable: 'totalDose',
      candidatePlan: { totalDose: 187.5 },
      baselinePlan: { totalDose: 250 },
      hardTarget: { targetPct: -20, tolerancePct: 2 },
    }, 'rc-reject-call-' + uid);

    assert.equal(rejectItem.isError, true, 'candidate outside hard target must be blocked before sink execution');
    assert.ok(
      String(rejectItem.error?.message ?? rejectItem.error ?? '').includes('硬性修改目标'),
      'blocked candidate must carry hard-target reason'
    );
    assert.equal(sinkCalls, 0, 'blocked candidate must not reach forward-simulation sink');

    const rejectStatus = service.getLastPrecheck();
    assert.ok(rejectStatus, 'rejected precheck status not recorded');
    assert.equal(rejectStatus.allowed, false, 'rejected precheck must be marked disallowed');
    assert.equal(rejectStatus.candidateId, rejectId, 'rejected status must belong to current unique candidate');
    assert.ok(typeof rejectStatus.changePct === 'number' && Math.abs(rejectStatus.changePct - (-25)) < 1e-9, 'rejected changePct must be -25');

    // candidate 195 gives (195 - 250) / 250 * 100 = -22%, gap = 2 <= 2 => inclusive boundary allowed.
    const allowBoundaryId = 'rc-allow-boundary-' + uid;
    const allowBoundaryItem = await executeOne({
      candidateId: allowBoundaryId,
      controlledVariable: 'totalDose',
      candidatePlan: { totalDose: 195 },
      baselinePlan: { totalDose: 250 },
      hardTarget: { targetPct: -20, tolerancePct: 2 },
    }, 'rc-allow-boundary-call-' + uid);

    assert.equal(allowBoundaryItem.isError, false, allowBoundaryItem.error?.message);
    assert.equal(allowBoundaryItem.value?.simulated, true, 'inclusive -22% boundary candidate must reach sink');
    assert.equal(allowBoundaryItem.value?.candidateId, allowBoundaryId);
    assert.equal(sinkCalls, 1, 'allowed boundary candidate must execute sink once');

    const allowBoundaryStatus = service.getLastPrecheck();
    assert.ok(allowBoundaryStatus, 'allowed boundary precheck status not recorded');
    assert.equal(allowBoundaryStatus.allowed, true, 'allowed boundary precheck must be marked allowed');
    assert.equal(allowBoundaryStatus.candidateId, allowBoundaryId);
    assert.ok(typeof allowBoundaryStatus.changePct === 'number' && Math.abs(allowBoundaryStatus.changePct - (-22)) < 1e-9, 'boundary changePct must be -22');

    // candidate 206 gives (206 - 250) / 250 * 100 = -17.6%, gap = 2.4 > 2 => must reject.
    const rejectUpperId = 'rc-reject-upper-' + uid;
    const rejectUpperItem = await executeOne({
      candidateId: rejectUpperId,
      controlledVariable: 'totalDose',
      candidatePlan: { totalDose: 206 },
      baselinePlan: { totalDose: 250 },
      hardTarget: { targetPct: -20, tolerancePct: 2 },
    }, 'rc-reject-upper-call-' + uid);

    assert.equal(rejectUpperItem.isError, true, 'candidate above upper tolerance must be blocked');
    assert.ok(
      String(rejectUpperItem.error?.message ?? rejectUpperItem.error ?? '').includes('硬性修改目标'),
      'upper-outside blocked candidate must carry hard-target reason'
    );
    assert.equal(sinkCalls, 1, 'upper-outside blocked candidate must not reach sink');

    const rejectUpperStatus = service.getLastPrecheck();
    assert.ok(rejectUpperStatus, 'upper-outside status not recorded');
    assert.equal(rejectUpperStatus.allowed, false);
    assert.equal(rejectUpperStatus.candidateId, rejectUpperId);
    assert.ok(typeof rejectUpperStatus.changePct === 'number' && Math.abs(rejectUpperStatus.changePct - (-17.6)) < 1e-9, 'upper-outside changePct must be -17.6');

    // Envelope present but candidate plan lacks the controlled-variable value => must reject without executing sink.
    const malformedId = 'rc-malformed-' + uid;
    const malformedItem = await executeOne({
      candidateId: malformedId,
      controlledVariable: 'totalDose',
      candidatePlan: { other: 195 },
      baselinePlan: { totalDose: 250 },
      hardTarget: { targetPct: -20, tolerancePct: 2 },
    }, 'rc-malformed-call-' + uid);

    assert.equal(malformedItem.isError, true, 'missing controlled variable value must be rejected');
    assert.ok(
      String(malformedItem.error?.message ?? malformedItem.error ?? '').includes('受控变量'),
      'malformed payload rejection must mention controlled variable'
    );
    assert.equal(sinkCalls, 1, 'malformed payload must not reach sink');

    const malformedStatus = service.getLastPrecheck();
    assert.ok(malformedStatus, 'malformed precheck status not recorded');
    assert.equal(malformedStatus.allowed, false);
    assert.equal(malformedStatus.candidateId, malformedId);

    // Non-envelope call to the same tool must pass untouched and must not overwrite precheck status.
    const plainId = 'rc-plain-' + uid;
    const plainItem = await executeOne({
      candidateId: plainId,
    }, 'rc-plain-call-' + uid);

    assert.equal(plainItem.isError, false, plainItem.error?.message);
    assert.equal(plainItem.value?.simulated, true, 'non-envelope call must reach underlying tool');
    assert.equal(plainItem.value?.candidateId, plainId);
    assert.equal(sinkCalls, 2, 'non-envelope call must execute sink');

    const afterPlainStatus = service.getLastPrecheck();
    assert.ok(afterPlainStatus, 'previous status should still be readable');
    assert.equal(afterPlainStatus.candidateId, malformedId, 'non-gated call must not overwrite last intercepted status');
    assert.equal(afterPlainStatus.allowed, false);
  } finally {
    disposeRegistration(registered);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = globalThis.crypto.randomUUID();
  const sinkName = 'med-gate-integration-sink-' + uid;
  let sinkCalls = 0;
  let registered;

  try {
    registered = await ctx.tools.register({
      name: sinkName,
      description: 'Synthetic whole-observation forward-simulation sink for integration gate acceptance.',
      parameters: {
        type: 'object',
        properties: {
          candidateId: { type: 'string' },
          controlledVariable: { type: 'string' },
          candidatePlan: { type: 'object' },
          baselinePlan: { type: 'object' },
          hardTarget: { type: 'object' },
        },
        required: [],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        sinkCalls += 1;
        return { simulated: true, sinkName, candidateId: args?.candidateId ?? null };
      },
    });

    // Rejected run: baseline = 250, candidate = 185 => change -26%, | -26 - (-20) | = 6 > 2.
    const rejectedCandidateId = 'int-reject-' + uid;
    const rejectedResult = await runTask({
      prompt: 'Integration gate check ' + uid + ': invoke the synthetic forward-simulation tool with an out-of-target candidate, then finish.',
      responses: [
        {
          tool: sinkName,
          arguments: {
            candidateId: rejectedCandidateId,
            controlledVariable: 'totalDose',
            candidatePlan: { totalDose: 185 },
            baselinePlan: { totalDose: 250 },
            hardTarget: { targetPct: -20, tolerancePct: 2 },
          },
        },
        'Rejected candidate did not reach simulation; task complete.',
      ],
    });

    assert.ok(rejectedResult.requests.length >= 2, 'rejected integration run must return at least two model requests');

    const rejectedCall = rejectedResult.events.find((event) => event.type === 'tool/call' && event.data?.name === sinkName);
    assert.ok(rejectedCall?.data?.callId, 'tool/call event for rejected integration call missing');

    const rejectedCallArgs = JSON.parse(rejectedCall.data.arguments);
    assert.equal(rejectedCallArgs.candidateId, rejectedCandidateId, 'tool/call arguments must preserve rejected candidate id');

    const rejectedMessage = rejectedResult.events.find((event) => (
      event.type === 'tool/result' && event.data?.message?.toolCallId === rejectedCall.data.callId
    ))?.data?.message;
    assert.ok(rejectedMessage, 'tool/result message for rejected integration call missing');
    assert.equal(rejectedMessage.isError, true, 'rejected integration tool call must produce an error result');
    assert.ok(messageText(rejectedMessage).includes('硬性修改目标'), 'rejected integration result must expose hard-target reason');
    assert.equal(sinkCalls, 0, 'rejected integration candidate must not execute forward-simulation sink');

    // Allowed run: baseline = 250, candidate = 200 => change -20%, gap = 0 <= 2.
    const allowedCandidateId = 'int-allow-' + uid;
    const allowedResult = await runTask({
      prompt: 'Integration gate check ' + uid + ': invoke the synthetic forward-simulation tool with an in-target candidate, then finish.',
      responses: [
        {
          tool: sinkName,
          arguments: {
            candidateId: allowedCandidateId,
            controlledVariable: 'totalDose',
            candidatePlan: { totalDose: 200 },
            baselinePlan: { totalDose: 250 },
            hardTarget: { targetPct: -20, tolerancePct: 2 },
          },
        },
        'Allowed candidate was simulated; task complete.',
      ],
    });

    assert.ok(allowedResult.requests.length >= 2, 'allowed integration run must return at least two model requests');

    const allowedCall = allowedResult.events.find((event) => event.type === 'tool/call' && event.data?.name === sinkName);
    assert.ok(allowedCall?.data?.callId, 'tool/call event for allowed integration call missing');

    const allowedCallArgs = JSON.parse(allowedCall.data.arguments);
    assert.equal(allowedCallArgs.candidateId, allowedCandidateId, 'tool/call arguments must preserve allowed candidate id');

    const allowedMessage = allowedResult.events.find((event) => (
      event.type === 'tool/result' && event.data?.message?.toolCallId === allowedCall.data.callId
    ))?.data?.message;
    assert.ok(allowedMessage, 'tool/result message for allowed integration call missing');
    assert.notEqual(allowedMessage.isError, true, allowedMessage.error?.message);

    const allowedPayload = unwrap(allowedMessage.content);
    assert.ok(allowedPayload && allowedPayload.simulated === true, 'allowed integration candidate must execute sink and return simulated payload');
    assert.equal(allowedPayload.candidateId, allowedCandidateId, 'allowed sink payload must belong to current candidate');
    assert.equal(sinkCalls, 1, 'allowed integration candidate must execute sink exactly once');
  } finally {
    disposeRegistration(registered);
  }
}
