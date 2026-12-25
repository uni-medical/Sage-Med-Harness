function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function safeDispose(fn) {
  if (typeof fn !== 'function') return;
  try {
    const out = fn();
    if (out && typeof out.then === 'function') out.catch(() => {});
  } catch {}
}

function collectStrings(value, out, seen, depth) {
  if (depth > 8) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    const next = value[key];
    if (typeof next === 'string' || (next !== null && typeof next === 'object')) {
      collectStrings(next, out, seen, depth + 1);
    }
  }
}

function extractCreatedAgentId(args) {
  for (const arg of args) {
    if (!arg) continue;
    if (arg.agent && typeof arg.agent.id === 'string') return arg.agent.id;
    if (typeof arg.agentId === 'string') return arg.agentId;
    if (typeof arg.id === 'string' && typeof arg.followup === 'function') return arg.id;
    if (typeof arg.id === 'string') return arg.id;
  }
  return null;
}

function extractInboxAgentId(args) {
  for (const arg of args) {
    if (!arg) continue;
    if (arg.agent && typeof arg.agent.id === 'string') return arg.agent.id;
    if (typeof arg.agentId === 'string') return arg.agentId;
    if (arg.session && typeof arg.session.id === 'string') return arg.session.id;
    if (typeof arg.sessionId === 'string') return arg.sessionId;
    if (typeof arg.id === 'string' && typeof arg.followup === 'function') return arg.id;
  }
  return null;
}

function observeHost(ctx) {
  const created = [];
  const deliveries = [];
  const offCreated = ctx.on('agent/created', (...args) => {
    const id = extractCreatedAgentId(args);
    if (id) created.push({ id });
  }, { global: true });
  const offInbox = ctx.on('agent/inbox/inserted', (...args) => {
    const agentId = extractInboxAgentId(args);
    const strings = [];
    for (const arg of args) collectStrings(arg, strings, new Set(), 0);
    deliveries.push({ agentId, strings });
  }, { global: true });
  return {
    created,
    deliveries,
    dispose: () => {
      safeDispose(offCreated);
      safeDispose(offInbox);
    }
  };
}

function deliveryTargetsAgent(record, agentId) {
  if (record.agentId === agentId) return true;
  return record.strings.some((s) => s === agentId);
}

function deliveryHasAll(record, markers) {
  return markers.every((marker) => record.strings.some((s) => s.includes(marker)));
}

function assertDeliveredToAgent(host, start, agentId, markers, assert, label) {
  const hit = host.deliveries.slice(start).find((record) => deliveryTargetsAgent(record, agentId) && deliveryHasAll(record, markers));
  assert.ok(hit, label);
}

function assertAgentCreatedOnce(host, start, agentId, assert, label) {
  const matches = host.created.slice(start).filter((record) => record.id === agentId);
  assert.equal(matches.length, 1, label);
}

async function executeTool(ctx, args) {
  const callId = 'medCheck-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'medIndependentDebate', arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  if (!hit) throw new Error('tool result missing for call ' + callId);
  return hit.result;
}

async function executeToolOk(ctx, args) {
  const item = await executeTool(ctx, args);
  if (item.isError) throw new Error(item.error && item.error.message ? item.error.message : 'tool error');
  return item.value;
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

function extractToolInteraction(result, assert) {
  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data && e.data.name === 'medIndependentDebate');
  assert.equal(calls.length, 1, 'exactly one medIndependentDebate call expected');
  const call = calls[0];
  assert.ok(call.data && isNonEmptyString(call.data.callId));
  assert.ok(isNonEmptyString(call.data.arguments));
  const args = JSON.parse(call.data.arguments);
  const message = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool result missing');
  assert.notEqual(message.isError, true, message.error?.message);
  return { args, payload: unwrap(message.content) };
}

const SAME_RESULTS = [
  { source: 'Angel.R', decision: 'mood disorder', reasons: 'synthetic match' },
  { source: 'Angel.D', decision: 'mood disorder', reasons: 'synthetic scale' },
  { source: 'Angel.C', decision: 'mood disorder', reasons: 'synthetic case' }
];

