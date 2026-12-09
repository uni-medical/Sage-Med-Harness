// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name, inject,
  filterBenchmarkItems, deterministicSample, stripAbstracts,
  isDruggableBySymbol, pathPolarities, averagePolarity, betweennessCentrality,
  computeTargetGains, correctTargets,
  generateNumericDistractors, buildNumericOptions,
  evidenceGapTruth, gapDetectionRate, topKRecall,
  summarizeEvents, apply,
} from './index.mjs';

const SERVICE_NAME = 'deepevidenceEvalService';

test('plugin exports a pure extension contract', () => {
  assert.equal(name, 'deepevidence-eval-feedback');
  // 纯扩展服务：inject 为空，不替换 AgentFactory / agent-loop。
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

test('filterBenchmarkItems filters by subject/difficulty and image', () => {
  const items = [
    { id: 1, subject: 'Medicine', difficulty: 'Hard', requiresImage: false },
    { id: 2, subject: 'Medicine', difficulty: 'Hard', requiresImage: true },
    { id: 3, subject: 'Biology', difficulty: 'Hard', requiresImage: false },
  ];
  const out = filterBenchmarkItems(items, { subject: 'Medicine', difficulty: 'Hard', requireImage: false });
  assert.deepEqual(out.map((x) => x.id), [1]);
});

test('filterBenchmarkItems rejects non-array', () => {
  assert.throws(() => filterBenchmarkItems(null), TypeError);
});

test('deterministicSample is stable and bounded', () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8];
  const a = deterministicSample(items, 3, 42);
  const b = deterministicSample(items, 3, 42);
  assert.deepEqual(a, b);
  assert.equal(a.length, 3);
  assert.equal(new Set(a).size, 3);
});

test('deterministicSample still shuffles a complete sample', () => {
  const items = [1, 2, 3, 4];
  const sampled = deterministicSample(items, items.length, 7);
  assert.deepEqual([...sampled].sort((x, y) => x - y), items);
  assert.notDeepEqual(sampled, items, 'a full sample must not silently keep source order');
});

test('stripAbstracts removes field without mutating input', () => {
  const items = [{ id: 1, abstract: 'x' }];
  const out = stripAbstracts(items);
  assert.equal(out[0].abstract, undefined);
  assert.equal(items[0].abstract, 'x');
  assert.notEqual(out[0], items[0]);
});

test('isDruggableBySymbol rejects ribosomal symbols', () => {
  assert.equal(isDruggableBySymbol('RPL13'), false);
  assert.equal(isDruggableBySymbol('TNF'), true);
  assert.equal(isDruggableBySymbol(''), false);
});

test('pathPolarities multiplies edge weights', () => {
  const edges = [
    { from: 'A', to: 'B', weight: 1 },
    { from: 'B', to: 'D', weight: 1 },
    { from: 'A', to: 'C', weight: -1 },
    { from: 'C', to: 'D', weight: 1 },
  ];
  const ps = pathPolarities(edges, 'A', ['D']).sort();
  assert.deepEqual(ps, [-1, 1]);
  assert.equal(averagePolarity(edges, 'A', ['D']), 0);
});

test('pathPolarities traverses disease->gene records in both directions', () => {
  const edges = [
    { from: 'D', to: 'Y', weight: 1 },
    { from: 'Y', to: 'M', weight: 1 },
    { from: 'M', to: 'D', weight: 1 },
    { from: 'Y', to: 'N', weight: -1 },
    { from: 'N', to: 'D', weight: 1 },
  ];
  const ps = pathPolarities(edges, 'Y', ['D']).sort();
  assert.deepEqual(ps, [-1, 1, 1]);
  assert.equal(averagePolarity(edges, 'Y', ['D']), 1 / 3);
});

test('betweennessCentrality on a path graph', () => {
  const nodes = ['A', 'B', 'C'];
  const edges = [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }];
  const cb = betweennessCentrality(nodes, edges);
  assert.equal(cb.get('B'), 1);
  assert.equal(cb.get('A'), 0);
});

test('computeTargetGains assigns 0 to protective and non-druggable', () => {
  const nodes = ['TNF', 'IL10', 'RPL13', 'D'];
  const edges = [
    { from: 'TNF', to: 'D', weight: 1 },
    { from: 'IL10', to: 'D', weight: -1 },
    { from: 'RPL13', to: 'D', weight: 1 },
  ];
  const gains = computeTargetGains({ nodes, edges, endpoints: ['D'], candidates: ['TNF', 'IL10', 'RPL13'] });
  assert.equal(gains.get('TNF'), 2);
  assert.equal(gains.get('IL10'), 0);
  assert.equal(gains.get('RPL13'), 0);
  assert.deepEqual(correctTargets(gains), ['TNF']);
});

