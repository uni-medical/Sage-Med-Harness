export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const demo = {
    input: `ctxmem-input-${nonce}`,
    output: `ctxmem-output-${nonce}`,
    plan: `CTXMEM_PLAN_${nonce}`,
    code: `CTXMEM_CODE_${nonce}`
  };

  const callTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'guardagentCtxMem', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((row) => row.callId === callId);
    assert.ok(hit, 'tool call result must exist');
    return hit.result;
  };

  let addedId = null;
  let currentSet = false;

  try {
    let item = await callTool({ action: 'removeDemo', id: `nonexistent-${nonce}` });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    assert.equal(item.value.removed, false);

    item = await callTool({
      action: 'addDemo',
      demo: { input: demo.input, output: demo.output, code: demo.code }
    });
    assert.equal(item.isError, true, 'missing plan should be rejected');
    assert.ok(item.error, 'invalid demo should carry an error');

    item = await callTool({ action: 'addDemo', demo });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    addedId = item.value.added.id;
    assert.ok(typeof addedId === 'string' && addedId.length > 0, 'demo id is required');

    const before = collectStringValues(await ctx.systemPrompt.assemble({})).join('\n');
    assert.ok(!before.includes('PD: ' + demo.plan), 'demo must not be injected before current input/output is set');

    item = await callTool({ action: 'setCurrent', input: demo.input, output: demo.output });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    currentSet = true;

    const active = collectStringValues(await ctx.systemPrompt.assemble({})).join('\n');
    // Target rule: retrieved PD enters the prompt; default includeCode=false omits CD.
    assert.ok(active.includes('guardagentCtxMem retrieved demonstrations'), 'memory section should be assembled');
    assert.ok(active.includes('PD: ' + demo.plan), 'selected demo plan should be injected');
    assert.ok(!active.includes('CD: ' + demo.code), 'code must be omitted by default');

    item = await callTool({ action: 'clearCurrent' });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    assert.equal(item.value.cleared, true);
    currentSet = false;

    const off = collectStringValues(await ctx.systemPrompt.assemble({})).join('\n');
    assert.ok(!off.includes('PD: ' + demo.plan), 'clearing current must remove injection');

    item = await callTool({ action: 'setCurrent', input: demo.input, output: demo.output });
    assert.equal(item.isError, false, item.error?.message);
    currentSet = true;

    item = await callTool({ action: 'removeDemo', id: addedId });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    assert.equal(item.value.removed, true);
    addedId = null;

    const removed = collectStringValues(await ctx.systemPrompt.assemble({})).join('\n');
    assert.ok(!removed.includes('PD: ' + demo.plan), 'removing demo must remove plan from prompt');
  } finally {
    if (addedId !== null) {
      try {
        await callTool({ action: 'removeDemo', id: addedId });
      } catch (error) {}
    }
    if (currentSet) {
      try {
        await callTool({ action: 'clearCurrent' });
      } catch (error) {}
    }
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

function collectStringValues(value, out = [], seen = new Set()) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out, seen);
    return out;
  }
  for (const key of Object.keys(value)) collectStringValues(value[key], out, seen);
  return out;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const input = `ctxmem-int-input-${nonce}`;
  const output = `ctxmem-int-output-${nonce}`;
  const plan = `CTXMEM_INT_PLAN_${nonce}`;
  const code = `CTXMEM_INT_CODE_${nonce}`;
  const demo = { input, output, plan, code };

  const callTool = async (args, agent) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'guardagentCtxMem', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    const hit = batch.results.find((row) => row.callId === callId);
    assert.ok(hit, 'tool call result must exist');
    return hit.result;
  };

  let addedId = null;
  let taskAgent = null;
  let currentSet = false;

  try {
    let item = await callTool({ action: 'addDemo', demo });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    addedId = item.value.added.id;
    assert.ok(typeof addedId === 'string' && addedId.length > 0, 'demo id is required');

    const result = await runTask({
      prompt: 'Check that GuardAgent context memory injects retrieved demonstrations.',
      responses: [
        { tool: 'guardagentCtxMem', arguments: { action: 'setCurrent', input, output } },
        'Completed context-memory verification.'
      ],
      before: (agent) => { taskAgent = agent; },
      after: (agent) => { taskAgent = agent; }
    });

    assert.ok(Array.isArray(result.requests), 'requests must be an array');
    assert.ok(result.requests.length >= 2, 'expected at least two requests');

    const call = result.events.find((e) => e.type === 'tool/call' && e.data?.name === 'guardagentCtxMem');
    assert.ok(call?.data?.callId, 'setCurrent tool call event is required');

    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'setCurrent tool result event is required');
    assert.notEqual(message.isError, true, 'setCurrent tool call must not be an error');

    const payload = unwrap(message.content);
    assert.equal(payload.ok, true);
    assert.ok(typeof payload.key === 'string' && payload.key.length > 0, 'setCurrent should resolve a run key');
    currentSet = true;

    // Later real request must contain the retrieved demonstration line from the injected section.
    const injected = result.requests.some((request) => {
      const text = collectStringValues(request).join('\n');
      return text.includes('guardagentCtxMem retrieved demonstrations') && text.includes('PD: ' + plan);
    });
    assert.ok(injected, 'a subsequent real request must contain the retrieved demo plan');
  } finally {
    if (addedId !== null) {
      try {
        await callTool({ action: 'removeDemo', id: addedId });
      } catch (error) {}
    }
    if (taskAgent && currentSet) {
      try {
        await callTool({ action: 'clearCurrent' }, taskAgent);
      } catch (error) {}
    }
  }
}