const NON_SAME_RESULTS = [
  { source: 'Angel.R', decision: 'mood disorder', reasons: 'synthetic match' },
  { source: 'Angel.D', decision: 'no mood disorder', reasons: 'synthetic scale' },
  { source: 'Angel.C', decision: 'mood disorder', reasons: 'synthetic case' }
];

async function runtimeCheckEnabled(ctx, assert, service, uid) {
  const sessionId = 'runtime-' + uid;
  const caseId = 'case-dispute-' + uid;
  const branchIds = [];
  const host = observeHost(ctx);
  try {
    const createdStart = host.created.length;
    const deliveryStart = host.deliveries.length;
    const evaluate = await executeToolOk(ctx, {
      action: 'evaluate',
      sessionId,
      caseId,
      independentResults: NON_SAME_RESULTS
    });
    assert.equal(evaluate.accepted, true);
    assert.equal(evaluate.branch, 'debate');
    assert.equal(evaluate.debateEnabled, true);
    assert.equal(evaluate.hasConsensus, false);
    assert.deepEqual([...evaluate.labels], ['mood disorder', 'no mood disorder']);
    assert.equal(evaluate.scheduledRole, 'Positive');
    assert.equal(evaluate.scheduledRound, 1);
    assert.equal(evaluate.status, 'pending:Positive');
    assert.equal(evaluate.pendingRole, 'Positive');
    assert.equal(evaluate.round, 1);
    assert.ok(isNonEmptyString(evaluate.branchId));
    const branchId = evaluate.branchId;
    branchIds.push(branchId);
    const positiveAgentId = evaluate.agentId;
    assert.ok(isNonEmptyString(positiveAgentId));
    assert.ok(isNonEmptyString(evaluate.roleSessionId));
    assert.notEqual(evaluate.roleSessionId, sessionId);
    assertAgentCreatedOnce(host, createdStart, positiveAgentId, assert, 'host must create one Positive agent');
    assertDeliveredToAgent(host, deliveryStart, positiveAgentId, ['You are the Positive Debate Agent', branchId, caseId, '"round":1'], assert, 'Positive prompt must be delivered to the Positive agent');

    let status = await executeToolOk(ctx, { action: 'status', branchId });
    assert.equal(status.accepted, true);
    assert.equal(status.status, 'pending:Positive');
    assert.equal(status.pendingRole, 'Positive');
    assert.equal(status.round, 1);
    assert.equal(status.roles.Positive.agentId, positiveAgentId);
    assert.equal(status.roles.Positive.sessionId, evaluate.roleSessionId);
    assert.equal(status.roles.Negative, undefined);
    assert.ok(service.listSessionCases(sessionId).some((entry) => entry.branchId === branchId));

    const premCreated = host.created.length;
    const premDelivery = host.deliveries.length;
    const premature = await executeToolOk(ctx, { action: 'report', branchId, role: 'Judge', argument: 'premature', conclude: false });
    assert.equal(premature.accepted, false);
    assert.equal(premature.reason, 'pending:Positive');
    assert.equal(premature.pendingRole, 'Positive');
    assert.equal(host.created.length, premCreated, 'rejected report must not create agents');
    assert.equal(host.deliveries.length, premDelivery, 'rejected report must not deliver prompts');

    const p1Created = host.created.length;
    const p1Delivery = host.deliveries.length;
    const p1 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Positive', argument: 'synthetic support round 1' });
    assert.equal(p1.accepted, true);
    assert.equal(p1.nextRole, 'Negative');
    assert.equal(p1.scheduledRole, 'Negative');
    assert.equal(p1.completedRound, 1);
    assert.equal(p1.round, 1);
    assert.equal(p1.status, 'pending:Negative');
    assert.equal(p1.pendingRole, 'Negative');
    assert.ok(isNonEmptyString(p1.agentId));
    assert.notEqual(p1.agentId, positiveAgentId);
    assert.ok(isNonEmptyString(p1.roleSessionId));
    assert.notEqual(p1.roleSessionId, evaluate.roleSessionId);
    const negativeAgentId = p1.agentId;
    assertAgentCreatedOnce(host, p1Created, negativeAgentId, assert, 'host must create one Negative agent');
    assertDeliveredToAgent(host, p1Delivery, negativeAgentId, ['You are the Negative Debate Agent', branchId, caseId, '"round":1'], assert, 'Negative prompt must be delivered to the Negative agent');

    status = await executeToolOk(ctx, { action: 'status', branchId });
    assert.equal(status.status, 'pending:Negative');
    assert.equal(status.pendingRole, 'Negative');
    assert.equal(status.history.length, 1);
    assert.equal(status.history[0].role, 'Positive');
    assert.equal(status.history[0].argument, 'synthetic support round 1');
    assert.equal(status.roles.Negative.agentId, negativeAgentId);

    const n1Created = host.created.length;
    const n1Delivery = host.deliveries.length;
    const n1 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Negative', argument: 'synthetic oppose round 1' });
    assert.equal(n1.accepted, true);
    assert.equal(n1.nextRole, 'Judge');
    assert.equal(n1.scheduledRole, 'Judge');
    assert.equal(n1.completedRound, 1);
    assert.equal(n1.round, 1);
    assert.equal(n1.status, 'pending:Judge');
    assert.equal(n1.pendingRole, 'Judge');
    assert.ok(isNonEmptyString(n1.agentId));
    assert.notEqual(n1.agentId, positiveAgentId);
    assert.notEqual(n1.agentId, negativeAgentId);
    assert.ok(isNonEmptyString(n1.roleSessionId));
    assert.notEqual(n1.roleSessionId, evaluate.roleSessionId);
    assert.notEqual(n1.roleSessionId, p1.roleSessionId);
    const judgeAgentId = n1.agentId;
    assertAgentCreatedOnce(host, n1Created, judgeAgentId, assert, 'host must create one Judge agent');
    assertDeliveredToAgent(host, n1Delivery, judgeAgentId, ['You are the Judge.', branchId, caseId, '"round":1'], assert, 'Judge prompt must be delivered to the Judge agent');

    status = await executeToolOk(ctx, { action: 'status', branchId });
    assert.equal(status.status, 'pending:Judge');
    assert.equal(status.pendingRole, 'Judge');
    assert.equal(status.history.length, 2);
    assert.equal(status.history[1].role, 'Negative');
    assert.equal(status.roles.Judge.agentId, judgeAgentId);
    assert.equal(status.round, 1);

    const j1Created = host.created.length;
    const j1Delivery = host.deliveries.length;
    const j1 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Judge', argument: 'synthetic evaluate round 1', conclude: false });
    assert.equal(j1.accepted, true);
    assert.equal(j1.nextRole, 'Positive');
    assert.equal(j1.scheduledRole, 'Positive');
    assert.equal(j1.completedRound, 1);
    assert.equal(j1.round, 2);
    assert.equal(j1.status, 'pending:Positive');
    assert.equal(j1.pendingRole, 'Positive');
    assert.equal(j1.agentId, positiveAgentId);
    assert.equal(j1.roleSessionId, evaluate.roleSessionId);
    assert.equal(j1.finalDecision, undefined);
    assert.equal(host.created.length, j1Created, 'continuing debate must reuse existing Positive agent');
    assertDeliveredToAgent(host, j1Delivery, positiveAgentId, ['You are the Positive Debate Agent', branchId, caseId, '"round":2'], assert, 'round 2 Positive prompt must be delivered to the reused Positive agent');

    status = await executeToolOk(ctx, { action: 'status', branchId });
    assert.equal(status.status, 'pending:Positive');
    assert.equal(status.round, 2);
    assert.equal(status.history.length, 3);
    assert.equal(status.history[2].conclude, false);

    const p2Created = host.created.length;
    const p2Delivery = host.deliveries.length;
    const p2 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Positive', argument: 'synthetic support round 2' });
    assert.equal(p2.accepted, true);
    assert.equal(p2.nextRole, 'Negative');
    assert.equal(p2.scheduledRole, 'Negative');
    assert.equal(p2.completedRound, 2);
    assert.equal(p2.round, 2);
    assert.equal(p2.agentId, negativeAgentId);
    assert.equal(p2.roleSessionId, p1.roleSessionId);
    assert.equal(host.created.length, p2Created, 'round 2 must reuse existing Negative agent');
    assertDeliveredToAgent(host, p2Delivery, negativeAgentId, ['You are the Negative Debate Agent', branchId, caseId, '"round":2'], assert, 'round 2 Negative prompt must be delivered to the reused Negative agent');

    const n2Created = host.created.length;
    const n2Delivery = host.deliveries.length;
    const n2 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Negative', argument: 'synthetic oppose round 2' });
    assert.equal(n2.accepted, true);
    assert.equal(n2.nextRole, 'Judge');
    assert.equal(n2.scheduledRole, 'Judge');
    assert.equal(n2.completedRound, 2);
    assert.equal(n2.round, 2);
    assert.equal(n2.agentId, judgeAgentId);
    assert.equal(n2.roleSessionId, n1.roleSessionId);
    assert.equal(host.created.length, n2Created, 'round 2 must reuse existing Judge agent');
    assertDeliveredToAgent(host, n2Delivery, judgeAgentId, ['You are the Judge.', branchId, caseId, '"round":2'], assert, 'round 2 Judge prompt must be delivered to the reused Judge agent');

    const j2Created = host.created.length;
    const j2Delivery = host.deliveries.length;
    const j2 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Judge', argument: 'synthetic evaluate round 2', conclude: false });
    assert.equal(j2.accepted, true);
    assert.equal(j2.nextRole, 'Positive');
    assert.equal(j2.scheduledRole, 'Positive');
    assert.equal(j2.completedRound, 2);
    assert.equal(j2.round, 3);
    assert.equal(j2.agentId, positiveAgentId);
    assert.equal(j2.roleSessionId, evaluate.roleSessionId);
    assert.equal(j2.finalDecision, undefined);
    assert.equal(host.created.length, j2Created, 'round 3 must reuse existing Positive agent');
    assertDeliveredToAgent(host, j2Delivery, positiveAgentId, ['You are the Positive Debate Agent', branchId, caseId, '"round":3'], assert, 'round 3 Positive prompt must be delivered to the reused Positive agent');

    status = await executeToolOk(ctx, { action: 'status', branchId });
    assert.equal(status.status, 'pending:Positive');
    assert.equal(status.round, 3);
    assert.equal(status.history.length, 6);
    assert.equal(status.history[5].conclude, false);

    const p3Created = host.created.length;
    const p3Delivery = host.deliveries.length;
    const p3 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Positive', argument: 'synthetic support round 3' });
    assert.equal(p3.accepted, true);
    assert.equal(p3.nextRole, 'Negative');
    assert.equal(p3.scheduledRole, 'Negative');
    assert.equal(p3.completedRound, 3);
    assert.equal(p3.round, 3);
    assert.equal(p3.agentId, negativeAgentId);
    assert.equal(p3.roleSessionId, p1.roleSessionId);
    assert.equal(host.created.length, p3Created, 'round 3 must reuse existing Negative agent');
    assertDeliveredToAgent(host, p3Delivery, negativeAgentId, ['You are the Negative Debate Agent', branchId, caseId, '"round":3'], assert, 'round 3 Negative prompt must be delivered to the reused Negative agent');

    const n3Created = host.created.length;
    const n3Delivery = host.deliveries.length;
    const n3 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Negative', argument: 'synthetic oppose round 3' });
    assert.equal(n3.accepted, true);
    assert.equal(n3.nextRole, 'Judge');
    assert.equal(n3.scheduledRole, 'Judge');
    assert.equal(n3.completedRound, 3);
    assert.equal(n3.round, 3);
    assert.equal(n3.agentId, judgeAgentId);
    assert.equal(n3.roleSessionId, n1.roleSessionId);
    assert.equal(host.created.length, n3Created, 'round 3 must reuse existing Judge agent');
    assertDeliveredToAgent(host, n3Delivery, judgeAgentId, ['You are the Judge.', branchId, caseId, '"round":3'], assert, 'round 3 Judge prompt must be delivered to the reused Judge agent');

    const j3Created = host.created.length;
    const j3Delivery = host.deliveries.length;
    const j3 = await executeToolOk(ctx, { action: 'report', branchId, role: 'Judge', argument: 'synthetic evaluate round 3', conclude: true, finalDecision: 'mood disorder', reasons: 'synthetic three-round arguments' });
    assert.equal(j3.accepted, true);
    assert.equal(j3.concluded, true);
    assert.equal(j3.nextRole, null);
    assert.equal(j3.scheduledRole, null);
    assert.equal(j3.completedRound, 3);
    assert.equal(j3.finalDecision, 'mood disorder');
    assert.equal(j3.reasons, 'synthetic three-round arguments');
    assert.equal(host.created.length, j3Created, 'concluding debate must not create another agent');
    assert.equal(host.deliveries.length, j3Delivery, 'concluding debate must not deliver another role prompt');

    const afterStatus = await executeToolOk(ctx, { action: 'status', branchId });
    assert.equal(afterStatus.accepted, false);
    assert.equal(afterStatus.reason, 'branch-not-found');
    const late = await executeToolOk(ctx, { action: 'report', branchId, role: 'Judge', argument: 'late', conclude: false });
    assert.equal(late.accepted, false);
    assert.equal(late.reason, 'branch-not-found');
    assert.equal(service.getState(branchId), null);
    assert.equal(service.listSessionCases(sessionId).length, 0);

    const sameCreated = host.created.length;
    const sameDelivery = host.deliveries.length;
    const consensusSession = sessionId + '-same';
    const same = await executeToolOk(ctx, { action: 'evaluate', sessionId: consensusSession, caseId: 'case-same-' + uid, independentResults: SAME_RESULTS });
    assert.equal(same.branch, 'aggregated');
    assert.equal(same.debateEnabled, true);
    assert.equal(same.hasConsensus, true);
    assert.equal(same.decision, 'mood disorder');
    assert.equal(same.branchId, null);
    assert.deepEqual([...same.debateRounds], []);
    assert.equal(same.independentResults.length, SAME_RESULTS.length);
    assert.equal(same.scheduledRole, undefined);
    assert.equal(service.listSessionCases(consensusSession).length, 0);
    assert.equal(host.created.length, sameCreated, 'consensus must not create debate agents');
    assert.equal(host.deliveries.length, sameDelivery, 'consensus must not deliver role prompts');

    const dupCaseId = caseId + '-dup';
    const dupCreated = host.created.length;
    const dupDelivery = host.deliveries.length;
    const dup = await executeToolOk(ctx, { action: 'evaluate', sessionId, caseId: dupCaseId, independentResults: NON_SAME_RESULTS });
    assert.equal(dup.branch, 'debate');
    assert.ok(isNonEmptyString(dup.branchId));
    const dupBranchId = dup.branchId;
    branchIds.push(dupBranchId);
    assertAgentCreatedOnce(host, dupCreated, dup.agentId, assert, 'duplicate case must create one Positive agent');
    assertDeliveredToAgent(host, dupDelivery, dup.agentId, ['You are the Positive Debate Agent', dupBranchId, dupCaseId, '"round":1'], assert, 'duplicate case Positive prompt must be delivered');
    const dupActive = await executeToolOk(ctx, { action: 'evaluate', sessionId, caseId: dupCaseId, independentResults: NON_SAME_RESULTS });
    assert.equal(dupActive.accepted, false);
    assert.equal(dupActive.reason, 'case-has-active-debate');
    assert.equal(dupActive.branchId, dupBranchId);
    const canceled = await executeToolOk(ctx, { action: 'cancel', branchId: dupBranchId });
    assert.equal(canceled.accepted, true);
    assert.equal(canceled.canceled, true);
    assert.equal(service.getState(dupBranchId), null);
    branchIds.splice(branchIds.indexOf(dupBranchId), 1);

    const bad = await executeTool(ctx, { action: 'evaluate', sessionId, caseId: 'case-bad-' + uid, independentResults: [{ source: 'Angel.R', decision: 'mood disorder' }] });
    assert.equal(bad.isError, true);
    assert.ok(bad.error);
    const unknown = await executeToolOk(ctx, { action: 'status', branchId: 'missing-' + uid });
    assert.equal(unknown.accepted, false);
    assert.equal(unknown.reason, 'branch-not-found');
    assert.equal(service.getState('missing-' + uid), null);
  } finally {
    host.dispose();
    for (const id of branchIds) {
      if (service.getState(id)) {
        try { await executeToolOk(ctx, { action: 'cancel', branchId: id }); } catch {}
      }
    }
  }
}