test('computeTargetGains separates strong, weak and non-druggable candidates', () => {
  const nodes = ['D', 'TNF', 'Y', 'M', 'N', 'RPL13'];
  const edges = [
    { from: 'D', to: 'TNF', weight: 1 },
    { from: 'D', to: 'Y', weight: 1 },
    { from: 'Y', to: 'M', weight: 1 },
    { from: 'M', to: 'D', weight: 1 },
    { from: 'Y', to: 'N', weight: -1 },
    { from: 'N', to: 'D', weight: 1 },
    { from: 'D', to: 'RPL13', weight: 1 },
  ];
  const gains = computeTargetGains({
    nodes,
    edges,
    endpoints: ['D'],
    candidates: ['TNF', 'Y', 'RPL13'],
    centralityTopFraction: 0.1,
  });
  assert.equal(gains.get('TNF'), 2);
  assert.equal(gains.get('Y'), 1);
  assert.equal(gains.get('RPL13'), 0);
  assert.deepEqual(correctTargets(gains), ['TNF']);
});

test('generateNumericDistractors respects bounds and excludes truth', () => {
  const d = generateNumericDistractors(268, { count: 4, seed: 3 });
  assert.equal(d.length, 4);
  assert.ok(!d.includes(268));
  for (const v of d) assert.ok(v >= 1 && v <= 100000);
});

test('buildNumericOptions marks correct letter', () => {
  const { options, answer } = buildNumericOptions(268, { count: 4, seed: 5 });
  assert.equal(options.length, 5);
  const chosen = options.find((o) => o.letter === answer);
  assert.equal(chosen.value, 268);
});

test('buildNumericOptions varies answer position with the seed', () => {
  const positions = new Set();
  for (let seed = 1; seed <= 8; seed++) {
    positions.add(buildNumericOptions(268, { count: 4, seed }).answer);
  }
  assert.ok(positions.size > 1, 'option order must depend on the seed');
  const again = buildNumericOptions(268, { count: 4, seed: 9 });
  assert.deepEqual(buildNumericOptions(268, { count: 4, seed: 9 }), again);
});

test('buildNumericOptions rejects invalid truth', () => {
  assert.throws(() => buildNumericOptions(0), TypeError);
  assert.throws(() => buildNumericOptions(10, { count: 0 }), TypeError);
  assert.throws(() => buildNumericOptions(10, { minRatio: 0 }), TypeError);
});

test('evidenceGapTruth is a deduplicating set difference', () => {
  assert.deepEqual(evidenceGapTruth(['1', '2', '3'], ['2']), ['1', '3']);
  assert.deepEqual(evidenceGapTruth(['100', '100', '200', '300'], ['200']), ['100', '300']);
});

test('gapDetectionRate and topKRecall', () => {
  const truth = ['10', '20', '30'];
  assert.equal(gapDetectionRate(['99', '10'], truth), 1);
  assert.equal(gapDetectionRate(['99'], truth), 0);
  assert.equal(topKRecall(['10', '20', '99'], truth, 30), 2 / 3);
  assert.equal(topKRecall([], truth, 30), 0);
});

test('gap metrics use an inclusive top-30 boundary', () => {
  const predicted = Array.from({ length: 31 }, (_, i) => 'p' + (i + 1));
  assert.equal(gapDetectionRate(predicted, ['p30']), 1);
  assert.equal(gapDetectionRate(predicted, ['p31']), 0);
  assert.equal(topKRecall(predicted, ['p30'], 30), 1);
  assert.equal(topKRecall(predicted, ['p31'], 30), 0);
  assert.equal(topKRecall(predicted, ['p1', 'p1'], 30), 1);
  assert.equal(topKRecall(predicted, [], 30), 0);
});

test('summarizeEvents counts repeated tool calls (legacy flat shape)', () => {
  const events = [
    { type: 'tool/call', args: { q: 'a' } },
    { type: 'tool/call', args: { q: 'a' } },
    { type: 'tool/error' },
  ];
  const s = summarizeEvents(events);
  assert.equal(s.toolCalls, 2);
  assert.equal(s.repeated, 1);
  assert.equal(s.failed, 1);
});

test('summarizeEvents reads the real session/event envelope', () => {
  const same = JSON.stringify({ command: 'printf same' });
  const events = [
    { type: 'tool/call', data: { turn: 0, step: 0, callId: 'c1', name: 'bash', arguments: same } },
    { type: 'tool/call', data: { turn: 0, step: 0, callId: 'c2', name: 'bash', arguments: same } },
    { type: 'tool/call', data: { turn: 0, step: 0, callId: 'c3', name: 'bash', arguments: JSON.stringify({ command: 'printf other' }) } },
    { type: 'tool/result', data: { turn: 0, step: 0, message: { isError: false } } },
    {
      type: 'tool/result',
      data: {
        turn: 0,
        step: 0,
        message: { isError: true },
        error: { name: 'ToolError', code: 'CHECK_FAILURE', reason: 'missing file' },
      },
    },
  ];
  assert.deepEqual(summarizeEvents(events), { toolCalls: 3, failed: 1, repeated: 1 });
});

test('summarizeEvents counts an isError message without a separate error payload', () => {
  const events = [{ type: 'tool/result', data: { message: { isError: true } } }];
  assert.deepEqual(summarizeEvents(events), { toolCalls: 0, failed: 1, repeated: 0 });
});

