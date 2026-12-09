// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuard,
  digestOf,
  validateSchema,
  requiredCapability,
  CRITICAL_TOOLS,
  REASON,
  apply,
} from './index.mjs';

function fixedClock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('digestOf is deterministic and order-insensitive for object keys', () => {
  const a = digestOf('run_simulation', { simulationId: 's1', x: 1, y: 2 });
  const b = digestOf('run_simulation', { y: 2, x: 1, simulationId: 's1' });
  assert.equal(a, b);
  const c = digestOf('run_simulation', { simulationId: 's2', x: 1, y: 2 });
  assert.notEqual(a, c);
});

test('validateSchema rejects missing required field', () => {
  const r = validateSchema('set_parameter_value', { simulationId: 's1' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, REASON.SCHEMA_MISSING_FIELD);
  assert.equal(r.detail, 'parameterPath');
});

test('validateSchema rejects unknown tool', () => {
  const r = validateSchema('not_a_tool', {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, REASON.UNKNOWN_TOOL);
});

test('validateSchema rejects wrong type for subjects', () => {
  const r = validateSchema('run_population_simulation', { simulationId: 's1', subjects: 'nope' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, REASON.SCHEMA_BAD_TYPE);
  assert.equal(r.detail, 'subjects');
});

test('requiredCapability maps critical tools', () => {
  assert.equal(requiredCapability('run_simulation'), 'critical');
  assert.equal(requiredCapability('run_sensitivity_analysis'), 'write');
  assert.equal(requiredCapability('search_chemical'), 'read');
});

test('viewer cannot perform write tool', () => {
  const g = createGuard();
  const r = g.authorize({ toolName: 'run_sensitivity_analysis', args: { simulationId: 's1', parameterPath: 'p', values: [1] }, role: 'viewer' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.RBAC_DENIED);
  assert.equal(r.detail, 'write');
});

test('analyst cannot perform critical tool even with token attempt', () => {
  const g = createGuard();
  const c = g.confirm('run_simulation', { simulationId: 's1' }, 'analyst');
  assert.equal(c.ok, false);
  assert.equal(c.reason, REASON.RBAC_DENIED);
});

test('critical tool requires confirmation token', () => {
  const g = createGuard();
  const r = g.authorize({ toolName: 'run_simulation', args: { simulationId: 's1' }, role: 'modeler' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.CONFIRMATION_REQUIRED);
});

test('valid confirmation allows critical tool once, then replay is rejected', () => {
  const clock = fixedClock();
  const g = createGuard({ now: clock.now });
  const args = { simulationId: 's1' };
  const c = g.confirm('run_simulation', args, 'modeler');
  assert.equal(c.ok, true);
  const r1 = g.authorize({ toolName: 'run_simulation', args, role: 'modeler', confirmationToken: c.token });
  assert.equal(r1.allowed, true);
  const r2 = g.authorize({ toolName: 'run_simulation', args, role: 'modeler', confirmationToken: c.token });
  assert.equal(r2.allowed, false);
  assert.equal(r2.reason, REASON.CONFIRMATION_REPLAYED);
});

test('confirmation bound to args digest rejects mutated args', () => {
  const g = createGuard();
  const c = g.confirm('set_parameter_value', { simulationId: 's1', parameterPath: 'Organism|Age', value: 30 }, 'modeler');
  assert.equal(c.ok, true);
  const r = g.authorize({
    toolName: 'set_parameter_value',
    args: { simulationId: 's1', parameterPath: 'Organism|Age', value: 99 },
    role: 'modeler',
    confirmationToken: c.token,
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.CONFIRMATION_MISMATCH);
  assert.equal(r.detail, 'args');
});

test('confirmation expires after ttl', () => {
  const clock = fixedClock();
  const g = createGuard({ now: clock.now, confirmationTtlMs: 100 });
  const args = { simulationId: 's1' };
  const c = g.confirm('run_simulation', args, 'modeler');
  clock.advance(101);
  const r = g.authorize({ toolName: 'run_simulation', args, role: 'modeler', confirmationToken: c.token });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.CONFIRMATION_EXPIRED);
});

test('applicability domain fail-closed for predict_admet', () => {
  const g = createGuard();
  const missing = g.authorize({ toolName: 'predict_admet', args: { smiles: 'CCO' }, role: 'analyst' });
  assert.equal(missing.allowed, false);
  assert.equal(missing.reason, REASON.APPLICABILITY_DOMAIN_MISSING);
  const outside = g.authorize({ toolName: 'predict_admet', args: { smiles: 'CCO', applicabilityDomain: { withinDomain: false } }, role: 'analyst' });
  assert.equal(outside.allowed, false);
  assert.equal(outside.reason, REASON.APPLICABILITY_DOMAIN_FAIL);
  const inside = g.authorize({ toolName: 'predict_admet', args: { smiles: 'CCO', applicabilityDomain: { withinDomain: true } }, role: 'analyst' });
  assert.equal(inside.allowed, true);
});

test('refusals are recorded and drained', () => {
  const g = createGuard();
  g.authorize({ toolName: 'run_simulation', args: { simulationId: 's1' }, role: 'viewer' });
  g.authorize({ toolName: 'search_chemical', args: {}, role: 'viewer' });
  const drained = g.drainRefusals();
  assert.equal(drained.length, 2);
  assert.equal(drained[0].reason, REASON.RBAC_DENIED);
  assert.equal(drained[1].reason, REASON.SCHEMA_MISSING_FIELD);
  assert.equal(g.peekRefusals().length, 0);
});

test('unknown role is rejected', () => {
  const g = createGuard();
  const r = g.authorize({ toolName: 'search_chemical', args: { query: 'x' }, role: 'ghost' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.UNKNOWN_ROLE);
});

test('apply provides prefixed service on ctx', () => {
  const provided = {};
  const ctx = { provide: (name, svc) => { provided[name] = svc; } };
  const svc = apply(ctx, {});
  assert.equal(typeof provided.toxmcpGuard, 'object');
  assert.equal(provided.toxmcpGuard, svc);
  assert.equal(typeof svc.authorize, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.toxmcpGuard;
  assert.ok(svc, 'toxmcpGuard service must be provided on real ctx');
  assert.equal(typeof svc.authorize, 'function');

  const denied = svc.authorize({ toolName: 'run_simulation', args: { simulationId: 's1' }, role: 'viewer' });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, REASON.RBAC_DENIED);

  const noToken = svc.authorize({ toolName: 'run_simulation', args: { simulationId: 's1' }, role: 'modeler' });
  assert.equal(noToken.allowed, false);
  assert.equal(noToken.reason, REASON.CONFIRMATION_REQUIRED);

  const args = { simulationId: 's1' };
  const c = svc.confirm('run_simulation', args, 'modeler');
  assert.equal(c.ok, true);
  const allowed = svc.authorize({ toolName: 'run_simulation', args, role: 'modeler', confirmationToken: c.token });
  assert.equal(allowed.allowed, true);

  const adDenied = svc.authorize({ toolName: 'predict_admet', args: { smiles: 'CCO', applicabilityDomain: { withinDomain: false } }, role: 'analyst' });
  assert.equal(adDenied.allowed, false);
  assert.equal(adDenied.reason, REASON.APPLICABILITY_DOMAIN_FAIL);

  const refusals = svc.drainRefusals();
  assert.ok(refusals.length >= 3, 'refusals must be recorded');
  assert.ok(refusals.every((r) => typeof r.reason === 'string' && typeof r.at === 'number'));
}