async function runtimeCheckDisabled(ctx, assert, service, uid) {
  const sessionId = 'runtime-disabled-' + uid;
  const host = observeHost(ctx);
  try {
    assert.equal(service.isEnabled(), false);
    const createdStart = host.created.length;
    const deliveryStart = host.deliveries.length;
    const routed = await executeToolOk(ctx, {
      action: 'evaluate',
      sessionId,
      caseId: 'case-dispute-disabled-' + uid,
      independentResults: NON_SAME_RESULTS
    });
    assert.equal(routed.accepted, true);
    assert.equal(routed.branch, 'aggregated');
    assert.equal(routed.debateEnabled, false);
    assert.equal(routed.hasConsensus, false);
    assert.equal(routed.decision, null);
    assert.equal(routed.branchId, null);
    assert.deepEqual([...routed.debateRounds], []);
    assert.equal(routed.independentResults.length, NON_SAME_RESULTS.length);
    assert.equal(routed.scheduledRole, undefined);
    assert.equal(service.listSessionCases(sessionId).length, 0);
    assert.equal(host.created.length, createdStart, 'disabled debate must not create role agents');
    assert.equal(host.deliveries.length, deliveryStart, 'disabled debate must not deliver role prompts');

    const consensus = await executeToolOk(ctx, {
      action: 'evaluate',
      sessionId: sessionId + '-same',
      caseId: 'case-same-disabled-' + uid,
      independentResults: SAME_RESULTS
    });
    assert.equal(consensus.branch, 'aggregated');
    assert.equal(consensus.debateEnabled, false);
    assert.equal(consensus.hasConsensus, true);
    assert.equal(consensus.decision, 'mood disorder');
    assert.equal(consensus.branchId, null);
    assert.deepEqual([...consensus.debateRounds], []);
    assert.equal(consensus.scheduledRole, undefined);
    assert.equal(host.created.length, createdStart, 'disabled consensus must not create role agents');
    assert.equal(host.deliveries.length, deliveryStart, 'disabled consensus must not deliver role prompts');

    const bad = await executeTool(ctx, {
      action: 'evaluate',
      sessionId,
      caseId: 'case-bad-disabled-' + uid,
      independentResults: [{ source: 'Angel.R', decision: 'mood disorder' }]
    });
    assert.equal(bad.isError, true);
    assert.ok(bad.error);
    const unknown = await executeToolOk(ctx, { action: 'status', branchId: 'missing-' + uid });
    assert.equal(unknown.accepted, false);
    assert.equal(unknown.reason, 'branch-not-found');
  } finally {
    host.dispose();
  }
}