test('apply provides the service and subscribes to real session events', () => {
  // 单元级接线检查：只替换最小宿主接口，真实行为由 runtimeCheck 在宿主内验证。
  const provided = new Map();
  const listeners = [];
  const ctx = {
    provide(id, value) { provided.set(id, value); },
    on(event, listener) { listeners.push({ event, listener }); },
  };
  const service = apply(ctx, {});
  assert.equal(provided.get(SERVICE_NAME), service);
  assert.ok(listeners.some((entry) => entry.event === 'session/event'));

  const { listener } = listeners.find((entry) => entry.event === 'session/event');
  listener({ id: 's1' }, { type: 'tool/call', data: { arguments: '{"q":1}' } });
  listener({ id: 's1' }, { type: 'tool/call', data: { arguments: '{"q":1}' } });
  listener({ id: 's2' }, { type: 'tool/result', data: { error: { name: 'ToolError' } } });
  listener({ id: 's2' }, { type: 'tool/result', data: { message: { isError: false } } });
  listener(null, { type: 'tool/call', data: {} });
  listener({ id: 's2' }, { type: 'turn/start', data: {} });

  assert.equal(service.allEvents().filter((entry) => entry.sessionId === 's1').length, 2);
  assert.deepEqual(service.summary('s1'), { toolCalls: 2, failed: 0, repeated: 1 });
  assert.deepEqual(service.summary('s2'), { toolCalls: 0, failed: 1, repeated: 0 });
  assert.deepEqual(service.summary('missing'), { toolCalls: 0, failed: 0, repeated: 0 });
});

function serviceFrom(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    const service = ctx.reflect.get(SERVICE_NAME);
    if (service) return service;
  }
  if (ctx && typeof ctx.get === 'function') {
    const service = ctx.get(SERVICE_NAME);
    if (service) return service;
  }
  if (ctx && ctx[SERVICE_NAME]) return ctx[SERVICE_NAME];
  return undefined;
}

function toolResultMessage(callId, value, failed = false) {
  return {
    id: 'result-' + callId,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [{ type: 'text', text: value }],
    ...(failed ? { isError: true } : {}),
  };
}

async function appendEvent(session, type, data, opts) {
  const result = opts ? session.append(type, data, opts) : session.append(type, data);
  if (result && typeof result.then === 'function') await result;
}

async function settle(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return predicate();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// 真实宿主行为检查：使用 Profile 已安装的实例（ctx.reflect.get），不重复 apply。
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'runtimeCheck requires real sessions');
  const service = serviceFrom(ctx);
  assert.ok(service && typeof service === 'object', SERVICE_NAME + ' must be provided on the real context');
  for (const method of ['record', 'allEvents', 'summary', 'computeTargetGains', 'buildNumericOptions']) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + ' missing method ' + method);
  }

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'a real session is required');

  const same = JSON.stringify({ command: 'printf runtime-ok' });
  await appendEvent(session, 'tool/call', { turn: 0, step: 0, callId: 'rt-call-1', name: 'bash', arguments: same });
  await appendEvent(session, 'tool/call', { turn: 0, step: 0, callId: 'rt-call-2', name: 'bash', arguments: same });
  await appendEvent(session, 'tool/call', {
    turn: 0,
    step: 0,
    callId: 'rt-call-3',
    name: 'bash',
    arguments: JSON.stringify({ command: 'printf runtime-other' }),
  });
  await appendEvent(session, 'tool/result', { turn: 0, step: 0, message: toolResultMessage('rt-call-1', 'ok') }, { surfaceOp: 'append' });
  await appendEvent(session, 'tool/result', { turn: 0, step: 0, message: toolResultMessage('rt-call-2', 'ok') }, { surfaceOp: 'append' });
  await appendEvent(session, 'tool/result', {
    turn: 0,
    step: 0,
    message: toolResultMessage('rt-call-3', 'failed', true),
    error: { name: 'ToolError', code: 'RUNTIME_CHECK', reason: 'intentional runtime-check failure' },
  }, { surfaceOp: 'append' });

  await settle(() => service.allEvents().filter((entry) => entry.sessionId === session.id).length >= 6, 3000);
  assert.ok(
    service.allEvents().filter((entry) => entry.sessionId === session.id).length >= 6,
    'service must observe the six real host events'
  );
  assert.deepEqual(service.summary(session.id), { toolCalls: 3, failed: 1, repeated: 1 });
  assert.deepEqual(service.summary('runtime-missing-session'), { toolCalls: 0, failed: 0, repeated: 0 });

  const gains = service.computeTargetGains({
    nodes: ['TNF', 'IL10', 'D'],
    edges: [{ from: 'TNF', to: 'D', weight: 1 }, { from: 'IL10', to: 'D', weight: -1 }],
    endpoints: ['D'],
    candidates: ['TNF', 'IL10'],
  });
  assert.equal(gains.get('TNF'), 2);
  assert.equal(gains.get('IL10'), 0);

  const built = service.buildNumericOptions(268, { count: 4, seed: 9 });
  assert.equal(built.options.find((option) => option.letter === built.answer).value, 268);

  assert.throws(() => service.buildNumericOptions(-1), TypeError);
  assert.throws(() => service.gapDetectionRate(null, []), TypeError);
}