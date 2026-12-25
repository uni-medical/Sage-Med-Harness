export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const sessionId = `egip-ctx-runtime-${suffix}`;
  const callTool = async (toolName, args) => {
    const callId = `${toolName}-${Math.random().toString(36)}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, `missing result for ${toolName}`);
    return hit.result;
  };

  // Tool definitions must expose the EGIP context-memory tools.
  const defs = await ctx.tools.definitions();
  const names = defs.map((d) => d?.name ?? d?.function?.name);
  assert.ok(names.includes('egip_ctx_set_state'), 'egip_ctx_set_state defined');
  assert.ok(names.includes('egip_ctx_record_event'), 'egip_ctx_record_event defined');
  assert.ok(names.includes('egip_ctx_render'), 'egip_ctx_render defined');

  const created = await ctx.agents.create({ sessionId });
  try {
    // Normal path: configure s0, candidate labels K, catalog/menu and threshold.
    const setRes = await callTool('egip_ctx_set_state', {
      s0: `RT-OBJ-${suffix} evaluate 58-year-old with dyspnea.`,
      K: [`RT-CAND-${suffix}-PNEUMONIA`],
      catalog: [{ id: 'RT_CBC', name: 'Blood count' }, { id: 'RT_CT', name: 'Chest CT' }],
      menu: [{ id: 'RT_CBC', name: 'Blood count' }, { id: 'RT_CT', name: 'Chest CT' }],
      terminalAfter: 2
    });
    assert.equal(setRes.isError, false, setRes.error?.message);
    const setVal = setRes.value;
    assert.equal(setVal.ok, true, 'set_state ok');
    assert.equal(setVal.historyLength, 0, 'no history yet');
    assert.equal(setVal.terminalReady, false, 'terminal not ready before threshold');

    // Rendered context exposes s0 and marks K as hypothesis, never unrequested results.
    const ctxText = setVal.contextText;
    assert.ok(ctxText.includes(`RT-OBJ-${suffix}`), 's0 visible in R view');
    assert.ok(ctxText.includes('[HYPOTHESIS_NOT_OBSERVATION]'), 'candidate K marked hypothesis');
    assert.ok(!ctxText.includes('HEPATIC-UNREQ'), 'no unrequested measurement value');

    // Record an acquisition round: patient answer + measurement with metadata.
    const ev1 = await callTool('egip_ctx_record_event', {
      actor: 'patientsimulator',
      kind: 'answer',
      text: 'yes dry cough for 3 days',
      context: 'do you have cough?',
      source: 'dialog'
    });
    assert.equal(ev1.isError, false, ev1.error?.message);
    assert.equal(ev1.value.rejicted, false, 'patient answer not rejected');

    const ev2 = await callTool('egip_ctx_record_event', {
      actor: 'measurement',
      kind: 'measurement',
      requestId: 'RT_CBC',
      text: 'WBC 13.1',
      source: 'record:RT_CBC',
      availability: 'available',
      context: 'RT_CBC order'
    });
    assert.equal(ev2.isError, false, ev2.error?.message);
    assert.equal(ev2.value.terminalReady, true, 'terminal reached after threshold');
    assert.ok(ev2.value.terminalText.includes('[Patient]'), 'patient observation present');
    assert.ok(ev2.value.terminalText.includes('[Measurement]'), 'measurement observation present');
    assert.ok(ev2.value.terminalText.includes('source=record:RT_CBC'), 'source metadata retained');
    assert.ok(ev2.value.terminalText.includes('unknown or unavailable results must not be treated as normal findings'), 'terminal instruction present');

    // Boundary/rejection path: invalid request against catalog yields interface feedback, not observation.
    const evBad = await callTool('egip_ctx_record_event', {
      actor: 'measurement',
      kind: 'measurement',
      requestId: 'RT_UNKNOWN_TEST',
      text: 'should not appear',
      availability: 'unknown',
      source: 'record'
    });
    assert.equal(evBad.isError, false, evBad.error?.message);
    assert.equal(evBad.value.rejicted, true, 'unknown measurement rejected');

    // Render reflects final observation-only view.
    const renderRes = await callTool('egip_ctx_render', {});
    assert.equal(renderRes.isError, false, renderRes.error?.message);
    const rv = renderRes.value;
    assert.equal(rv.ok, true, 'render ok');
    assert.equal(rv.terminalReady, true, 'render reports terminal ready');
    assert.ok(rv.observationCount >= 2, 'observations extracted');
    assert.ok(rv.excludedEventCount >= 1, 'rejected/doctor events excluded from observations');
    assert.ok(!rv.terminalText.includes('Doctor/'), 'doctor events excluded from terminal observations');
  } finally {
    try { await ctx.agents.release?.(created.agent); } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const task = await runTask({
    prompt: `Context memory acquisition task ${suffix}`,
    responses: [
      {
        tool: 'egip_ctx_set_state',
        arguments: {
          s0: `INT-OBJ-${suffix} evaluate chest pain.`,
          K: [`INT-CAND-${suffix}`],
          catalog: [{ id: 'INT_CBC', name: 'Blood count' }],
          menu: [{ id: 'INT_CBC', name: 'Blood count' }],
          terminalAfter: 1
        }
      },
      {
        tool: 'egip_ctx_record_event',
        arguments: {
          actor: 'measurement',
          kind: 'measurement',
          requestId: 'INT_CBC',
          text: 'WBC 12.2',
          source: 'record:INT_CBC',
          availability: 'available'
        }
      },
      'done'
    ]
  });

  assert.ok(task.requests.length >= 2, 'at least two requests in integration turn');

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

  const call1 = task.events.find((e) => e.type === 'tool/call' && e.data.name === 'egip_ctx_set_state');
  assert.ok(call1?.data?.callId, 'set_state tool call present');
  const msg1 = task.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call1.data.callId)?.data?.message;
  assert.ok(msg1, 'set_state tool result present');
  assert.notEqual(msg1.isError, true, 'set_state not protocol error');
  const p1 = unwrap(msg1.content);
  assert.equal(p1.ok, true, 'set_state ok');

  const call2 = task.events.find((e) => e.type === 'tool/call' && e.data.name === 'egip_ctx_record_event');
  assert.ok(call2?.data?.callId, 'record_event tool call present');
  const msg2 = task.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId)?.data?.message;
  assert.ok(msg2, 'record_event tool result present');
  assert.notEqual(msg2.isError, true, 'record_event not protocol error');
  const p2 = unwrap(msg2.content);
  assert.equal(p2.ok, true, 'record_event ok');
  assert.equal(p2.terminalReady, true, 'terminal ready after threshold');
  assert.ok(p2.terminalText.includes('[Measurement]'), 'measurement observation retained');
  assert.ok(p2.terminalText.includes('unknown or unavailable results must not be treated as normal findings'), 'terminal instruction retained');
  assert.ok(p2.terminalText.includes(`INT-OBJ-${suffix}`), 's0 retained in terminal interface');
}