async function integrationDebate(ctx, assert, service, runTask, uid, enabled, activeBranchIds) {
  const caseId = 'integration-dispute-' + uid;
  const requestedSessionId = 'integration-session-' + uid;
  const host = observeHost(ctx);
  const createdStart = host.created.length;
  const deliveryStart = host.deliveries.length;
  try {
    const result = await runTask({
      prompt: '使用 medIndependentDebate 对同一合成病例的分歧独立判定执行 evaluate，并确认分支调度结果。',
      responses: [
        {
          tool: 'medIndependentDebate',
          arguments: {
            action: 'evaluate',
            sessionId: requestedSessionId,
            caseId,
            independentResults: NON_SAME_RESULTS
          }
        },
        '完成',
        '完成'
      ]
    });
    assert.ok(Array.isArray(result.requests), 'requests array expected');
    assert.ok(result.requests.length >= 2, 'model should be requested more than once');
    assert.ok(isNonEmptyString(result.initialMessageId), 'initialMessageId should be present');
    const { args, payload } = extractToolInteraction(result, assert);
    assert.equal(args.action, 'evaluate');
    assert.equal(args.caseId, caseId);
    if (enabled) {
      assert.equal(payload.accepted, true);
      assert.equal(payload.branch, 'debate');
      assert.equal(payload.debateEnabled, true);
      assert.equal(payload.hasConsensus, false);
      assert.deepEqual([...payload.labels], ['mood disorder', 'no mood disorder']);
      assert.equal(payload.scheduledRole, 'Positive');
      assert.equal(payload.scheduledRound, 1);
      assert.equal(payload.status, 'pending:Positive');
      assert.equal(payload.pendingRole, 'Positive');
      assert.equal(payload.round, 1);
      assert.ok(isNonEmptyString(payload.branchId));
      const branchId = payload.branchId;
      activeBranchIds.push(branchId);
      assert.ok(isNonEmptyString(payload.agentId));
      assert.ok(isNonEmptyString(payload.roleSessionId));
      assert.notEqual(payload.roleSessionId, payload.sessionId);
      const createdSince = host.created.slice(createdStart);
      assert.ok(createdSince.some((record) => record.id === payload.agentId), 'Positive agent should be created on host');
      assertDeliveredToAgent(host, deliveryStart, payload.agentId, ['You are the Positive Debate Agent', branchId, caseId, '"round":1'], assert, 'Positive role prompt must be delivered to the created role agent');
      const requestText = JSON.stringify(result.requests);
      assert.ok(requestText.includes('You are the Positive Debate Agent'), 'Positive role prompt should reach a model request');
      assert.ok(requestText.includes(branchId), 'Positive role prompt request should carry the branch id');
      const state = service.getState(branchId);
      assert.ok(state, 'active branch should be registered');
      assert.equal(state.status, 'pending:Positive');
      assert.equal(state.pendingRole, 'Positive');
      assert.equal(state.round, 1);
      assert.equal(state.roles.Positive.agentId, payload.agentId);
      assert.equal(state.roles.Positive.sessionId, payload.roleSessionId);
      assert.ok(service.listSessionCases(payload.sessionId).some((entry) => entry.branchId === branchId));
      const canceled = await executeToolOk(ctx, { action: 'cancel', branchId });
      assert.equal(canceled.accepted, true);
      assert.equal(canceled.canceled, true);
      assert.equal(service.getState(branchId), null);
      assert.equal(service.listSessionCases(payload.sessionId).length, 0);
      activeBranchIds.splice(activeBranchIds.indexOf(branchId), 1);
    } else {
      assert.equal(payload.accepted, true);
      assert.equal(payload.branch, 'aggregated');
      assert.equal(payload.debateEnabled, false);
      assert.equal(payload.hasConsensus, false);
      assert.equal(payload.decision, null);
      assert.equal(payload.branchId, null);
      assert.deepEqual([...payload.debateRounds], []);
      assert.equal(payload.independentResults.length, NON_SAME_RESULTS.length);
      assert.equal(payload.scheduledRole, undefined);
      assert.equal(service.listSessionCases(payload.sessionId).length, 0);
      assert.ok(!host.deliveries.slice(deliveryStart).some((record) => deliveryHasAll(record, ['You are the Positive Debate Agent'])), 'disabled debate must not deliver Positive prompt');
      assert.ok(!JSON.stringify(result.requests).includes('You are the Positive Debate Agent'), 'disabled debate must not schedule Positive');
    }
  } finally {
    host.dispose();
  }
}

