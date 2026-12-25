// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, REQ_TYPES, ROUTES, selectRoute, createRoutingEngine } from './index.mjs';

test('module contract', () => {
  assert.equal(name, 'fracmas-langgraph-routing');
  assert.equal(inject.length, 0);
});

test('positive', async () => {
  const calls = { direct: 0, pipeline: 0 };
  const engine = createRoutingEngine({
    enabled: true,
    directHandler: (request) => {
      calls.direct += 1;
      return { synthetic: 'direct', requestId: request.requestId };
    },
    verifiedPipeline: (request) => {
      calls.pipeline += 1;
      return { synthetic: 'verified', requestId: request.requestId };
    }
  });

  const admin = await engine.handle({ requestId: 'pos-admin', requestType: REQ_TYPES.ADMIN });
  assert.equal(admin.state, 'administrative-direct');
  assert.equal(admin.route, ROUTES.ADMIN);
  assert.equal(admin.blockDirectLlm, false);
  assert.equal(admin.allowDirectLlm, false);
  assert.equal(admin.action, 'direct');
  assert.equal(admin.ok, true);
  assert.equal(calls.direct, 1);
  assert.equal(calls.pipeline, 0);

  const radiograph = await engine.handle({ requestId: 'pos-radiograph', requestType: REQ_TYPES.RADIOGRAPH });
  assert.equal(radiograph.state, 'radiograph-verified');
  assert.equal(radiograph.route, ROUTES.RADIOGRAPH);
  assert.equal(radiograph.blockDirectLlm, true);
  assert.equal(radiograph.allowDirectLlm, false);
  assert.equal(radiograph.action, 'verified-pipeline');
  assert.equal(radiograph.ok, true);
  assert.equal(calls.direct, 1);
  assert.equal(calls.pipeline, 1);
});

test('negative', async () => {
  const calls = { direct: 0, pipeline: 0 };
  const engine = createRoutingEngine({
    enabled: false,
    directHandler: () => { calls.direct += 1; },
    verifiedPipeline: () => { calls.pipeline += 1; }
  });

  const admin = await engine.handle({ requestId: 'neg-admin', requestType: REQ_TYPES.ADMIN });
  const radiograph = await engine.handle({ requestId: 'neg-radiograph', requestType: REQ_TYPES.RADIOGRAPH });

  for (const record of [admin, radiograph]) {
    assert.equal(record.route, ROUTES.HOST_DEFAULT);
    assert.equal(record.state, 'host-default-uncontrolled');
    assert.equal(record.blockDirectLlm, false);
    assert.equal(record.allowDirectLlm, true);
    assert.equal(record.action, 'none');
  }
  assert.equal(calls.direct, 0);
  assert.equal(calls.pipeline, 0);
});

test('missing or unknown request type halts without callbacks', async () => {
  let calls = 0;
  const engine = createRoutingEngine({
    enabled: true,
    directHandler: () => { calls += 1; },
    verifiedPipeline: () => { calls += 1; }
  });

  const missing = await engine.handle({ requestId: 'halt-missing' });
  assert.equal(missing.state, 'halted');
  assert.equal(missing.route, ROUTES.HALTED);
  assert.equal(missing.blockDirectLlm, true);
  assert.equal(missing.allowDirectLlm, false);
  assert.equal(missing.action, 'none');
  assert.equal(missing.reason, 'request-type-required');

  const unknown = await engine.handle({ requestId: 'halt-unknown', requestType: 'other' });
  assert.equal(unknown.route, ROUTES.HALTED);
  assert.equal(unknown.blockDirectLlm, true);
  assert.equal(unknown.action, 'none');
  assert.equal(unknown.reason, 'unknown-request-type');
  assert.equal(calls, 0);
});

test('radiograph without verified pipeline blocks and never calls direct handler', async () => {
  let directCalls = 0;
  const engine = createRoutingEngine({
    enabled: true,
    directHandler: () => { directCalls += 1; }
  });

  const record = await engine.handle({ requestId: 'no-pipeline', requestType: REQ_TYPES.RADIOGRAPH });
  assert.equal(record.route, ROUTES.RADIOGRAPH);
  assert.equal(record.blockDirectLlm, true);
  assert.equal(record.action, 'blocked');
  assert.equal(record.ok, false);
  assert.equal(record.reason, 'verified-pipeline-unregistered');
  assert.equal(directCalls, 0);
});

test('administrative without direct handler never calls verified pipeline', async () => {
  let pipelineCalls = 0;
  const engine = createRoutingEngine({
    enabled: true,
    verifiedPipeline: () => { pipelineCalls += 1; }
  });

  const record = await engine.handle({ requestId: 'no-direct', requestType: REQ_TYPES.ADMIN });
  assert.equal(record.route, ROUTES.ADMIN);
  assert.equal(record.action, 'blocked');
  assert.equal(record.ok, false);
  assert.equal(record.reason, 'direct-handler-unregistered');
  assert.equal(pipelineCalls, 0);
});

test('verified pipeline failure does not fall back to direct handler', async () => {
  let directCalls = 0;
  const engine = createRoutingEngine({
    enabled: true,
    directHandler: () => { directCalls += 1; },
    verifiedPipeline: () => { throw new Error('synthetic pipeline failure'); }
  });

  const record = await engine.handle({ requestId: 'pipeline-error', requestType: REQ_TYPES.RADIOGRAPH });
  assert.equal(record.route, ROUTES.RADIOGRAPH);
  assert.equal(record.blockDirectLlm, true);
  assert.equal(record.action, 'verified-pipeline');
  assert.equal(record.ok, false);
  assert.equal(record.reason, 'verified-pipeline-error');
  assert.equal(directCalls, 0);
});

