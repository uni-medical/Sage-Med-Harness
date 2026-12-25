export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  const guard = ctx.reflect.get('samePoolRouteGuard');
  assert.ok(guard && typeof guard.setEnabled === 'function' && typeof guard.isEnabled === 'function' && typeof guard.records === 'function' && typeof guard.clear === 'function', 'samePoolRouteGuard service must be provided');

  const uid = globalThis.crypto.randomUUID().split('-').join('');
  const sensorToolName = 'same_pool_route_guard_sensor_' + uid;
  let executedCount = 0;
  const seenArgs = [];
  const disposer = ctx.tools.register({
    name: sensorToolName,
    description: 'synthetic sensor used only by same-pool-route-guard runtimeCheck',
    parameters: {
      type: 'object',
      properties: {
        route: { type: 'string' },
        marker: { type: 'string' }
      },
      required: ['route']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executedCount += 1;
      seenArgs.push(args);
      return { sensor: true, route: args.route, marker: args.marker };
    }
  });

  const callSensor = async (route) => {
    const callId = sensorToolName + '_' + route + '_' + globalThis.crypto.randomUUID().split('-').join('');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: sensorToolName, arguments: JSON.stringify({ route, marker: uid }) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'sensor tool result must be present');
    return hit.result;
  };

  const wasEnabled = guard.isEnabled();
  try {
    guard.setEnabled(true);
    guard.clear();

    // boundary/rejection path: a disallowed route must not enter execute and must not be recorded.
    const blocked = await callSensor('fulltext');
    assert.equal(executedCount, 0, 'blocked route must not reach sensor execute');
    assert.deepEqual(guard.records(), [], 'blocked route must not appear in access records');
    assert.equal(blocked.isError, true, 'blocked route must return a guarded error');

    // normal path: allowed route executes exactly once and is recorded.
    const allowed = await callSensor('title');
    assert.equal(allowed.isError, false, allowed.error?.message);
    assert.equal(allowed.value.route, 'title', 'allowed route reaches sensor execute');
    assert.equal(executedCount, 1, 'allowed route executes exactly once');
    assert.deepEqual(guard.records().map((record) => record.route), ['title'], 'allowed route is recorded');

    // negative control: disable guard, the same previously blocked route must now execute and be recorded.
    guard.setEnabled(false);
    guard.clear();
    const open = await callSensor('fulltext');
    assert.equal(open.isError, false, open.error?.message);
    assert.equal(open.value.route, 'fulltext', 'disabled guard lets the same route reach sensor execute');
    assert.equal(executedCount, 2, 'disabled guard executes the previously blocked route');
    assert.deepEqual(guard.records().map((record) => record.route), ['fulltext'], 'disabled access is recorded as route trace');

    // Every allowed route reaches the sensor when guard enabled.
    guard.setEnabled(true);
    guard.clear();
    for (const route of ['plain-search', 'title', 'abstract', 'year']) {
      const r = await callSensor(route);
      assert.equal(r.isError, false, 'allowed route ' + route + ' must execute: ' + (r.error?.message ?? ''));
    }
    assert.equal(executedCount, 6, 'exactly one execution per allowed route');
    assert.deepEqual(guard.records().map((record) => record.route), ['plain-search', 'title', 'abstract', 'year'], 'allowed routes recorded in order');
  } finally {
    guard.setEnabled(wasEnabled);
    guard.clear();
    if (typeof disposer === 'function') {
      const resultOfDispose = disposer();
      if (resultOfDispose && typeof resultOfDispose.then === 'function') await resultOfDispose;
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }
  const guard = ctx.reflect.get('samePoolRouteGuard');
  assert.ok(guard && typeof guard.setEnabled === 'function' && typeof guard.records === 'function', 'samePoolRouteGuard service must be provided');

  const uid = globalThis.crypto.randomUUID().split('-').join('');
  const sensorToolName = 'same_pool_route_guard_agent_sensor_' + uid;
  let executedCount = 0;
  const disposer = ctx.tools.register({
    name: sensorToolName,
    description: 'synthetic sensor used only by same-pool-route-guard integrationCheck',
    parameters: {
      type: 'object',
      properties: {
        route: { type: 'string' },
        marker: { type: 'string' }
      },
      required: ['route']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executedCount += 1;
      return { sensor: true, route: args.route, marker: args.marker };
    }
  });

  const wasEnabled = guard.isEnabled();
  try {
    guard.setEnabled(true);
    guard.clear();

    const blockedResult = await runTask({
      prompt: 'Call the route sensor tool with route fulltext, then report completion.',
      responses: [
        { tool: sensorToolName, arguments: { route: 'fulltext', marker: uid } },
        'done'
      ]
    });
    assert.ok(blockedResult.requests.length >= 2, 'guard-enabled task must complete');
    const blockedCall = blockedResult.events.find((e) => e.type === 'tool/call' && e.data.name === sensorToolName);
    assert.ok(blockedCall?.data?.callId, 'blocked tool call event must exist');
    const blockedMessage = blockedResult.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === blockedCall.data.callId)?.data?.message;
    assert.ok(blockedMessage, 'blocked tool result event must exist');
    assert.equal(blockedMessage.isError, true, 'blocked route in agent turn must return guarded error');
    assert.equal(executedCount, 0, 'blocked route must not execute during agent turn');
    assert.deepEqual(guard.records(), [], 'blocked route must not appear in access records');

    guard.setEnabled(false);
    guard.clear();

    const openResult = await runTask({
      prompt: 'Call the route sensor tool with route fulltext, then report completion.',
      responses: [
        { tool: sensorToolName, arguments: { route: 'fulltext', marker: uid } },
        'done'
      ]
    });
    assert.ok(openResult.requests.length >= 2, 'guard-disabled task must complete');
    const openCall = openResult.events.find((e) => e.type === 'tool/call' && e.data.name === sensorToolName);
    assert.ok(openCall?.data?.callId, 'open tool call event must exist');
    const openMessage = openResult.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === openCall.data.callId)?.data?.message;
    assert.ok(openMessage, 'open tool result event must exist');
    assert.notEqual(openMessage.isError, true, 'disabled guard must let the route reach sensor execute');
    const unwrap = (raw) => {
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
    };
    const openPayload = unwrap(openMessage.content);
    assert.equal(openPayload.route, 'fulltext', 'disabled guard delivers route result');
    assert.equal(executedCount, 1, 'disabled guard executes the previously blocked route');
    assert.deepEqual(guard.records().map((record) => record.route), ['fulltext'], 'disabled access is recorded as route trace');
  } finally {
    guard.setEnabled(wasEnabled);
    guard.clear();
    if (typeof disposer === 'function') {
      const resultOfDispose = disposer();
      if (resultOfDispose && typeof resultOfDispose.then === 'function') await resultOfDispose;
    }
  }
}
