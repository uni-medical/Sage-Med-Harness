// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SOLVERS,
  normalizeTypeKey,
  selectSolver,
  createInitialState,
  requestRoute,
  attachSolverResult
} from './index.mjs';

test('positive', () => {
  const origin = createInitialState('generic request');
  assert.equal(origin.phase, 'awaiting-router');
  assert.equal(origin.routeType, null);
  const routed = requestRoute(origin, 'CAUSAL ATTRIBUTION', origin.request);
  assert.equal(routed.phase, 'routed');
  assert.equal(routed.routeType, 'CAUSAL ATTRIBUTION');
  assert.equal(origin.phase, 'awaiting-router');
  assert.equal(origin.routeType, null);
  const causal = selectSolver(routed.routeType, DEFAULT_SOLVERS);
  assert.ok(causal);
  assert.equal(causal.type, 'CAUSAL_ATTRIBUTION');
  assert.equal(causal.toolName, 'medOrchSolverCausalAttribution');
  assert.equal(causal.procedure, 'comparator');
  const risk = selectSolver('RISK STATE ABSTRACTION', DEFAULT_SOLVERS);
  assert.ok(risk);
  assert.equal(risk.type, 'RISK_STATE_ABSTRACTION');
  assert.equal(risk.toolName, 'medOrchSolverRiskStateAbstraction');
  assert.ok(risk.toolName !== causal.toolName);
  assert.ok(risk.procedure !== causal.procedure);
  const solved = attachSolverResult(routed, {
    y: { kind: 'provisional_label', routeType: causal.type },
    trace: { stage: 'solver', type: causal.type, procedure: causal.procedure }
  });
  assert.equal(solved.phase, 'solved');
  assert.equal(solved.result.y.routeType, 'CAUSAL_ATTRIBUTION');
  assert.equal(solved.result.trace.type, 'CAUSAL_ATTRIBUTION');
});

test('negative', () => {
  const origin = createInitialState('generic request');
  const noType = requestRoute(origin, '   ', 'overwritten');
  assert.equal(noType, origin);
  assert.equal(noType.phase, 'awaiting-router');
  assert.equal(noType.routeType, null);
  assert.equal(noType.request, 'generic request');
  assert.equal(selectSolver('', DEFAULT_SOLVERS), null);
  assert.equal(selectSolver(null, DEFAULT_SOLVERS), null);
  assert.equal(selectSolver('UNKNOWN_TYPE', DEFAULT_SOLVERS), null);
  const unknown = requestRoute(origin, 'UNKNOWN_TYPE', origin.request);
  assert.equal(unknown.phase, 'routed');
  assert.equal(unknown.routeType, 'UNKNOWN_TYPE');
  assert.equal(selectSolver(unknown.routeType, DEFAULT_SOLVERS), null);
  const invalidPhaseResult = attachSolverResult(origin, { y: 'x', trace: {} });
  assert.equal(invalidPhaseResult, origin);
});

test('all default types map to distinct tools', () => {
  const seenTools = new Set();
  const seenProcedures = new Set();
  for (const solver of DEFAULT_SOLVERS) {
    const found = selectSolver(solver.type, DEFAULT_SOLVERS);
    assert.ok(found);
    assert.equal(found.toolName, solver.toolName);
    seenTools.add(found.toolName);
    seenProcedures.add(found.procedure);
  }
  assert.equal(seenTools.size, 4);
  assert.equal(seenProcedures.size, 4);
});

test('normalized lookup and custom registry do not invent types', () => {
  assert.equal(normalizeTypeKey('  EPISTEMIC_VERIFICATION '), 'EPISTEMICVERIFICATION');
  const found = selectSolver('causal attribution', DEFAULT_SOLVERS);
  assert.ok(found);
  assert.equal(found.type, 'CAUSAL_ATTRIBUTION');
  const custom = { CUSTOM_ONE: { toolName: 'hostCustomTool', procedure: 'p', rules: 'r' } };
  const customFound = selectSolver('custom-one', custom);
  assert.ok(customFound);
  assert.equal(customFound.toolName, 'hostCustomTool');
  assert.equal(selectSolver('custom-two', custom), null);
  assert.equal(selectSolver('CUSTOM_ONE', {}), null);
});

