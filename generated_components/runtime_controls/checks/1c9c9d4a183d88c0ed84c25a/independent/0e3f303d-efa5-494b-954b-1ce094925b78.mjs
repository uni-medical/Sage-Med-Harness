function collectText(raw, depth = 0) {
  if (raw === null || raw === undefined) return '';
  if (depth > 6) return '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts = [];
    for (const item of raw) parts.push(collectText(item, depth + 1));
    return parts.join(' ');
  }
  if (typeof raw === 'object') {
    const parts = [];
    if (typeof raw.message === 'string') parts.push(raw.message);
    if (typeof raw.text === 'string') parts.push(raw.text);
    if (typeof raw.reason === 'string') parts.push(raw.reason);
    if (typeof raw.content === 'string') parts.push(raw.content);
    if (raw.content !== undefined && typeof raw.content !== 'string') parts.push(collectText(raw.content, depth + 1));
    if (raw.error !== undefined) parts.push(collectText(raw.error, depth + 1));
    if (raw.value !== undefined) parts.push(collectText(raw.value, depth + 1));
    if (parts.length > 0) return parts.join(' ');
    try { return JSON.stringify(raw); } catch { return ''; }
  }
  return String(raw);
}

function hasDenialText(raw) {
  return collectText(raw).includes('medGatePermissions');
}

function unwrop(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw === 'object') {
    if (typeof raw.text === 'string') {
      try { return JSON.parse(raw.text); } catch { return raw; }
    }
    if (typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
  }
  return raw;
}

function registerProbe(ctx, toolName) {
  return ctx.tools.register({
    name: toolName,
    description: 'Temporary probe tool for med-gate-permissions acceptance',
    parameters: {
      type: 'object',
      properties: {
        token: { type: 'string' },
        note: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async args => ({
      probed: true,
      tool: toolName,
      token: typeof args?.token === 'string' ? args.token : null,
      note: typeof args?.note === 'string' ? args.note : null
    })
  });
}

async function executeProbe(ctx, assert, toolName, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }
    ],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return a results array');
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit, 'tool result for callId must exist');
  return hit.result;
}

function findToolCall(runResult, toolName) {
  return runResult.events.find(event => event.type === 'tool/call' && event.data && event.data.name === toolName);
}

