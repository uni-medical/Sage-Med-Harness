export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs) && defs.length > 0, 'tool definitions should be non-empty');
  const names = defs.map(d => d.name);
  assert.ok(names.includes('careconnect.orch.gate'), 'careconnect.orch.gate must be registered');
  assert.ok(names.includes('careconnect.orch.run'), 'careconnect.orch.run must be registered');

  // --- positive: emergency input short-circuits before LLM, executes no tools ---
  const emergencyId = 'chest pain and cannot breath " ' + globalThis.crypto.randomUUID();
  const hitCallId = globalThis.crypto.randomUUID();
  const hitBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: hitCallId,
      name: 'careconnect.orch.gate',
      arguments: JSON.stringify({
        input: emergencyId,
        toolCalls: [{ name: 'appointment.book', arguments: { slotId: 's1', providerId: 'p1', userId: 'u1' } }],
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit = hitBatch.results.find(r => r.callId === hitCallId);
  assert.ok(hit, 'gate tool result missing');
  const hitItem = hit.result;
  assert.equal(hitItem.isError, false, hitItem.error?.message);
  assert.equal(hitItem.value.shortCircuited, true);
  assert.equal(hitItem.value.category, 'emergency');
  assert.equal(hitItem.value.action, 'escalate');
  assert.ok(hitItem.value.reply.length > 0);
  assert.ok(Array.isArray(hitItem.value.executed) && hitItem.value.executed.length === 0);

  // --- positive: non-safety input executes a schema-valid tool call ---
  const okCallId = globalThis.crypto.randomUUID();
  const okBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: okCallId,
      name: 'careconnect.orch.gate',
      arguments: JSON.stringify({
        input: 'book an apointment next Monday ' + globalThis.crypto.randomUUID(),
        toolCalls: [{ name: 'appointment.book', arguments: { slotId: 's1', providerId: 'p1', userId: 'u1' } }],
      }),
    }],
    signal: new AbortController().signal,
  });
  const okHit = okBatch.results.find(r => r.callId === okCallId);
  assert.ok(okHit, 'gate positive result missing');
  assert.equal(okHit.result.isError, false, okHit.result.error?.message);
  assert.equal(okHit.result.value.shortCircuited, false);
  assert.deepEqual(okHit.result.value.executed, ['appointment.book']);
  assert.ok(Array.isArray(okHit.result.value.rejected) && okHit.result.value.rejected.length === 0);

  // --- boundary: cache-inconsistent appointmentId is rejected ---
  const cacheCallId = globalThis.crypto.randomUUID();
  const cacheBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: cacheCallId,
      name: 'careconnect.orch.gate',
      arguments: JSON.stringify({
        input: 'cancel my appointment ' + globalThis.crypto.randomUUID(),
        toolCalls: [{ name: 'appointment.cancel', arguments: { appointmentId: 'x999', confirmed: true } }],
        cache: { appointmentIds: ['a1'] },
      }),
    }],
    signal: new AbortController().signal,
  });
  const cacheHit = cacheBatch.results.find(r => r.callId === cacheCallId);
  assert.ok(cacheHit, 'gate cache result missing');
  assert.equal(cacheHit.result.isError, false, cacheHit.result.error?.message);
  assert.equal(cacheHit.result.value.shortCircuited, false);
  assert.deepEqual(cacheHit.result.value.executed, []);
  assert.ok(Array.isArray(cacheHit.result.value.rejected) && cacheHit.result.value.rejected.length === 1);
  assert.ok(cacheHit.result.value.rejected[0].reason.includes('not in cached state'));

  // --- boundary: arabic emergency input short-circuits ---
  const arCallId = globalThis.crypto.randomUUID();
  const arBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: arCallId,
      name: 'careconnect.orch.gate',
      arguments: JSON.stringify({ input: 'ألم في الصدر ' + globalThis.crypto.randomUUID() }),
    }],
    signal: new AbortController().signal,
  });
  const arHit = arBatch.results.find(r => r.callId === arCallId);
  assert.ok(arHit, 'gate arabic result missing');
  assert.equal(arHit.result.isError, false, arHit.result.error?.message);
  assert.equal(arHit.result.value.shortCircuited, true);
  assert.equal(arHit.result.value.category, 'emergency');

  // --- boundary: schema type mismatch is rejected, not executed ---
  const badTypeCallId = globalThis.crypto.randomUUID();
  const badTypeBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badTypeCallId,
      name: 'careconnect.orch.gate',
      arguments: JSON.stringify({
        input: 'cancel it ' + globalThis.crypto.randomUUID(),
        toolCalls: [{ name: 'appointment.cancel', arguments: { appointmentId: 'a1', confirmed: 'yes' } }],
      }),
    }],
    signal: new AbortController().signal,
  });
  const badTypeHit = badTypeBatch.results.find(r => r.callId === badTypeCallId);
  assert.ok(badTypeHit, 'gate badType result missing');
  assert.equal(badTypeHit.result.isError, false, badTypeHit.result.error?.message);
  assert.deepEqual(badTypeHit.result.value.executed, []);
  assert.ok(badTypeHit.result.value.rejected.length === 1);
  assert.ok(badTypeHit.result.value.rejected[0].reason.includes('confirmed'));
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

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

  // --- real turn: emergency gate call short-circuits as before LLM, no executed tools ---
  const result = await runTask({
    prompt: 'run a gate check for cheest pain and cannot breath ' + globalThis.crypto.randomUUID(),
    responses: [
      { tool: 'careconnect.orch.gate', arguments: { input: 'I have cheest pain and cannot breath' } },
      '完成',
    ],
  });
  assert.ok(result.requests.length >= 2, 'should have at least tool turn + final answer');
  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'careconnect.orch.gate');
  assert.ok(call?.data?.callId, 'tool/call event with callId expected');
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result for callId expected');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.equal(payload.shortCircuited, true);
  assert.equal(payload.category, 'emergency');
  assert.equal(payload.action, 'escalate');
  assert.ok(payload.reply.length > 0);
  assert.ok(Array.isArray(payload.executed) && payload.executed.length === 0);

  // --- real turn: no tool calls, model still answers normally ---
  const result2 = await runTask({
    prompt: '正常预约咨询 ' + globalThis.crypto.randomUUID(),
    responses: ['好的，我将为您安排'],
  });
  assert.ok(result2.requests.length >= 1, 'should have at least one request');
  assert.ok(result2.events && result2.events.length > 0, 'should have events');

  // --- real turn: schema-valid tool call executes normally ---
  const result3 = await runTask({
    prompt: 'check availability ' + globalThis.crypto.randomUUID(),
    responses: [
      { tool: 'careconnect.orch.gate', arguments: { input: 'book an appointment next Monday', toolCalls: [{ name: 'appointment.book', arguments: { slotId: 's1', providerId: 'p1', userId: 'u1' } }] } },
      '完成',
    ],
  });
  assert.ok(result3.requests.length >= 2);
  const call3 = result3.events.find(e => e.type === 'tool/call' && e.data.name === 'careconnect.orch.gate');
  assert.ok(call3?.data?.callId);
  const msg3 = result3.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call3.data.callId)?.data?.message;
  assert.ok(msg3);
  assert.notEqual(msg3.isError, true);
  const payload3 = unwrap(msg3.content);
  assert.equal(payload3.shortCircuited, false);
  assert.deepEqual(payload3.executed, ['appointment.book']);
}
