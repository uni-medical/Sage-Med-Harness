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

async function callTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  const hit = Array.isArray(batch?.results)
    ? batch.results.find(entry => entry.callId === callId)
    : null;
  assert.ok(hit, 'missing tool result for ' + toolName);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medOrchRuntime');
  assert.ok(service, 'medOrchRuntime service must be registered');
  assert.equal(typeof service.orcherate, 'function', 'medOrchRuntime.orcherate must be a function');
  assert.equal(typeof service.route, 'function', 'medOrchRuntime.route must be a function');
  assert.equal(typeof service.dispatch, 'function', 'medOrchRuntime.dispatch must be a function');
  assert.equal(typeof service.status, 'function', 'medOrchRuntime.status must be a function');
  assert.equal(typeof service.release, 'function', 'medOrchRuntime.release must be a function');

  const suffix = globalThis.crypto.randomUUID();
  const touchedRunIds = [];

  try {
    const causalRunId = 'orch-causal-' + suffix;
    const causalRequest = 'synthetic generic orchestration request ' + suffix;
    touchedRunIds.push(causalRunId);
    const causalItem = await callTool(ctx, assert, 'medOrchRoute', {
      runId: causalRunId,
      request: causalRequest,
      routeType: 'CAUSAL ATTRIBUTION'
    });
    assert.equal(causalItem.isError, false, causalItem.error?.message);
    const causal = causalItem.value;
    assert.equal(causal.ok, true);
    assert.equal(causal.phase, 'solved');
    assert.equal(causal.runId, causalRunId);
    assert.equal(causal.routeType, 'CAUSAL ATTRIBUTION');
    assert.equal(causal.solver.type, 'CAUSAL_ATTRIBUTION');
    assert.equal(causal.solver.toolName, 'medOrchSolverCausalAttribution');
    assert.equal(causal.solver.procedure, 'comparator');
    assert.equal(causal.solver.rules, 'comparator requirements');
    assert.equal(causal.y.kind, 'provisional_label');
    assert.equal(causal.y.routeType, 'CAUSAL_ATTRIBUTION');
    assert.equal(causal.trace.stage ?? 'solver', 'solver');
    assert.equal(causal.trace.type, 'CAUSAL_ATTRIBUTION');
    assert.equal(causal.trace.toolName, 'medOrchSolverCausalAttribution');
    assert.equal(causal.trace.procedure, 'comparator');
    assert.equal(causal.trace.rules, 'comparator requirements');
    assert.equal(causal.trace.request, causalRequest);

    const riskRunId = 'orch-risk-' + suffix;
    const riskRequest = 'synthetic generic orchestration request ' + suffix;
    touchedRunIds.push(riskRunId);
    const riskItem = await callTool(ctx, assert, 'medOrchRoute', {
      runId: riskRunId,
      request: riskRequest,
      routeType: 'RISK STATE ABSTRACTION'
    });
    assert.equal(riskItem.isError, false, riskItem.error?.message);
    const risk = riskItem.value;
    assert.equal(risk.ok, true);
    assert.equal(risk.phase, 'solved');
    assert.equal(risk.runId, riskRunId);
    assert.equal(risk.routeType, 'RISK STATE ABSTRACTION');
    assert.equal(risk.solver.type, 'RISK_STATE_ABSTRACTION');
    assert.equal(risk.solver.toolName, 'medOrchSolverRiskStateAbstraction');
    assert.equal(typeof risk.solver.procedure, 'string');
    assert.ok(risk.solver.procedure.length > 0, 'risk solver procedure must be non-empty');
    assert.ok(risk.solver.toolName !== causal.solver.toolName, 'different route types must select different solver tools');
    assert.ok(risk.solver.procedure !== causal.solver.procedure, 'different route types must select different procedures');
    assert.equal(risk.y.kind, 'provisional_label');
    assert.equal(risk.y.routeType, 'RISK_STATE_ABSTRACTION');
    assert.equal(risk.trace.type, 'RISK_STATE_ABSTRACTION');
    assert.equal(risk.trace.toolName, 'medOrchSolverRiskStateAbstraction');
    assert.equal(risk.trace.procedure, risk.solver.procedure);
    assert.ok(risk.trace.procedure !== causal.trace.procedure, 'traces must retain distinct procedures');
    assert.equal(risk.trace.request, riskRequest);

    const missingRunId = 'orch-missing-' + suffix;
    touchedRunIds.push(missingRunId);
    const missingItem = await callTool(ctx, assert, 'medOrchRoute', {
      runId: missingRunId,
      request: 'synthetic request without route type ' + suffix
    });
    assert.equal(missingItem.isError, false, missingItem.error?.message);
    const missing = missingItem.value;
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'missing_route_type');
    assert.equal(missing.phase, 'awaiting-router');
    assert.equal(missing.y, undefined);
    assert.equal(service.status({ runId: missingRunId }).exists, false);

    const unknownRunId = 'orch-unknown-' + suffix;
    touchedRunIds.push(unknownRunId);
    const unknownItem = await callTool(ctx, assert, 'medOrchRoute', {
      runId: unknownRunId,
      request: 'synthetic request with unknown route type ' + suffix,
      routeType: 'UNKNOWN_TYPE'
    });
    assert.equal(unknownItem.isError, false, unknownItem.error?.message);
    const unknown = unknownItem.value;
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, 'unknown_route_type');
    assert.equal(unknown.y, undefined);
    assert.equal(service.status({ runId: unknownRunId }).exists, false);

    const stepRunId = 'orch-step-' + suffix;
    touchedRunIds.push(stepRunId);
    const routed = service.route({
      runId: stepRunId,
      request: 'staged orchestration request ' + suffix,
      routeType: 'EPISTEMIC VERIFICATION'
    });
    assert.equal(routed.ok, true);
    assert.equal(routed.phase, 'routed');
    const before = service.status({ runId: stepRunId });
    assert.equal(before.exists, true);
    assert.equal(before.phase, 'routed');
    assert.equal(before.routeType, 'EPISTEMIC VERIFICATION');
    assert.equal(before.result, null);
    const firstDispatch = await service.dispatch({ runId: stepRunId });
    assert.equal(firstDispatch.ok, true);
    assert.equal(firstDispatch.phase, 'solved');
    assert.equal(firstDispatch.runId, stepRunId);
    assert.equal(firstDispatch.solver.type, 'EPISTEMIC_VERIFICATION');
    assert.equal(firstDispatch.solver.toolName, 'medOrchSolverEpistemicVerification');
    assert.ok(firstDispatch.solver.procedure !== causal.solver.procedure, 'epistemic solver must use its own procedure');
    assert.equal(firstDispatch.y.kind, 'provisional_label');
    assert.equal(firstDispatch.y.routeType, 'EPISTEMIC_VERIFICATION');
    assert.equal(firstDispatch.trace.type, 'EPISTEMIC_VERIFICATION');
    assert.equal(firstDispatch.trace.toolName, 'medOrchSolverEpistemicVerification');
    assert.equal(firstDispatch.trace.procedure, firstDispatch.solver.procedure);
    const secondDispatch = await service.dispatch({ runId: stepRunId });
    assert.equal(secondDispatch.ok, false);
    assert.equal(secondDispatch.reason, 'dispatch_already_attempted');
    const after = service.status({ runId: stepRunId });
    assert.equal(after.exists, true);
    assert.equal(after.phase, 'solved');
    assert.equal(after.result.y.routeType, 'EPISTEMIC_VERIFICATION');
    assert.equal(after.result.trace.type, 'EPISTEMIC_VERIFICATION');
    assert.equal(service.release({ runId: stepRunId }), true);
    assert.equal(service.status({ runId: stepRunId }).exists, false);
  } finally {
    for (const runId of touchedRunIds) {
      service.release({ runId: runId });
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const runId = 'orch-integration-' + suffix;
  const request = 'generic integration orchestration request ' + suffix;
  const service = ctx.reflect.get('medOrchRuntime');

  try {
    const result = await runTask({
      prompt: 'Use the orchestration routing mechanism for a general request through medOrchRoute, then finish.',
      responses: [
        {
          tool: 'medOrchRoute',
          arguments: {
            runId: runId,
            request: request,
            routeType: 'COMPOSITIONAL GROUNDING'
          }
        },
        'completed'
      ]
    });
    assert.ok(result, 'runTask result missing');
    assert.ok(Array.isArray(result.requests), 'runTask result requests must be an array');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests');
    assert.ok(Array.isArray(result.events), 'runTask result events must be an array');

    const call = result.events.find(event => event.type === 'tool/call' && event.data && event.data.name === 'medOrchRoute');
    assert.ok(call && call.data && call.data.callId, 'tool/call event missing callId');

    const resultEvent = result.events.find(event =>
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call.data.callId
    );
    const message = resultEvent && resultEvent.data && resultEvent.data.message;
    assert.ok(message, 'tool/result message missing');
    assert.notEqual(message.isError, true);

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded payload must be an object');
    assert.equal(payload.ok, true);
    assert.equal(payload.phase, 'solved');
    assert.equal(payload.runId, runId);
    assert.equal(payload.routeType, 'COMPOSITIONAL GROUNDING');
    assert.equal(payload.solver.type, 'COMPOSITIONAL_GROUNDING');
    assert.equal(payload.solver.toolName, 'medOrchSolverCompositionalGrounding');
    assert.equal(payload.solver.procedure, 'multi_factor_compatibility');
    assert.equal(payload.y.kind, 'provisional_label');
    assert.equal(payload.y.routeType, 'COMPOSITIONAL_GROUNDING');
    assert.equal(payload.trace.type, 'COMPOSITIONAL_GROUNDING');
    assert.equal(payload.trace.toolName, 'medOrchSolverCompositionalGrounding');
    assert.equal(payload.trace.procedure, 'multi_factor_compatibility');
    assert.equal(payload.trace.request, request);
  } finally {
    if (service && typeof service.release === 'function') {
      service.release({ runId: runId });
    }
  }
}