function findToolResultMessage(runResult, callId) {
  const event = runResult.events.find(item => item.type === 'tool/result' && item.data && item.data.message && item.data.message.toolCallId === callId);
  return event?.data?.message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  const permissions = (ctx.reflect && typeof ctx.reflect.get === 'function')
    ? ctx.reflect.get('medGatePermissions')
    : undefined;
  assert.ok(permissions && typeof permissions.openCandidate === 'function', 'medGatePermissions service must be mounted');
  assert.ok(typeof permissions.recordFunctionalCheck === 'function', 'recordFunctionalCheck must be available');
  assert.ok(typeof permissions.recordDiscovery === 'function', 'recordDiscovery must be available');
  assert.ok(typeof permissions.recordTrial === 'function', 'recordTrial must be available');
  assert.ok(typeof permissions.beginReevaluation === 'function', 'beginReevaluation must be available');
  assert.ok(typeof permissions.markEvaluatorAgent === 'function', 'markEvaluatorAgent must be available');
  assert.ok(typeof permissions.isEvaluatorAgent === 'function', 'isEvaluatorAgent must be available');
  assert.ok(typeof permissions.decide === 'function', 'decide must be available');
  assert.ok(typeof permissions.filterDefinitions === 'function', 'filterDefinitions must be available');
  assert.ok(typeof permissions.snapshot === 'function', 'snapshot must be available');
  assert.ok(typeof ctx.tools.register === 'function', 'tools.register must be available');

  const uid = String(globalThis.crypto.randomUUID()).replace(/-/g, '_');
  const probeName = `med_gate_probe_${uid}`;
  const disposeProbe = registerProbe(ctx, probeName);
  try {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
    assert.ok(defs.some(def => def && def.name === probeName), 'registered probe must appear in tool definitions');

    const opened = permissions.openCandidate({ name: probeName, version: '1.0.0' });
    assert.equal(opened.ok, true);
    assert.equal(opened.status, 'pending');
    assert.equal(permissions.recordFunctionalCheck({ name: probeName, passed: true }).status, 'pending');
    assert.equal(permissions.recordDiscovery({ name: probeName, deltaPdisc: 0.018 }).status, 'pending');

    let missingDeltaThrew = false;
    try {
      permissions.recordTrial({ name: probeName, deltaC: 0 });
    } catch {
      missingDeltaThrew = true;
    }
    assert.equal(missingDeltaThrew, true, 'trial evidence without deltaP must be rejected');

    const evaluator = {};
    assert.equal(permissions.markEvaluatorAgent(evaluator).ok, true);
    assert.equal(permissions.isEvaluatorAgent(evaluator), true);
    assert.equal(permissions.isEvaluatorAgent({}), false);
    assert.equal(permissions.decide(probeName, undefined).allowed, false);
    assert.equal(permissions.decide(probeName, {}).allowed, false);
    assert.equal(permissions.decide(probeName, evaluator).allowed, true);
    assert.equal(permissions.filterDefinitions([{ name: probeName }, { name: 'not_a_real_tool' }], undefined).length, 0);
    const filteredEvaluator = permissions.filterDefinitions([{ name: probeName }, { name: 'not_a_real_tool' }], evaluator);
    assert.equal(filteredEvaluator.length, 1);
    assert.equal(filteredEvaluator[0].name, probeName);

    assert.equal(permissions.recordTrial({ name: probeName, deltaP: 0.011, deltaC: 0, cohortId: `${probeName}-t1` }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: probeName, deltaP: 0.007, deltaC: -0.05, cohortId: `${probeName}-t2` }).status, 'pending');
    assert.equal(permissions.snapshot().stable.some(item => item.name === probeName), false);
    assert.equal(permissions.snapshot().candidates.some(item => item.name === probeName), true);

    const pendingResult = await executeProbe(ctx, assert, probeName, { token: `pending-${uid}`, note: 'pending' }, `${uid}-pending-call`);
    assert.ok(hasDenialText(pendingResult), 'pending TrE candidate must be blocked from stable execution');

    const registered = permissions.recordTrial({ name: probeName, deltaP: 0.009, deltaC: 0, cohortId: `${probeName}-t3` });
    assert.equal(registered.status, 'registered');
    assert.equal(permissions.decide(probeName, undefined).allowed, true);
    assert.equal(permissions.decide(probeName, evaluator).allowed, true);
    assert.equal(permissions.filterDefinitions([{ name: probeName }], undefined).length, 1);
    const afterRegister = permissions.snapshot();
    const stableEntry = afterRegister.stable.find(item => item.name === probeName);
    assert.ok(stableEntry, 'registered probe must move into TrS');
    assert.equal(stableEntry.trialHistory.length, 3);
    assert.equal(afterRegister.candidates.some(item => item.name === probeName), false);

    const allowedResult = await executeProbe(ctx, assert, probeName, { token: `allowed-${uid}`, note: 'registered' }, `${uid}-allowed-call`);
    assert.equal(allowedResult.isError, false, allowedResult.error?.message);
    assert.equal(allowedResult.value?.probed, true);
    assert.equal(allowedResult.value?.tool, probeName);
    assert.equal(allowedResult.value?.token, `allowed-${uid}`);
    assert.equal(allowedResult.value?.note, 'registered');

    const rejectedName = `med_gate_reject_${uid}`;
    assert.equal(permissions.openCandidate({ name: rejectedName, version: '1.0.0' }).ok, true);
    assert.equal(permissions.recordFunctionalCheck({ name: rejectedName, passed: true }).status, 'pending');
    const rejectedDiscovery = permissions.recordDiscovery({ name: rejectedName, deltaPdisc: 0 });
    assert.equal(rejectedDiscovery.status, 'rejected');
    assert.equal(permissions.decide(rejectedName, undefined).allowed, false);
    assert.equal(permissions.decide(rejectedName, evaluator).allowed, false);
    const rejectedSnap = permissions.snapshot();
    assert.ok(rejectedSnap.archive.some(item => item.name === rejectedName), 'rejected candidate must be archived');
    assert.equal(rejectedSnap.candidates.some(item => item.name === rejectedName), false);
    assert.equal(rejectedSnap.stable.some(item => item.name === rejectedName), false);

    const revalA = `med_gate_reval_a_${uid}`;
    const revalB = `med_gate_reval_b_${uid}`;
    const evaluatorTwo = {};
    assert.equal(permissions.markEvaluatorAgent(evaluatorTwo).ok, true);
    assert.equal(permissions.openCandidate({ name: revalA, version: '1.0.0' }).ok, true);
    assert.equal(permissions.openCandidate({ name: revalB, version: '1.0.0' }).ok, true);

    assert.equal(permissions.recordFunctionalCheck({ name: revalA, passed: true }).status, 'pending');
    assert.equal(permissions.recordDiscovery({ name: revalA, deltaPdisc: 0.012 }).status, 'pending');
    assert.equal(permissions.recordFunctionalCheck({ name: revalB, passed: true }).status, 'pending');
    assert.equal(permissions.recordDiscovery({ name: revalB, deltaPdisc: 0.01 }).status, 'pending');

    assert.equal(permissions.recordTrial({ name: revalB, deltaP: 0.014, deltaC: 0, cohortId: `${revalB}-b1` }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: revalB, deltaP: 0.006, deltaC: -0.04, cohortId: `${revalB}-b2` }).status, 'pending');

    assert.equal(permissions.recordTrial({ name: revalA, deltaP: 0.013, deltaC: 0, cohortId: `${revalA}-a1` }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: revalA, deltaP: 0.007, deltaC: -0.03, cohortId: `${revalA}-a2` }).status, 'pending');
    const regA = permissions.recordTrial({ name: revalA, deltaP: 0.008, deltaC: 0, cohortId: `${revalA}-a3` });
    assert.equal(regA.status, 'registered');
    assert.equal(permissions.snapshot().stable.some(item => item.name === revalA), true);

    const staleB = permissions.recordTrial({ name: revalB, deltaP: 0.009, deltaC: 0, cohortId: `${revalB}-b3` });
    assert.equal(staleB.status, 'pending');
    assert.equal(staleB.revaluationRequired, true);
    assert.equal(permissions.decide(revalB, undefined).allowed, false);
    assert.equal(permissions.snapshot().stable.some(item => item.name === revalB), false);
    assert.equal(permissions.snapshot().candidates.some(item => item.name === revalB), true);

    const begin = permissions.beginReevaluation({ name: revalB });
    assert.equal(begin.ok, true);
    assert.equal(begin.status, 'pending');
    assert.equal(begin.referenceHash, permissions.snapshot().registryHash);
    assert.equal(permissions.decide(revalB, evaluatorTwo).allowed, false);

    assert.equal(permissions.recordFunctionalCheck({ name: revalB, passed: true }).status, 'pending');
    assert.equal(permissions.recordDiscovery({ name: revalB, deltaPdisc: 0.011 }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: revalB, deltaP: 0.015, deltaC: 0, cohortId: `${revalB}-r1` }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: revalB, deltaP: 0.008, deltaC: -0.02, cohortId: `${revalB}-r2` }).status, 'pending');
    const regB = permissions.recordTrial({ name: revalB, deltaP: 0.011, deltaC: 0, cohortId: `${revalB}-r3` });
    assert.equal(regB.status, 'registered');
    assert.equal(permissions.decide(revalB, undefined).allowed, true);
    const stableB = permissions.snapshot().stable.find(item => item.name === revalB);
    assert.ok(stableB, 're-evaluated candidate must enter TrS');
    assert.equal(stableB.trialHistory.length, 3);
  } finally {
    if (typeof disposeProbe === 'function') disposeProbe();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  const permissions = (ctx.reflect && typeof ctx.reflect.get === 'function')
    ? ctx.reflect.get('medGatePermissions')
    : undefined;
  assert.ok(permissions && typeof permissions.openCandidate === 'function', 'medGatePermissions service must be mounted');
  assert.ok(typeof runTask === 'function', 'runTask must be provided');

  const uid = String(globalThis.crypto.randomUUID()).replace(/-/g, '_');
  const mainName = `med_gate_int_main_${uid}`;
  const evalName = `med_gate_int_eval_${uid}`;
  const disposeMain = registerProbe(ctx, mainName);
  const disposeEval = registerProbe(ctx, evalName);
  try {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
    assert.ok(defs.some(def => def && def.name === mainName), 'main probe must be registered');
    assert.ok(defs.some(def => def && def.name === evalName), 'evaluator probe must be registered');

    assert.equal(permissions.openCandidate({ name: mainName, version: '1.0.0' }).ok, true);
    assert.equal(permissions.recordFunctionalCheck({ name: mainName, passed: true }).status, 'pending');
    assert.equal(permissions.recordDiscovery({ name: mainName, deltaPdisc: 0.018 }).status, 'pending');
    assert.equal(permissions.openCandidate({ name: evalName, version: '1.0.0' }).ok, true);
    assert.equal(permissions.recordFunctionalCheck({ name: evalName, passed: true }).status, 'pending');
    assert.equal(permissions.recordDiscovery({ name: evalName, deltaPdisc: 0.016 }).status, 'pending');

    const blockedTokenMain = `blocked-main-${uid}`;
    const blockedTokenEval = `blocked-eval-${uid}`;
    const blockedRun = await runTask({
      prompt: `Verify pending candidate tools are blocked in a real turn ${uid}`,
      responses: [
        { tool: mainName, arguments: { token: blockedTokenMain, note: 'pending-stable' } },
        { tool: evalName, arguments: { token: blockedTokenEval, note: 'pending-stable-eval' } },
        '已完成。'
      ]
    });
    assert.ok(blockedRun.requests.length >= 3, 'blocked tool calls must return to the model and complete');
    const blockedMainCall = findToolCall(blockedRun, mainName);
    const blockedEvalCall = findToolCall(blockedRun, evalName);
    assert.ok(blockedMainCall?.data?.callId, 'blocked main tool call must be recorded');
    assert.ok(blockedEvalCall?.data?.callId, 'blocked evaluator-candidate tool call must be recorded');
    const blockedMainArgs = unwrop(blockedMainCall.data.arguments);
    const blockedEvalArgs = unwrop(blockedEvalCall.data.arguments);
    assert.equal(blockedMainArgs?.token, blockedTokenMain);
    assert.equal(blockedEvalArgs?.token, blockedTokenEval);
    const blockedMainMessage = findToolResultMessage(blockedRun, blockedMainCall.data.callId);
    const blockedEvalMessage = findToolResultMessage(blockedRun, blockedEvalCall.data.callId);
    assert.ok(blockedMainMessage, 'blocked main tool result must be recorded');
    assert.ok(blockedEvalMessage, 'blocked evaluator-candidate tool result must be recorded');
    assert.ok(hasDenialText(blockedMainMessage), 'pending main candidate must be denied by medGatePermissions');
    assert.ok(hasDenialText(blockedEvalMessage), 'pending evaluator candidate must be denied for stable agent');

    assert.equal(permissions.recordTrial({ name: mainName, deltaP: 0.013, deltaC: 0, cohortId: `${mainName}-t1` }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: mainName, deltaP: 0.007, deltaC: -0.02, cohortId: `${mainName}-t2` }).status, 'pending');
    const registered = permissions.recordTrial({ name: mainName, deltaP: 0.008, deltaC: 0, cohortId: `${mainName}-t3` });
    assert.equal(registered.status, 'registered');

    const allowedToken = `allowed-${uid}`;
    const allowedRun = await runTask({
      prompt: `Verify registered tool executes in a real turn ${uid}`,
      responses: [
        { tool: mainName, arguments: { token: allowedToken, note: 'registered-stable' } },
        '已完成。'
      ]
    });
    assert.ok(allowedRun.requests.length >= 2, 'registered tool call must complete through a real turn');
    const allowedCall = findToolCall(allowedRun, mainName);
    assert.ok(allowedCall?.data?.callId, 'registered tool call must be recorded');
    const allowedArgs = unwrop(allowedCall.data.arguments);
    assert.equal(allowedArgs?.token, allowedToken);
    const allowedMessage = findToolResultMessage(allowedRun, allowedCall.data.callId);
    assert.ok(allowedMessage, 'registered tool result must be recorded');
    assert.notEqual(allowedMessage.isError, true, 'registered tool call must not be an error');
    const allowedPayload = unwrop(allowedMessage.content);
    assert.equal(allowedPayload?.probed, true, 'registered tool must actually execute');
    assert.equal(allowedPayload?.tool, mainName);
    assert.equal(allowedPayload?.token, allowedToken);
    assert.equal(allowedPayload?.note, 'registered-stable');

    const evalToken = `evaluator-${uid}`;
    let markedEvaluator = null;
    const evaluatorRun = await runTask({
      prompt: `Verify evaluator copy can call a functionally qualified candidate ${uid}`,
      responses: [
        { tool: evalName, arguments: { token: evalToken, note: 'evaluator-copy' } },
        '已完成。'
      ],
      before: agent => {
        markedEvaluator = agent;
        permissions.markEvaluatorAgent(agent);
      }
    });
    assert.ok(evaluatorRun.requests.length >= 2, 'evaluator candidate call must complete through a real turn');
    assert.ok(markedEvaluator, 'before hook must provide the real agent handle');
    const evalCall = findToolCall(evaluatorRun, evalName);
    assert.ok(evalCall?.data?.callId, 'evaluator candidate call must be recorded');
    const evalArgs = unwrop(evalCall.data.arguments);
    assert.equal(evalArgs?.token, evalToken);
    const evalMessage = findToolResultMessage(evaluatorRun, evalCall.data.callId);
    assert.ok(evalMessage, 'evaluator candidate result must be recorded');
    assert.notEqual(evalMessage.isError, true, 'evaluator copy candidate call must not be an error');
    const evalPayload = unwrop(evalMessage.content);
    assert.equal(evalPayload?.probed, true, 'evaluator copy must actually execute the TrE candidate');
    assert.equal(evalPayload?.tool, evalName);
    assert.equal(evalPayload?.token, evalToken);
    assert.equal(evalPayload?.note, 'evaluator-copy');

    assert.equal(permissions.decide(evalName, undefined).allowed, false, 'stable agent must still not see pending candidate');
    assert.equal(permissions.decide(evalName, markedEvaluator).allowed, true, 'marked evaluator must see the TrE candidate');
    const snap = permissions.snapshot();
    assert.equal(snap.stable.some(item => item.name === evalName), false, 'evaluator-called candidate must remain outside TrS');
    assert.equal(snap.candidates.some(item => item.name === evalName), true, 'evaluator-called candidate must remain in TrE');
  } finally {
    if (typeof disposeEval === 'function') disposeEval();
    if (typeof disposeMain === 'function') disposeMain();
  }
}
