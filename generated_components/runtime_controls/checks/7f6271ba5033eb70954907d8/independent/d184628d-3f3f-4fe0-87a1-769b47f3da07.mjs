const RECORD_TOOL = 'dshDegradedVerdict.recordVerdict';
const INSPECT_TOOL = 'dshDegradedVerdict.inspect';
const AUDIT_SERVICE = 'dshDegradedVerdictAudit';
const PLUGIN_RECORD_TYPE = 'plugin:dsh-degraded-verdict/audit';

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

async function runTool(ctx, toolName, args, agent) {
  const callId = 'call-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {}),
  });
  const hit = batch.results.find((r) => r.callId === callId);
  if (!hit) throw new Error('no result for call ' + callId);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  // ---- normal / degraded path ----
  const created = await ctx.agents.create({ sessionId: 'sess-dv-' + globalThis.crypto.randomUUID() });
  try {
    const invocationId = 'inv-rt-' + globalThis.crypto.randomUUID();
    const routerInput = {
      verdict: 'route-b',
      signals: [{ name: 's1', value: 0.8 }],
      rationale: 'partial route',
      evaluatedTiers: ['tier-0', 'tier-1'],
      skippedTiers: ['tier-2'],
      degradationConditions: [{ id: 'cond-input-missing', met: true }],
    };
    const item = await runTool(ctx, RECORD_TOOL, { invocationId, routerInput }, created.agent);
    assert.equal(item.isError, false, item.error?.message);
    const value = item.value;
    // expected per paper: degraded -> reduced confidence metadata, cascade continues
    assert.equal(value.degraded, true);
    assert.equal(value.degradedMetadata.degraded, true);
    assert.equal(value.degradedMetadata.confidenceLevel, 'reduced');
    assert.deepEqual(value.degradedMetadata.degradationReasons, ['cond-input-missing']);
    assert.deepEqual(value.degradedMetadata.evaluatedTiers, ['tier-0', 'tier-1']);
    assert.deepEqual(value.degradedMetadata.skippedTiers, ['tier-2']);
    assert.equal(value.degradedMetadata.cascadeContinue, true);

    const inspectItem = await runTool(ctx, INSPECT_TOOL, { invocationId }, created.agent);
    assert.equal(inspectItem.isError, false, inspectItem.error?.message);
    const inspect = inspectItem.value;
    assert.equal(inspect.degraded, true);
    assert.deepEqual(inspect.evaluatedTiers, ['tier-0', 'tier-1']);
    assert.deepEqual(inspect.skippedTiers, ['tier-2']);
    assert.equal(inspect.records.length, 1);
    assert.equal(inspect.records[0].degraded, true);
    assert.equal(inspect.records[0].confidenceLevel, 'reduced');
    assert.equal(inspect.records[0].invocationId, invocationId);
    assert.equal(inspect.records[0].rationale, 'partial route');
    // immutable record: deep frozen
    assert.equal(Object.isFrozen(inspect.records[0]), true);
    assert.equal(Object.isFrozen(inspect.records[0].degradedMetadata), true);

    // service read interface agrees
    const audit = ctx.reflect.get(AUDIT_SERVICE);
    assert.ok(audit && typeof audit.get === 'function');
    const viaService = audit.get('dv-' + invocationId);
    assert.ok(viaService);
    assert.equal(viaService.degraded, true);
    assert.deepEqual(viaService.evaluatedTiers, ['tier-0', 'tier-1']);
    assert.deepEqual(viaService.skippedTiers, ['tier-2']);

    // ---- negative / boundary: non-degraded input ----
    const invNeg = 'inv-rt-neg-' + globalThis.crypto.randomUUID();
    const negInput = {
      verdict: 'route-a',
      signals: [{ name: 's1', value: 0.9 }],
      rationale: 'full route',
      evaluatedTiers: ['tier-0', 'tier-1', 'tier-2'],
      skippedTiers: [],
      degradationConditions: [{ id: 'cond-input-missing', met: false }],
    };
    const negItem = await runTool(ctx, RECORD_TOOL, { invocationId: invNeg, routerInput: negInput }, created.agent);
    assert.equal(negItem.isError, false, negItem.error?.message);
    assert.equal(negItem.value.degraded, false);
    assert.equal(Object.prototype.hasOwnProperty.call(negItem.value, 'degradedMetadata'), false);
    const negInspect = await runTool(ctx, INSPECT_TOOL, { invocationId: invNeg }, created.agent);
    assert.equal(negInspect.isError, false, negInspect.error?.message);
    assert.deepEqual(negInspect.value.records, []);
    assert.equal(negInspect.value.source, 'none');

    // ---- invalid input path: malformed routerInput JSON string ----
    const invBad = 'inv-rt-bad-' + globalThis.crypto.randomUUID();
    const badItem = await runTool(ctx, RECORD_TOOL, { invocationId: invBad, routerInput: '{not-json' }, created.agent);
    assert.equal(badItem.isError, true);
    assert.ok(badItem.error && typeof badItem.error.message === 'string');
  } finally {
    await created.dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const invocationId = 'inv-it-' + globalThis.crypto.randomUUID();
  const routerInput = {
    verdict: 'route-b',
    signals: [{ name: 's1', value: 0.7 }],
    rationale: 'runtime degraded route',
    evaluatedTiers: ['tier-0'],
    skippedTiers: ['tier-1', 'tier-2'],
    degradationConditions: [{ id: 'cond-runtime-missing', met: true }],
  };

  const audit = ctx.reflect.get(AUDIT_SERVICE); assert.ok(audit && typeof audit.list === 'function' && typeof audit.get === 'function'); const priorAuditRecords = audit.list().slice(); assert.equal(priorAuditRecords.some((r) => r && r.invocationId === invocationId), false); const result = await runTask({
    prompt: 'Record a routing verdict for the given invocation.',
    responses: [
      { tool: RECORD_TOOL, arguments: { invocationId, routerInput } },
      'Verdict recorded and degradation audited.',
    ],
  });

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2);

  const call = result.events.find((e) => e.type === 'tool/call' && e.data?.name === RECORD_TOOL);
  assert.ok(call?.data?.callId);
  const callArgs = JSON.parse(call.data.arguments);
  assert.equal(callArgs.invocationId, invocationId);

  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message);
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  // expected: degraded -> reduced confidence metadata with cascade continuing
  assert.equal(payload.degraded, true);
  assert.equal(payload.guestMetadata === undefined, true);
  assert.equal(payload.degradedMetadata.degraded, true);
  assert.equal(payload.degradedMetadata.confidenceLevel, 'reduced');
  assert.deepEqual(payload.degradedMetadata.degradationReasons, ['cond-runtime-missing']);
  assert.deepEqual(payload.degradedMetadata.evaluatedTiers, ['tier-0']);
  assert.deepEqual(payload.degradedMetadata.skippedTiers, ['tier-1', 'tier-2']);
  assert.equal(payload.degradedMetadata.cascadeContinue, true);

  // plugin: record must be visible in session plugin records via standard host observation
  const recordEvents = result.events.filter(
    (e) => e.type === PLUGIN_RECORD_TYPE || e.data?.type === PLUGIN_RECORD_TYPE,
  );
  assert.ok(recordEvents.length >= 1, 'audit record event required'); const correlatedRecordEvent = recordEvents.find((e) => JSON.stringify(e).includes(invocationId)); assert.ok(correlatedRecordEvent, 'audit event correlation required'); const afterAuditRecords = audit.list().slice(); const newAuditRecords = afterAuditRecords.filter((r) => r && r.invocationId === invocationId); assert.equal(newAuditRecords.length, 1); assert.equal(priorAuditRecords.length + 1, afterAuditRecords.length); const storedRecord = newAuditRecords[0];

  assert.deepEqual(storedRecord.evaluatedTiers, ['tier-0']); assert.deepEqual(storedRecord.skippedTiers, ['tier-1', 'tier-2']); assert.deepEqual(storedRecord.degradationReasons, ['cond-runtime-missing']); assert.equal(storedRecord.rationale, 'runtime degraded route'); assert.deepEqual(storedRecord.perSignalBreakdown, routerInput.signals); assert.equal(storedRecord.confidenceLevel, 'reduced'); assert.equal(storedRecord.degraded, true); assert.equal(audit.get(storedRecord.id)?.invocationId, invocationId);
  const inspectItem = await runTool(ctx, INSPECT_TOOL, { invocationId }, undefined);
  assert.equal(inspectItem.isError, false, inspectItem.error?.message);
  const inspect = inspectItem.value;
  assert.equal(inspect.degraded, true);
  assert.deepEqual(inspect.evaluatedTiers, ['tier-0']);
  assert.deepEqual(inspect.skippedTiers, ['tier-1', 'tier-2']);
  assert.equal(inspect.records.length, 1); assert.deepEqual(inspect.records[0], storedRecord); const frozenParts = [storedRecord, storedRecord.degradedMetadata, storedRecord.evaluatedTiers, storedRecord.skippedTiers, storedRecord.perSignalBreakdown, ...storedRecord.perSignalBreakdown, storedRecord.routeVerdict, storedRecord.routeVerdict.degradedMetadata]; for (const part of frozenParts) assert.equal(Object.isFrozen(part), true); const tierSnapshot = storedRecord.evaluatedTiers.slice(); try { storedRecord.evaluatedTiers.push('tier-tampered'); } catch {} assert.deepEqual(storedRecord.evaluatedTiers, tierSnapshot); try { storedRecord.degraded = false; } catch {} assert.equal(storedRecord.degraded, true);
  assert.equal(inspect.records[0].invocationId, invocationId);
  assert.equal(inspect.records[0].confidenceLevel, 'reduced');
  assert.equal(inspect.records[0].rationale, 'runtime degraded route');
  assert.equal(Object.isFrozen(inspect.records[0]), true); const baselineInvocationId = 'inv-it-baseline-' + globalThis.crypto.randomUUID(); const baselineRouterInput = routerInput; assert.equal(typeof runBaselineTask, 'function'); const baseline = await runBaselineTask({ prompt: 'Record a routing verdict for the given invocation.', responses: [{ tool: RECORD_TOOL, arguments: { invocationId: baselineInvocationId, routerInput: baselineRouterInput } }, 'Verdict recorded and degradation audited.'] });
  const baselineCall = baseline.events.find((e) => e.type === 'tool/call' && e.data?.name === RECORD_TOOL); assert.ok(baselineCall?.data?.callId); const baselineMessage = baseline.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === baselineCall.data.callId)?.data?.message; assert.ok(baselineMessage); assert.equal(baseline.events.filter((e) => e && (e.type === PLUGIN_RECORD_TYPE || e.data?.type === PLUGIN_RECORD_TYPE)).length, 0, 'disabled path must not write plugin audit records'); const baselineEventsText = JSON.stringify(baseline.events); assert.equal(baselineEventsText.includes('degradedMetadata'), false); assert.equal(baselineEventsText.includes('confidenceLevel'), false); assert.equal(baselineEventsText.includes('cascadeContinue'), false); }
