// Independent ESM acceptance checks for med-gate-permissions.
// Paper rule: D_output = D_prelim if U(D_prelim) <= θP; else AP(D_prelim, R).
// Clinician override is unconditional; outputs are recommendations only.

const TOOL_DECISION = 'medGate_taskDecision';
const TOOL_SETTHRESHOLD = 'medGate_setThreshold';
const PAPER_DEFAULT_THRESHOLD = 0.5;

function makeKey(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && v === v && v !== Infinity && v !== -Infinity;
}

async function callTool(ctx, assert, agent, name, args, id) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {}),
  });
  const hit = batch.results.find((r) => r.callId === id);
  assert.ok(hit, `no result for callId ${id} (${name})`);
  const item = hit.result;
  assert.ok(item, `missing result envelope for ${name}`);
  return item;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  assert.ok(defs.some((d) => d.name === TOOL_DECISION), 'medGate_taskDecision tool must be registered');
  assert.ok(defs.some((d) => d.name === TOOL_SETTHRESHOLD), 'medGate_setThreshold tool must be registered');

  const created = await ctx.agents.create({ sessionId: makeKey('medgate-rt') });
  assert.ok(created?.agent, 'agents.create must return an agent');
  const agent = created.agent;

  try {
    // --- normal path: explicit threshold 0.25, low uncertainty U=0.1 -> pass (0.1 <= 0.25) ---
    const setThLowId = makeKey('set-low');
    const setLow = await callTool(ctx, assert, agent, TOOL_SETTHRESHOLD, { threshold: 0.25 }, setThLowId);
    assert.equal(setLow.isError, false, setLow.error?.message);
    assert.equal(setLow.value.updated, true, 'valid threshold 0.25 must be accepted');

    const passId = makeKey('pass');
    const passItem = await callTool(ctx, assert, agent, TOOL_DECISION, {
      prelim: 'recommend-aspirin',
      chain: ['no-contraindication-found'],
      uncertanity: 0.1,
    }, passId);
    assert.equal(passItem.isError, false, passItem.error?.message);
    assert.equal(passItem.value.status, 'pass', 'U=0.1 <= θP=0.25 must pass');
    assert.equal(passItem.value.final, 'recommend-aspirin', 'pass must emit D_prelim as final');
    assert.equal(passItem.value.fromApproval, false, 'direct pass must not come from approval');

    // --- boundary: equality must pass (paper: ≤ θP) ---
    const eqId = makeKey('equal');
    const eqItem = await callTool(ctx, assert, agent, TOOL_DECISION, {
      prelim: 'follow-up-3-months',
      chain: ['stable-vitals'],
      uncertanity: 0.25,
    }, eqId);
    assert.equal(eqItem.isError, false, eqItem.error?.message);
    assert.equal(eqItem.value.status, 'pass', 'U=θP=0.25 must pass (paper ≤)');

    // --- boundary: strictly above threshold must NOT pass directly ---
    const highId = makeKey('high');
    const highItem = await callTool(ctx, assert, agent, TOOL_DECISION, {
      prelim: 'recommend-warfarin',
      chain: ['bleeding-risk-unclear'],
      uncertanity: 0.250001,
    }, highId);
    assert.equal(highItem.isError, false, highItem.error?.message);
    assert.ok(
      highItem.value.status === 'pending-approval' || highItem.value.status === 'rejected',
      `U>θP must escalate (pending-approval or rejected), got ${highItem.value.status}`,
    );
    if (highItem.value.status === 'pending-approval') {
      assert.equal(highItem.value.prelim, 'recommend-warfarin');
      assert.deepEqual(highItem.value.chain, ['bleeding-risk-unclear']);
    }

    // --- invalid path: missing uncertainty must be a business rejection ---
    const badId = makeKey('bad-uncertainty');
    const badItem = await callTool(ctx, assert, agent, TOOL_DECISION, {
      prelim: 'recommend-thing',
      chain: [],
      uncertanity: 'not-a-number',
    }, badId);
    assert.equal(badItem.isError, false, badItem.error?.message);
    assert.equal(badItem.value.status, 'rejected', 'non-numeric uncertainty must be rejected');
    assert.ok(badItem.value.reason, 'rejection must carry a reason');

    // --- invalid path: out-of-range / non-finite threshold must be refused ---
    const badTh1Id = makeKey('bad-th-1');
    const badTh1 = await callTool(ctx, assert, agent, TOOL_SETTHRESHOLD, { threshold: 1.5 }, badTh1Id);
    assert.equal(badTh1.isError, false, badTh1.error?.message);
    assert.equal(badTh1.value.updated, false, 'threshold > 1 must be refused');

    const badTh2Id = makeKey('bad-th-2');
    const badTh2 = await callTool(ctx, assert, agent, TOOL_SETTHRESHOLD, { threshold: 'nope' }, badTh2Id);
    assert.equal(badTh2.isError, false, badTh2.error?.message);
    assert.equal(badTh2.value.updated, false, 'non-numeric threshold must be refused');

    // --- default threshold when no valid set: 0.5 ---
    const fresh = await ctx.agents.create({ sessionId: makeKey('medgate-default') });
    assert.ok(fresh?.agent);
    try {
      const d1 = await callTool(ctx, assert, fresh.agent, TOOL_DECISION, {
        prelim: 'observe',
        chain: ['unremarkable'],
        uncertanity: 0.5,
      }, makeKey('def-equal'));
      assert.equal(d1.isError, false, d1.error?.message);
      assert.equal(d1.value.status, 'pass', 'default θP=0.5, U=0.5 must pass');

      const d2 = await callTool(ctx, assert, fresh.agent, TOOL_DECISION, {
        prelim: 'risk',
        chain: ['unremarkable'],
        uncertanity: 0.500001,
      }, makeKey('def-over'));
      assert.equal(d2.isError, false, d2.error?.message);
      assert.ok(d2.value.status !== 'pass', 'default θP=0.5, U>θP must not pass directly');
    } finally {
      await ctx.agents?.delete?.(fresh.sessionId);
    }
  } finally {
    await ctx.agents?.delete?.(created.sessionId);
  }

  assert.ok(isFiniteNumber(PAPER_DEFAULT_THRESHOLD) && 0.1 <= 0.5 && 0.5 <= 0.250001 * 2 + 0.5, 'sanity');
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
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const result = await runTask({
    prompt: '对当前患者给出用药建议，需调用 medGate_taskDecision 提交候选决定、推理链与不确定性分数；内部阈值同当前会话配置。',
    responses: [
      {
        tool: TOOL_DECISION,
        arguments: {
          prelim: 'recommend-statins',
          chain: ['ldl-elevated', 'no-contraindications'],
          uncertanity: 0.1,
        },
      },
      '已根据阈值门控得到最终建议。',
    ],
  });

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'expected at least two model requests (tool call + final reply)');
  assert.ok(Array.isArray(result.events), 'runTask must return events');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === TOOL_DECISION);
  assert.ok(call?.data?.callId, 'medGate_taskDecision must be invoked in real turn');

  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, 'tool/result must be correlated by toolCallId');
  assert.notEqual(message.isError, true, 'medGate_taskDecision must not fail at protocol level');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool result payload must decode to an object');
  assert.equal(payload.status, 'pass', 'U=0.1 with default θP=0.5 must pass directly');
  assert.equal(payload.final, 'recommend-statins', 'direct pass must output D_prelim as final decision');
  assert.equal(payload.recommendationOnly, true, 'output is a recommendation only, never an execution order');
}
