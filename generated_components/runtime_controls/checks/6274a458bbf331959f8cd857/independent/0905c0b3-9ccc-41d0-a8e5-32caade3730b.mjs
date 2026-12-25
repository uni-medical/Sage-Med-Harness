export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const uid = 'hc-mem-' + globalThis.crypto.randomUUID({});

    // 1) host tool registration is present and named exactly as in index.mjs
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() returns array');
    const def = defs.find(d => d && d.name === 'hc_context_memory');
    assert.ok(def, 'hc_context_memory tool registered in host');

    // 2) create an isolated session (NOT used to pre-seed state — just a unique scope)
    const created = await ctx.agents.create({ sessionId: uid });
    assert.ok(created && created.agent, 'agent created');

    // 3) negative control: before any update the assembled prompt must NOT contain our fresh uid
    const baseline = await ctx.systemPrompt.assemble({});
    const baselineText = JSON.stringify(baseline.sections?.map?.(s => s.text) || []);
    assert.ok(!baselineText.includes('goal-' + uid), 'baseline prompt does not contain fresh goal');

    // 4) positive path: update goals/constraints/feedback via the tool with a valid schema object
    const callId = uid + '-upd';
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'hc_context_memory',
        arguments: JSON.stringify({
          action: 'update',
          goals: ['goal-' + uid],
          constraints: ['constraint-' + uid],
          feedback: ['feedback-' + uid],
        }),
      }],
      signal: new AbortController().signal,
      ...(created.agent ? { agent: created.agent } : {}),
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'tool result present');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message || 'tool error');
    const val = item.value;
    assert.equal(val.action, 'update');
    assert.ok(Array.isArray(val.memory.goals) && val.memory.goals.includes('goal-' + uid), 'goal stored in returned memory');
    assert.ok(Array.isArray(val.memory.constraints) && val.memory.constraints.includes('constraint-' + uid), 'constraint stored');
    assert.ok(Array.isArray(val.memory.feedback) && val.memory.feedback.includes('feedback-' + uid), 'feedback stored');

    // 5) dynamic section: after memory update, assembled prompt must reflect goal+feedback
    const after = await ctx.systemPrompt.assemble({});
    const afterText = JSON.stringify(after.sections?.map?.(s => s.text) || []);
    assert.ok(afterText.includes('goal-' + uid), 'goal appears after update in assembled prompt');
    assert.ok(afterText.includes('feedback-' + uid), 'feedback appears after update in assembled prompt');

    // 6) confirm path: confirm goals + constraints before advice
    const confirmId = uid + '-cfm';
    const confirmBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: confirmId, name: 'hc_context_memory',
        arguments: JSON.stringify({ action: 'confirm' }),
      }],
      signal: new AbortController().signal,
      ...(created.agent ? { agent: created.agent } : {}),
    });
    const cHit = confirmBatch.results.find(r => r.callId === confirmId);
    assert.ok(cHit, 'confirm result present');
    const cItem = cHit.result;
    assert.equal(cItem.isError, false, cItem.error?.message || 'confirm tool error');
    assert.ok(Array.isArray(cItem.value.memory.confirmedGoals) && cItem.value.memory.confirmedGoals.includes('goal-' + uid), 'confirmed goals recorded');
    assert.ok(Array.isArray(cItem.value.memory.confirmedConstraints) && cItem.value.memory.confirmedConstraints.includes('constraint-' + uid), 'confirmed constraints recorded');

    // 7) reset path: clears the current session context and the prompt section disappears
    const resetId = uid + '-rst';
    const resetBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: resetId, name: 'hc_context_memory',
        arguments: JSON.stringify({ action: 'reset' }),
      }],
      signal: new AbortController().signal,
      ...(created.agent ? { agent: created.agent } : {}),
    });
    const rHit = resetBatch.results.find(r => r.callId === resetId);
    assert.ok(rHit, 'reset result present');
    const rItem = rHit.result;
    assert.equal(rItem.isError, false, rItem.error?.message || 'reset tool error');
    assert.equal(rItem.value.action, 'reset');
    const postReset = await ctx.systemPrompt.assemble({});
    const postResetText = JSON.stringify(postReset.sections?.map?.(s => s.text) || []);
    assert.ok(!postResetText.includes('goal-' + uid), 'goal cleared after reset');

    // 8) boundary/rejection path: unknown action must be refused (protocol error or business error)
    const badId = uid + '-bad';
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: badId, name: 'hc_context_memory',
        arguments: JSON.stringify({ action: 'nonexistent' }),
      }],
      signal: new AbortController().signal,
      ...(created.agent ? { agent: created.agent } : {}),
    });
    const bHit = badBatch.results.find(r => r.callId === badId);
    assert.ok(bHit, 'bad action result present');
    // schema enum violation should be an error; tolerate business-level refusal too
    const bItem = bHit.result;
    const refused = bItem.isError === true || (bItem.value && (bItem.value.ok === false || bItem.value.error));
    assert.ok(refused, 'unknown action rejected');

    // 9) boundary: over-long text (> 500 chars) must be rejected by validation
    const longId = uid + '-lng';
    const longBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: longId, name: 'hc_context_memory',
        arguments: JSON.stringify({ action: 'update', goals: ['x'.repeat(600)] }),
      }],
      signal: new AbortController().signal,
      ...(created.agent ? { agent: created.agent } : {}),
    });
    const lHit = longBatch.results.find(r => r.callId === longId);
    assert.ok(lHit, 'long text result present');
    const lItem = lHit.result;
    const lRefused = lItem.isError === true || (lItem.value && (lItem.value.ok === false || lItem.value.error));
    assert.ok(lRefused, 'over-long text rejected');

    // 10) own service visibility (only the explicitly provided service)
    const svc = ctx.reflect.get('hcContextMemory');
    assert.ok(svc !== undefined, 'hcContextMemory service exposed');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const uid = 'hc-int-' + globalThis.crypto.randomUUID({});

    // full agent turn: user states a goal + constraint, model calls the memory tool, then confirms
    const result = await runTask({
      prompt: 'I want to lower my blood pressure. I cannot do strenuous exercise. Please remember this.',
      responses: [
        {
          tool: 'hc_context_memory',
          arguments: {
            action: 'update',
            goals: ['reduce blood pressure ' + uid],
            constraints: ['no strenuous exercise ' + uid],
            feedback: ['initial feedback ' + uid],
          },
        },
        'Noted your goal and constraint. Please confirm before I give advice.',
      ],
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask returns requests');
    assert.ok(result.requests.length >= 2, 'at least tool-call + final response happened: ' + result.requests.length);

    // relate by callId -> toolCallId (never by data.message.name)
    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'hc_context_memory');
    assert.ok(call?.data?.callId, 'tool/call event present with callId');
    const message = result.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool/result matched by toolCallId');
    assert.notEqual(message.isError, true, 'tool result is not an error');
    const payload = unwrap(message.content);
    assert.ok(payload && payload.action === 'update', 'payload is the update business object');
    assert.ok(Array.isArray(payload.memory?.goals) && payload.memory.goals.includes('reduce blood pressure ' + uid), 'goal recorded');
    assert.ok(Array.isArray(payload.memory?.constraints) && payload.memory.constraints.includes('no strenuous exercise ' + uid), 'constraint recorded');

    // Subsequent round: assembled prompt for the next turn must include the persisted structured context
    const assembled = await ctx.systemPrompt.assemble({});
    const text = JSON.stringify(assembled.sections?.map?.(s => s.text) || []);
    assert.ok(text.includes('reduce blood pressure ' + uid), 'cross-turn goal context injected');
    assert.ok(text.includes('no strenuous exercise ' + uid), 'cross-turn constraint context injected');
    assert.ok(text.includes('initial feedback ' + uid), 'cross-turn feedback context injected');

    // clean up via reset so we do not leave cross-stage state
    const done = await runTask({
      prompt: 'Please clear my memory and end the conversation.',
      responses: [
        { tool: 'hc_context_memory', arguments: { action: 'reset' } },
        'Conversation closed and memory cleared.',
      ],
    });
    assert.ok(done.requests.length >= 2, 'reset tool call happened');
    const resetCall = done.events.find(e => e.type === 'tool/call' && e.data.name === 'hc_context_memory');
    const resetMsg = done.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === resetCall?.data?.callId
    )?.data?.message;
    assert.ok(resetMsg, 'reset tool/result matched');
    assert.notEqual(resetMsg.isError, true, 'reset not error');
    const resetPayload = unwrap(resetMsg.content);
    assert.equal(resetPayload.action, 'reset', 'reset action acknowledged');

    // after reset, assembled prompt no longer carries our uid
    const afterReset = await ctx.systemPrompt.assemble({});
    const afterText = JSON.stringify(afterReset.sections?.map?.(s => s.text) || []);
    assert.ok(!afterText.includes('reduce blood pressure ' + uid), 'goal removed after reset');
  } else {
    assert.fail('unexpected role: ' + role);
  }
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