async function integrationConsensus(ctx, assert, service, runTask, uid, enabled) {
  const caseId = 'integration-consensus-' + uid;
  const host = observeHost(ctx);
  const deliveryStart = host.deliveries.length;
  try {
    const result = await runTask({
      prompt: '使用 medIndependentDebate 对同一合成病例的一致独立判定执行 evaluate，并确认直接汇总结果。',
      responses: [
        {
          tool: 'medIndependentDebate',
          arguments: {
            action: 'evaluate',
            sessionId: 'integration-consensus-session-' + uid,
            caseId,
            independentResults: SAME_RESULTS
          }
        },
        '完成'
      ]
    });
    assert.ok(Array.isArray(result.requests), 'requests array expected');
    assert.ok(result.requests.length >= 2, 'model should be requested more than once');
    assert.ok(isNonEmptyString(result.initialMessageId), 'initialMessageId should be present');
    const { args, payload } = extractToolInteraction(result, assert);
    assert.equal(args.action, 'evaluate');
    assert.equal(args.caseId, caseId);
    assert.equal(payload.accepted, true);
    assert.equal(payload.branch, 'aggregated');
    assert.equal(payload.debateEnabled, enabled);
    assert.equal(payload.hasConsensus, true);
    assert.equal(payload.decision, 'mood disorder');
    assert.equal(payload.branchId, null);
    assert.deepEqual([...payload.debateRounds], []);
    assert.equal(payload.independentResults.length, SAME_RESULTS.length);
    assert.equal(payload.scheduledRole, undefined);
    assert.equal(service.listSessionCases(payload.sessionId).length, 0);
    assert.ok(!host.deliveries.slice(deliveryStart).some((record) => deliveryHasAll(record, ['You are the Positive Debate Agent'])), 'consensus must not deliver Positive prompt');
    assert.ok(!JSON.stringify(result.requests).includes('You are the Positive Debate Agent'), 'consensus must not schedule Positive');
  } finally {
    host.dispose();
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('medIndependentDebateService');
    assert.ok(service, 'medIndependentDebateService should be registered');
    assert.equal(typeof service.isEnabled, 'function');
    assert.equal(typeof service.getState, 'function');
    assert.equal(typeof service.listSessionCases, 'function');
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions should be an array');
    assert.ok(defs.some((def) => def.name === 'medIndependentDebate'), 'medIndependentDebate tool should be registered');
    const enabled = service.isEnabled();
    assert.equal(typeof enabled, 'boolean');
    const uid = globalThis.crypto.randomUUID();
    if (enabled) {
      await runtimeCheckEnabled(ctx, assert, service, uid);
    } else {
      await runtimeCheckDisabled(ctx, assert, service, uid);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('medIndependentDebateService');
    assert.ok(service, 'medIndependentDebateService should be registered');
    const enabled = service.isEnabled();
    assert.equal(typeof enabled, 'boolean');
    const uid = globalThis.crypto.randomUUID();
    const activeBranchIds = [];
    try {
      await integrationDebate(ctx, assert, service, runTask, uid, enabled, activeBranchIds);
      await integrationConsensus(ctx, assert, service, runTask, uid, enabled);
    } finally {
      for (const id of activeBranchIds) {
        if (service.getState(id)) {
          try { await executeToolOk(ctx, { action: 'cancel', branchId: id }); } catch {}
        }
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
