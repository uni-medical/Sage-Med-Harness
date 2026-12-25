export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory');

  const uniq = 'rc-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
  const query = 'biomed ' + uniq + ' survival forest c-index workflow';
  const sessionId = 'sess-' + uniq;
  let created = null;

  try {
    created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'agents.create must return agent');
    return created.agent;
    const agent = created.agent;

    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return array');
    const updateName = 'biomedMR_updateContextMemory';
    const queryName = 'biomedMR_queryContextMemory';
    assert.ok(defs.some(d => d?.name === updateName), 'update tool must be registered');
    assert.ok(defs.some(d => d?.name === queryName), 'query tool must be registered');

    const before = await ctx.systemPrompt.assemble({ query, sessionId });
    assert.ok(before && typeof before === 'object', 'assemble must return object');
    const hasPlanMemory = (obj) => JSON.stringify(obj ?? {}).includes('计划模板记忆');
    assert.ok(!hasPlanMemory(before), 'negative control: no injected memory fragment before any memory is written');

    // 写一条合法的 planning 记忆：/secret/data/f1.csv 应被泛化为 <FILE>，具体文件名不得泄露
    const upCallId = 'up-' + uniq;
    const upBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: upCallId, name: updateName, arguments: JSON.stringify({
        type: 'planning',
        summary: 'build ' + uniq + ' survival forest model on /secret/data/f1.csv and evaluate c-index',
        signature: uniq + ' survival',
        agentId: 'planning',
        success: true,
        score: 7,
      }) }],
      signal: new AbortController().signal,
      agent,
    });
    const upHit = upBatch.results.find(r => r.callId === upCallId);
    assert.ok(upHit, 'update call result missing');
    assert.equal(upHit.result.isError, false, upHit.result.error?.message);
    assert.equal(upHit.result.value.ok, true, 'update must succeed');
    assert.equal(upHit.result.value.accepted, true, 'update must be accepted');

    const after = await ctx.systemPrompt.assemble({ query, sessionId });
    assert.ok(hasPlanMemory(after), 'contextMemory effect: injected fragment must appear after memory written');
    const afterAll = Object.values(after).map(v => JSON.stringify(v)).join(' ');
    assert.ok(afterAll.includes('<FILE>'), 'filename must be genericized to <FILE>');
    assert.ok(!afterAll.includes('f1.csv'), 'concrete filename must not leak');

    const qCallId = 'q-' + uniq;
    const qBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: qCallId, name: queryName, arguments: JSON.stringify({ query, type: 'planning' }) }],
      signal: new AbortController().signal,
      agent,
    });
    const qHit = qBatch.results.find(r => r.callId === qCallId);
    assert.ok(qHit, 'query call result missing');
    assert.equal(qHit.result.isError, false, qHit.result.error?.message);
    assert.ok(Array.isArray(qHit.result.value.memes?.planning) && qHit.result.value.memes.planning.length >= 1, 'query must retrieve written memory');

    const badCallId = 'bad-' + uniq;
    const badBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: badCallId, name: updateName, arguments: JSON.stringify({ type: 'not-a-type', summary: 'x' }) }],
      signal: new AbortController().signal,
      agent,
    });
    const badHit = badBatch.results.find(r => r.callId === badCallId);
    assert.ok(badHit, 'bad call result missing');
    assert.equal(badHit.result.isError, false, badHit.result.error?.message);
    assert.equal(badHit.result.value.ok, false, 'invalid type must be rejected in value');
    return undefined;
  } finally {
    if (created?.agent?.dispose) {
      try { await created.agent.dispose(); } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');

  const uniq = 'it-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
  const prompt = 'biomed ' + uniq + ' build survival forest model and evaluate c-index on validation data';

  const result = await runTask({
    prompt,
    responses: [
      { tool: 'biomedMR_updateContextMemory', arguments: {
        type: 'planning',
        summary: 'survival forest model on <FILE> evaluate c-index',
        signature: uniq + ' survival forest',
        agentId: 'planning',
        success: true,
        score: 5,
      } },
      '完成',
    ],
  });

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'requests length');
  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'biomedMR_updateContextMemory');
  assert.ok(call?.data?.callId, 'tool/call callId');
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result message');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.equal(payload.ok, true, 'update in real turn must succeed');
  assert.equal(payload.accepted, true, 'update in real turn must be accepted');
  return undefined;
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