test('solver result requires y and trace and only transitions from routed state', () => {
  const origin = createInitialState('r');
  const routed = requestRoute(origin, 'EPISTEMIC_VERIFICATION', origin.request);
  const missingTrace = attachSolverResult(routed, { y: 1 });
  assert.equal(missingTrace, routed);
  const solved = attachSolverResult(routed, { y: null, trace: null });
  assert.equal(solved.phase, 'solved');
  assert.equal(solved.routeType, 'EPISTEMIC_VERIFICATION');
  assert.equal(attachSolverResult(solved, { y: 1, trace: 2 }), solved);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medOrchRuntime');
  assert.ok(service, 'medOrchRuntime service is registered');
  const touched = [];
  async function callTool(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = Array.isArray(batch?.results) ? batch.results.find((entry) => entry.callId === callId) : null;
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  }
  try {
    const causalRun = 'probe-' + globalThis.crypto.randomUUID();
    touched.push(causalRun);
    const causalItem = await callTool('medOrchRoute', {
      runId: causalRun,
      request: 'generic software request',
      routeType: 'CAUSAL ATTRIBUTION'
    });
    assert.equal(causalItem.isError, false, causalItem.error?.message);
    const causal = causalItem.value;
    assert.equal(causal.ok, true);
    assert.equal(causal.phase, 'solved');
    assert.equal(causal.routeType, 'CAUSAL ATTRIBUTION');
    assert.equal(causal.solver.type, 'CAUSAL_ATTRIBUTION');
    assert.equal(causal.solver.toolName, 'medOrchSolverCausalAttribution');
    assert.equal(causal.solver.procedure, 'comparator');
    assert.equal(causal.y.kind, 'provisional_label');
    assert.equal(causal.y.routeType, 'CAUSAL_ATTRIBUTION');
    assert.equal(causal.trace.type, 'CAUSAL_ATTRIBUTION');
    assert.equal(causal.trace.request, 'generic software request');
    const riskRun = 'probe-' + globalThis.crypto.randomUUID();
    touched.push(riskRun);
    const riskItem = await callTool('medOrchRoute', {
      runId: riskRun,
      request: 'generic software request',
      routeType: 'RISK STATE ABSTRACTION'
    });
    assert.equal(riskItem.isError, false, riskItem.error?.message);
    const risk = riskItem.value;
    assert.equal(risk.ok, true);
    assert.equal(risk.phase, 'solved');
    assert.equal(risk.solver.type, 'RISK_STATE_ABSTRACTION');
    assert.equal(risk.solver.toolName, 'medOrchSolverRiskStateAbstraction');
    assert.ok(risk.solver.toolName !== causal.solver.toolName);
    assert.ok(risk.trace.procedure !== causal.trace.procedure);
    const missingRun = 'probe-' + globalThis.crypto.randomUUID();
    touched.push(missingRun);
    const missingItem = await callTool('medOrchRoute', {
      runId: missingRun,
      request: 'generic software request'
    });
    assert.equal(missingItem.isError, false, missingItem.error?.message);
    const missing = missingItem.value;
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'missing_route_type');
    assert.equal(missing.phase, 'awaiting-router');
    assert.equal(missing.y, undefined);
    const unknownRun = 'probe-' + globalThis.crypto.randomUUID();
    touched.push(unknownRun);
    const unknownItem = await callTool('medOrchRoute', {
      runId: unknownRun,
      request: 'generic software request',
      routeType: 'UNKNOWN_TYPE'
    });
    assert.equal(unknownItem.isError, false, unknownItem.error?.message);
    const unknown = unknownItem.value;
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, 'unknown_route_type');
    assert.equal(unknown.y, undefined);
    const stepRun = 'probe-' + globalThis.crypto.randomUUID();
    touched.push(stepRun);
    const routed = service.route({ runId: stepRun, request: 'step request', routeType: 'EPISTEMIC VERIFICATION' });
    assert.equal(routed.ok, true);
    assert.equal(routed.phase, 'routed');
    const before = service.status({ runId: stepRun });
    assert.equal(before.exists, true);
    assert.equal(before.phase, 'routed');
    assert.equal(before.result, null);
    const firstDispatch = await service.dispatch({ runId: stepRun });
    assert.equal(firstDispatch.ok, true);
    assert.equal(firstDispatch.phase, 'solved');
    assert.equal(firstDispatch.solver.type, 'EPISTEMIC_VERIFICATION');
    const secondDispatch = await service.dispatch({ runId: stepRun });
    assert.equal(secondDispatch.ok, false);
    assert.equal(secondDispatch.reason, 'dispatch_already_attempted');
    assert.equal(service.release({ runId: causalRun }), true);
    assert.equal(service.status({ runId: causalRun }).exists, false);
  } finally {
    for (const runId of touched) {
      service.release({ runId: runId });
    }
  }
}
