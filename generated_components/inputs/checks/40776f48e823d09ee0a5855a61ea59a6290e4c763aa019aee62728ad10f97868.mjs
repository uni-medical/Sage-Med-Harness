// Independent acceptance checks for the CASCADE context-memory plugin (role=contextMemory).
// Pure ESM module: no imports.

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    // ---- Host tool surface: at least one real tool from this plugin must be registered ----
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    const names = defs.map((d) => d?.name ?? d?.function?.name).filter((n) => typeof n === 'string');
    const memoryTools = names.filter((n) => /pitfall|pitfall|recordDecision|registerLayer|setSpec|invalidate|invaldate/i.test(n));
    assert.ok(memoryTools.length > 0, 'expected context-memory tools to be registered, got: ' + names.join(', '));

    // Pick a real registered tool name that records a pitfall (must exist per spec).
    const pitfallTool = names.find((n) => /recordPitfall$/i.test(n)) || names.find((n) => /pitfall/i.test(n));
    assert.ok(pitfallTool, 'a pitfall recording tool must be registered');

    const suffix = 'rt-' + (ctx.session?.id ?? 'local') + '-' + Math.floor(Math.abs(Math.sin(Date.now() * 1e-6)) * 1e9);

    // ---- Positive path: record a pitfall via real host tool execution ----
    const callId = 'call-' + suffix;
    const args = {
      id: 'pitfall-' + suffix,
      title: 'Runtime detected pitfall ' + suffix,
      description: 'inherited from persistent memory, not prompted by a human',
      layer: 5,
      severity: 5,
    };
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: pitfallTool, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute must return batch.results array');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'batch must contain result for callId ' + callId);
    const item = hit.result;
    assert.ok(item, 'tool result envelope must exist');
    assert.equal(item.isError, false, item.error?.message ?? 'tool returned protocol error');
    const value = item.value;
    assert.ok(value && (value.added === true || value.stored === true || value.recorded === true || value.ok === true),
      'recording a pitfall should succeed: ' + JSON.stringify(value));

    // ---- Effect on assembled system prompt: the new pitfall must surface ----
    const assembled = await ctx.systemPrompt.assemble({ sessionId: suffix });
    const blob = typeof assembled === 'string' ? assembled : JSON.stringify(assembled);
    assert.ok(blob.includes(args.id) || blob.includes(args.title),
      'persistent dynamic memory must surface in assembled system prompt');

    // ---- Boundary / rejection path: invalid severity (must be 1..5) must be rejected ----
    const badCallId = 'call-bad-' + suffix;
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badCallId,
        name: pitfallTool,
        arguments: JSON.stringify({ id: 'bad-' + suffix, title: 'bad', severity: 9 }),
      }],
      signal: new AbortController().signal,
    });
    assert.ok(badBatch && Array.isArray(badBatch.results));
    const badHit = badBatch.results.find((r) => r.callId === badCallId);
    assert.ok(badHit, 'bad-call result must be present');
    const badItem = badHit.result;
    if (badItem.isError === true) {
      // Schema-level or validation rejection is an acceptable boundary behaviour.
      assert.ok(badItem.error, 'rejected call must expose an error');
    } else {
      // Business-level rejection is also acceptable; it must NOT claim success.
      const badVal = badItem.value;
      assert.ok(badVal && (badVal.ok === false || badVal.added === false || badVal.error),
        'severity=9 must be rejected, got: ' + JSON.stringify(badVal));
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    // ---- Step 1: one real agent turn that exercises the context-memory tool ----
    const defs = ctx.tools.definitions();
    const names = defs.map((d) => d?.name ?? d?.function?.name).filter((n) => typeof n === 'string');
    const pitfallTool = names.find((n) => /recordPitfall$/i.test(n)) || names.find((n) => /pitfall/i.test(n));
    assert.ok(pitfallTool, 'a pitfall recording tool must be registered for the integration turn');

    const suffix = 'int-' + Math.floor(Math.abs(Math.sin(Date.now() * 1e-6)) * 1e9);
    const toolArgs = {
      id: 'layer5-' + suffix,
      title: 'Comment header corruption ' + suffix,
      description: 'inherited from persistent memory, not prompted by a human',
      layer: 5,
      severity: 5,
    };

    const result = await runTask({
      prompt: 'Record the detected layer-5 pitfall into CASCADE persistent memory, then confirm completion.',
      responses: [
        { tool: pitfallTool, arguments: toolArgs },
        'Pitfall recorded; proceeding.',
      ],
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
    assert.ok(result.requests.length >= 2, 'a tool-calling agent turn must have >= 2 requests');

    // ---- Tightly correlate tool/call by callId -> tool/result by toolCallId ----
    const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === pitfallTool);
    assert.ok(call?.data?.callId, 'must observe a tool/call event for ' + pitfallTool);
    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
    )?.data?.message;
    assert.ok(message, 'must observe a tool/result matching callId ' + call.data.callId);
    assert.notEqual(message.isError, true);
    const payload = wraw(message.content);
    assert.ok(payload && (payload.added === true || payload.ok === true || payload.recorded === true || payload.stored === true),
      'persistent memory must record the pitfall: ' + JSON.stringify(payload));

    // ---- Step 2: subsequent turn must see the recorded pitfall injected into its prompt ----
    const followup = await runTask({
      prompt: 'Start the next layer and run known pitfall checks before analysis.',
      responses: ['Understood; continuing.'],
    });
    assert.ok(followup && Array.isArray(followup.requests));
    assert.ok(followup.requests.length >= 1, 'follow-up turn must produce at least one request');
    const firstReq = followup.requests[0];
    const promptText = JSON.stringify(firstReq?.messages ?? firstReq ?? '');
    assert.ok(promptText.includes(toolArgs.id) || promptText.includes(toolArgs.title),
      'the recorded pitfall must be re-injected into the subsequent sub-agent prompt');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function wraw(raw) {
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