test('routing requires explicit boolean enabled and request object', async () => {
  const haltedConfig = selectRoute({ requestType: REQ_TYPES.ADMIN }, 'yes');
  assert.equal(haltedConfig.state, 'halted');
  assert.equal(haltedConfig.blockDirectLlm, true);
  assert.equal(haltedConfig.reason, 'enabled-flag-required');

  const missingRequest = selectRoute(null, true);
  assert.equal(missingRequest.route, ROUTES.HALTED);
  assert.equal(missingRequest.reason, 'request-required');

  let calls = 0;
  const engine = createRoutingEngine({ enabled: true, directHandler: () => { calls += 1; } });
  const missingId = await engine.handle({ requestType: REQ_TYPES.ADMIN });
  assert.equal(missingId.requestId, null);
  assert.equal(missingId.action, 'none');
  assert.equal(calls, 0);
});

test('same input produces the same transition', () => {
  const request = { requestId: 'det-1', requestType: REQ_TYPES.RADIOGRAPH };
  const first = selectRoute(request, true);
  const second = selectRoute(request, true);
  assert.equal(first.state, second.state);
  assert.equal(first.route, second.route);
  assert.equal(first.blockDirectLlm, second.blockDirectLlm);
  assert.equal(first.allowDirectLlm, second.allowDirectLlm);
  assert.equal(first.reason, second.reason);
  assert.equal(first.route, ROUTES.RADIOGRAPH);
  assert.equal(first.blockDirectLlm, true);

  const admin = selectRoute({ requestId: 'det-2', requestType: REQ_TYPES.ADMIN }, true);
  assert.equal(admin.route, ROUTES.ADMIN);
  assert.equal(admin.blockDirectLlm, false);
});

export async function runtimeCheck(ctx, assert) {
  const routing = ctx.reflect.get('fracmasRouting');
  assert.ok(routing, 'fracmasRouting service must be registered');
  assert.equal(typeof routing.handle, 'function');
  assert.equal(typeof routing.getRunState, 'function');

  const previousEnabled = routing.getEnabled();
  let directSaved = false;
  let pipelineSaved = false;
  let previousDirect = null;
  let previousPipeline = null;
  const tag = globalThis.crypto.randomUUID();
  const adminId = 'runtime-admin-' + tag;
  const radiographId = 'runtime-radiograph-' + tag;
  const disabledId = 'runtime-disabled-' + tag;
  const calls = { direct: 0, pipeline: 0 };

  try {
    previousDirect = routing.registerDirectHandler(() => {
      calls.direct += 1;
      return { synthetic: 'direct' };
    });
    directSaved = true;
    previousPipeline = routing.registerVerifiedPipeline(() => {
      calls.pipeline += 1;
      return { synthetic: 'verified' };
    });
    pipelineSaved = true;
    routing.setEnabled(true);

    const admin = await routing.handle({ requestId: adminId, requestType: REQ_TYPES.ADMIN });
    assert.equal(admin.state, 'administrative-direct');
    assert.equal(admin.route, ROUTES.ADMIN);
    assert.equal(admin.blockDirectLlm, false);
    assert.equal(admin.allowDirectLlm, false);
    assert.equal(admin.action, 'direct');
    assert.equal(admin.ok, true);
    assert.equal(calls.direct, 1);
    assert.equal(calls.pipeline, 0);
    const adminState = routing.getRunState(adminId);
    assert.ok(adminState);
    assert.equal(adminState.action, 'direct');

    const radiograph = await routing.handle({ requestId: radiographId, requestType: REQ_TYPES.RADIOGRAPH });
    assert.equal(radiograph.state, 'radiograph-verified');
    assert.equal(radiograph.route, ROUTES.RADIOGRAPH);
    assert.equal(radiograph.blockDirectLlm, true);
    assert.equal(radiograph.allowDirectLlm, false);
    assert.equal(radiograph.action, 'verified-pipeline');
    assert.equal(radiograph.ok, true);
    assert.equal(calls.direct, 1);
    assert.equal(calls.pipeline, 1);
    const radiographState = routing.getRunState(radiographId);
    assert.ok(radiographState);
    assert.equal(radiographState.blockDirectLlm, true);

    routing.setEnabled(false);
    const disabled = await routing.handle({ requestId: disabledId, requestType: REQ_TYPES.RADIOGRAPH });
    assert.equal(disabled.state, 'host-default-uncontrolled');
    assert.equal(disabled.route, ROUTES.HOST_DEFAULT);
    assert.equal(disabled.blockDirectLlm, false);
    assert.equal(disabled.allowDirectLlm, true);
    assert.equal(disabled.action, 'none');
    assert.equal(calls.direct, 1);
    assert.equal(calls.pipeline, 1);
  } finally {
    routing.setEnabled(previousEnabled);
    if (directSaved) routing.registerDirectHandler(previousDirect);
    if (pipelineSaved) routing.registerVerifiedPipeline(previousPipeline);
    routing.clearRunState(adminId);
    routing.clearRunState(radiographId);
    routing.clearRunState(disabledId);
  }
}
