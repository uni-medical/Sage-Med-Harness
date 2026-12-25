export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = globalThis.crypto.randomUUID();
  const agents = [
    `ag-${tag}-1`,
    `ag-${tag}-2`,
    `ag-${tag}-3`,
    `ag-${tag}-4`,
    `ag-${tag}-5`
  ];
  const focus = agents[2];
  const peerTexts = {
    [agents[0]]: `peer-${tag}-1`,
    [agents[1]]: `peer-${tag}-2`,
    [agents[2]]: `peer-self-${tag}-3`,
    [agents[3]]: `peer-${tag}-4`,
    [agents[4]]: `peer-${tag}-5`
  };
  const priorEntries = agents.map(agentId => ({ agentId, text: peerTexts[agentId] }));
  const toolName = 'topoVisConfigure';

  const collectStrings = (value, seen, out) => {
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectStrings(item, seen, out);
      return;
    }
    if (value && typeof value === 'object') {
      if (seen.has(value)) return;
      seen.add(value);
      for (const key of Object.keys(value)) {
        if (key === 'execute') continue;
        collectStrings(value[key], seen, out);
      }
    }
  };

  const invoke = async args => {
    const callId = `topoVis-${tag}-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'topology visibility tool result missing');
    const item = hit.result;
    assert.ok(item, 'tool result envelope missing');
    return item;
  };

  const configure = async args => {
    const item = await invoke(args);
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true, JSON.stringify(item.value));
    return item.value;
  };

  const assembleText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const out = [];
    collectStrings(assembled, new Set(), out);
    return out.join('\n');
  };

  try {
    await configure({ reset: true });
    await configure({
      caseId: `case-${tag}`,
      agentId: focus,
      topology: 'Layers',
      agents,
      round: 'r1',
      priorRound: 'r0',
      priorEntries
    });

    const positiveText = await assembleText();
    assert.ok(
      positiveText.includes(`${agents[1]}: ${peerTexts[agents[1]]}`),
      'predecessor peer output was not injected for Layers r1'
    );
    assert.ok(
      !positiveText.includes(`${agents[0]}: ${peerTexts[agents[0]]}`),
      'non-visible first agent output leaked for Layers r1'
    );
    assert.ok(
      !positiveText.includes(`${agents[3]}: ${peerTexts[agents[3]]}`),
      'non-visible fourth agent output leaked for Layers r1'
    );
    assert.ok(
      !positiveText.includes(`${agents[4]}: ${peerTexts[agents[4]]}`),
      'non-visible fifth agent output leaked for Layers r1'
    );
    assert.ok(
      !positiveText.includes(`${focus}: ${peerTexts[focus]}`),
      'focus agent output leaked as peer output'
    );

    await configure({ reset: true });
    await configure({
      caseId: `case-${tag}`,
      agentId: focus,
      agents,
      round: 'r1',
      priorRound: 'r0',
      priorEntries
    });
    const noTopologyText = await assembleText();
    assert.ok(
      !noTopologyText.includes(`${agents[1]}: ${peerTexts[agents[1]]}`),
      'peer output injected while topology filtering is disabled'
    );

    const invalidItem = await invoke({ agents: [agents[0], agents[0]] });
    assert.equal(invalidItem.isError, false, invalidItem.error?.message);
    assert.equal(invalidItem.value.ok, false);
    assert.ok(
      typeof invalidItem.value.reason === 'string' && invalidItem.value.reason.length > 0,
      'invalid duplicate agents should be rejected with a reason'
    );
  } finally {
    try { await invoke({ reset: true }); } catch (error) {}
  }
}

function unwrap(raw) {
  if (Array.isArray(raw)) {
    for (const part of raw) {
      if (part && typeof part.text === 'string') {
        try { return JSON.parse(part.text); } catch (error) {}
      }
    }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch (error) {}
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (part && typeof part.text === 'string') {
        try { return JSON.parse(part.text); } catch (error) {}
      }
    }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = globalThis.crypto.randomUUID();
  const agents = [
    `int-${tag}-1`,
    `int-${tag}-2`,
    `int-${tag}-3`,
    `int-${tag}-4`,
    `int-${tag}-5`
  ];
  const focus = agents[2];
  const priorEntries = agents.map(agentId => ({
    agentId,
    text: `integration-peer-${tag}-${agentId}`
  }));
  const toolName = 'topoVisConfigure';

  const result = await runTask({
    prompt: '配置当前会话的上下文可见性拓扑并确认配置结果。',
    responses: [
      {
        tool: toolName,
        arguments: {
          caseId: `case-${tag}`,
          agentId: focus,
          topology: 'Layers',
          agents,
          round: 'r1',
          priorRound: 'r0',
          priorEntries
        }
      },
      '可见性拓扑配置已确认。'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(result.requests.length >= 2, 'expected at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask events missing');

  const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === toolName);
  assert.ok(call && call.data && call.data.callId, 'tool call event missing');

  const message = result.events.find(
    e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool result event missing matching callId');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'decoded tool payload missing');
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(payload.topology, 'Layers');
  assert.equal(payload.round, 'r1');
  assert.equal(payload.focusAgentId, focus);
  assert.ok(Array.isArray(payload.agents) && payload.agents.length === agents.length);
  assert.ok(Array.isArray(payload.roundsWithPrior) && payload.roundsWithPrior.includes('r0'));
}
