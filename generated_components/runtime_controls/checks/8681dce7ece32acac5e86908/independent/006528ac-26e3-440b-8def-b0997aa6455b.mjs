function collectText(value, visited = new Set(), depth = 0) {
  if (value === null || value === undefined || depth > 10) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'object') return '';
  if (visited.has(value)) return '';
  visited.add(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      const piece = collectText(item, visited, depth + 1);
      if (piece !== '') parts.push(piece);
    }
    return parts.join('\n');
  }
  const parts = [];
  for (const key of Object.keys(value)) {
    if (key === 'tools') continue;
    const piece = collectText(value[key], visited, depth + 1);
    if (piece !== '') parts.push(piece);
  }
  return parts.join('\n');
}

function sessionIdFromAgent(agent) {
  if (agent === null || agent === undefined) return null;
  const candidates = [];
  if (typeof agent === 'string') candidates.push(agent);
  if (typeof agent === 'object') {
    candidates.push(agent.sessionId);
    if (agent.session) {
      if (typeof agent.session === 'string') candidates.push(agent.session);
      else candidates.push(agent.session.id, agent.session.sessionId);
    }
    if (agent.agent) {
      candidates.push(agent.agent.sessionId);
      if (agent.agent.session) {
        if (typeof agent.agent.session === 'string') candidates.push(agent.agent.session);
        else candidates.push(agent.agent.session.id, agent.agent.session.sessionId);
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && String(candidate) !== '') return String(candidate);
  }
  return null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = ctx.reflect.get('evidxTrajectoryMemory');
  assert.ok(
    service && typeof service.ingest === 'function' && typeof service.snapshot === 'function' && typeof service.reset === 'function',
    'evidxTrajectoryMemory service is not provided'
  );

  const uid = globalThis.crypto.randomUUID();
  const initial = 'RT_INPUT_' + uid;
  const actionName = 'rt_tool_' + uid;
  const observation = 'RT_OBS_' + uid;
  const feedback = 'RT_FEEDBACK_' + uid;
  const callId1 = 'rt-call-' + uid;
  const callId2 = 'rt-fin-' + uid;
  const otherSid = 'rt-other-' + uid;
  const otherInitial = 'RT_OTHER_INPUT_' + uid;

  try {
    service.reset();
    service.reset(otherSid);

    const emptySnap = service.snapshot();
    assert.equal(emptySnap.initial, null);
    assert.equal(emptySnap.steps.length, 0);
    assert.equal(emptySnap.pending.length, 0);

    const before = await ctx.systemPrompt.assemble({});
    assert.equal(collectText(before).includes(initial), false, 'baseline prompt should not contain the trajectory');

    service.ingest(undefined, { type: 'turn/start', data: { turn: uid } });
    service.ingest(undefined, { type: 'tool/call', data: { callId: 'rt-empty-' + uid } });
    assert.equal(service.snapshot().initial, null);
    assert.equal(service.snapshot().pending.length, 0);
    assert.equal(service.snapshot().steps.length, 0);

    service.ingest(undefined, { type: 'user/message', data: { content: initial } });
    service.ingest(undefined, { type: 'tool/call', data: { callId: callId1, name: actionName, arguments: { probe: uid } } });
    service.ingest(undefined, { type: 'tool/result', data: { callId: callId1, result: { observation: observation } } });

    const afterStep = await ctx.systemPrompt.assemble({});
    const text1 = collectText(afterStep);
    assert.equal(text1.includes('【evidxTrajectory 累计轨迹】'), true, 'assembled prompt should contain the trajectory section');
    assert.ok(text1.includes(initial), 'assembled prompt should contain initial input x0');
    assert.ok(text1.includes(actionName), 'assembled prompt should contain the recorded action');
    assert.ok(text1.includes(observation), 'assembled prompt should contain the recorded observation');
    assert.ok(text1.includes('轨迹步骤 1:'), 'assembled prompt should contain one trajectory step');

    const snap1 = service.snapshot();
    assert.equal(snap1.initial, initial);
    assert.equal(snap1.steps.length, 1);
    assert.equal(snap1.pending.length, 0);
    assert.equal(snap1.steps[0].action.name, actionName);
    assert.equal(snap1.steps[0].observation.observation, observation);

    service.ingest(undefined, { type: 'tool/call', data: { callId: callId2, name: 'finish', arguments: {} } });
    service.ingest(undefined, { type: 'tool/result', data: { callId: callId2, result: feedback } });

    const afterFeedback = await ctx.systemPrompt.assemble({});
    const text2 = collectText(afterFeedback);
    assert.ok(text2.includes(initial));
    assert.ok(text2.includes(actionName));
    assert.ok(text2.includes(observation));
    assert.ok(text2.includes(feedback), 'feedback written to observation position should be reinjected');
    assert.ok(text2.includes('轨迹步骤 2:'));
    assert.equal(service.snapshot().steps.length, 2);

    service.ingest(otherSid, { type: 'user/message', data: { content: otherInitial } });
    assert.equal(service.snapshot(otherSid).initial, otherInitial);
    assert.equal(service.snapshot().initial, initial);
    assert.equal(collectText(await ctx.systemPrompt.assemble({})).includes(otherInitial), false);

    service.ingest(otherSid, { type: 'session/end' });
    assert.equal(service.snapshot(otherSid).initial, null);
    assert.equal(service.snapshot(otherSid).steps.length, 0);
    assert.equal(service.snapshot().steps.length, 2);
  } finally {
    service.reset();
    service.reset(otherSid);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = ctx.reflect.get('evidxTrajectoryMemory');
  assert.ok(
    service && typeof service.ingest === 'function' && typeof service.snapshot === 'function' && typeof service.reset === 'function',
    'evidxTrajectoryMemory service is not provided'
  );

  const uid = globalThis.crypto.randomUUID();
  const initial = 'INTG_INPUT_' + uid;
  const actionName = 'intg_tool_' + uid;
  const observation = 'INTG_OBS_' + uid;
  const callId = 'intg-call-' + uid;
  let resolvedSessionId = null;

  const seed = (agent) => {
    const sid = sessionIdFromAgent(agent);
    if (sid === null) return;
    resolvedSessionId = sid;
    service.reset(sid);
    service.ingest(sid, { type: 'user/message', data: { content: initial } });
    service.ingest(sid, { type: 'tool/call', data: { callId: callId, name: actionName, arguments: { probe: uid } } });
    service.ingest(sid, { type: 'tool/result', data: { callId: callId, result: { observation: observation } } });
  };

  try {
    const result = await runTask({
      prompt: initial,
      responses: ['收到并完成。'],
      before(agent) {
        seed(agent);
      },
      after(agent) {
        if (resolvedSessionId === null) resolvedSessionId = sessionIdFromAgent(agent);
      }
    });

    assert.ok(result, 'runTask should return a result');
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'expected at least one model request');

    const firstRequestText = collectText(result.requests[0]);
    assert.ok(firstRequestText.includes('【evidxTrajectory 累计轨迹】'), 'system prompt should include the trajectory section');
    assert.ok(firstRequestText.includes(initial), 'injected trajectory should include initial input x0');
    assert.ok(firstRequestText.includes(actionName), 'injected trajectory should include the prior action');
    assert.ok(firstRequestText.includes(observation), 'injected trajectory should include the prior observation');
  } finally {
    if (resolvedSessionId !== null) service.reset(resolvedSessionId);
    service.reset();
  }
}
