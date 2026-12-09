// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStartMessage,
  buildAppendMessage,
  assembleRecord,
  missingCoreFields,
  groupByRun,
  buildEventTree,
  createCollector,
  createLinkService,
  apply,
  name,
  inject,
} from './index.mjs';

const baseStart = () => ({
  model: { id: 'BEACON', version: '1.0' },
  user: { id: 'ICU-Orchestrator' },
  target: { id: 'MRN-1' },
  inputs: { hr: 72 },
});

test('name and inject are exported', () => {
  assert.equal(name, 'medlog-event-link');
  assert.deepEqual(inject, []);
});

test('buildStartMessage generates eventId and protocol version', () => {
  const out = buildStartMessage(baseStart(), { eventId: 'e1' });
  assert.equal(out.eventId, 'e1');
  assert.equal(out.record.header.medlogVersion, '0.0.1');
  assert.equal(out.record.header.eventId, 'e1');
  assert.equal(out.runId, null);
  assert.equal(out.parentEventId, null);
  assert.equal(out.record.model.id, 'BEACON');
  assert.equal(out.record.inputs.hr, 72);
});

test('buildStartMessage carries runId and parentEventId', () => {
  const out = buildStartMessage(baseStart(), {
    eventId: 'e2',
    runId: 'run-1',
    parentEventId: 'e1',
  });
  assert.equal(out.record.header.runId, 'run-1');
  assert.equal(out.record.header.parentEventId, 'e1');
});

test('buildStartMessage rejects missing model.id', () => {
  assert.throws(
    () => buildStartMessage({ model: {}, user: { id: 'u' }, inputs: {} }),
    /model.id/,
  );
});

test('buildStartMessage rejects non-object inputs', () => {
  assert.throws(
    () => buildStartMessage({ model: { id: 'm' }, user: { id: 'u' }, inputs: 'x' }),
    /inputs/,
  );
});

test('buildStartMessage rejects empty eventId', () => {
  assert.throws(() => buildStartMessage(baseStart(), { eventId: '' }), /eventId/);
});

test('buildAppendMessage accepts allowed fields', () => {
  const out = buildAppendMessage({ eventId: 'e1', field: 'outputs', payload: { risk: 0.8 } });
  assert.equal(out.field, 'outputs');
  assert.equal(out.payload.risk, 0.8);
});

test('buildAppendMessage rejects header field', () => {
  assert.throws(
    () => buildAppendMessage({ eventId: 'e1', field: 'header', payload: {} }),
    /field must be one of/,
  );
});

test('buildAppendMessage rejects missing eventId', () => {
  assert.throws(
    () => buildAppendMessage({ field: 'outputs', payload: {} }),
    /eventId/,
  );
});

test('assembleRecord merges fragments in order', () => {
  const start = buildStartMessage(baseStart(), { eventId: 'e1' }).record;
  const rec = assembleRecord(start, [
    { field: 'outputs', payload: { risk: 0.8 } },
    { field: 'outputs', payload: { label: 'alarm' } },
    { field: 'feedback', payload: { rating: 4 } },
  ]);
  assert.deepEqual(rec.outputs, { risk: 0.8, label: 'alarm' });
  assert.deepEqual(rec.feedback, { rating: 4 });
});

test('assembleRecord rejects invalid fragment field', () => {
  const start = buildStartMessage(baseStart(), { eventId: 'e1' }).record;
  assert.throws(
    () => assembleRecord(start, [{ field: 'model', payload: {} }]),
    /fragment.field/,
  );
});

test('missingCoreFields reports absent fields', () => {
  const start = buildStartMessage(baseStart(), { eventId: 'e1' }).record;
  const missing = missingCoreFields(start);
  assert.deepEqual(missing, ['artifacts', 'outputs', 'outcomes', 'feedback']);
});

test('missingCoreFields returns empty when complete', () => {
  const start = buildStartMessage(baseStart(), { eventId: 'e1' }).record;
  const rec = assembleRecord(start, [
    { field: 'artifacts', payload: {} },
    { field: 'outputs', payload: {} },
    { field: 'outcomes', payload: {} },
    { field: 'feedback', payload: {} },
  ]);
  assert.deepEqual(missingCoreFields(rec), []);
});

test('groupByRun groups records by runId', () => {
  const a = buildStartMessage(baseStart(), { eventId: 'e1', runId: 'r1' }).record;
  const b = buildStartMessage(baseStart(), { eventId: 'e2', runId: 'r1' }).record;
  const c = buildStartMessage(baseStart(), { eventId: 'e3' }).record;
  const groups = groupByRun([a, b, c]);
  assert.equal(groups.get('r1').length, 2);
  assert.equal(groups.get(null).length, 1);
});

test('buildEventTree links children to parents', () => {
  const root = buildStartMessage(baseStart(), { eventId: 'e1' }).record;
  const child = buildStartMessage(baseStart(), { eventId: 'e2', parentEventId: 'e1' }).record;
  const tree = buildEventTree([root, child]);
  assert.deepEqual(tree.get('e1'), ['e2']);
  assert.deepEqual(tree.get('e2'), []);
});

test('createCollector retries then records failure', async () => {
  let calls = 0;
  const collector = createCollector(async () => {
    calls += 1;
    throw new Error('boom');
  }, { maxRetries: 1 });
  const ok = await collector.write({ kind: 'start' });
  assert.equal(ok, false);
  assert.equal(calls, 2);
  assert.equal(collector.failed().length, 1);
});

test('createCollector succeeds on first try', async () => {
  const seen = [];
  const collector = createCollector(async (m) => { seen.push(m); });
  const ok = await collector.write({ kind: 'start' });
  assert.equal(ok, true);
  assert.equal(seen.length, 1);
});

test('createCollector rejects write after close', () => {
  const collector = createCollector(async () => {});
  collector.close();
  assert.throws(() => collector.write({ kind: 'start' }), /closed/);
});

test('createLinkService start/append/get roundtrip', async () => {
  const seen = [];
  const collector = createCollector(async (m) => { seen.push(m); });
  const svc = createLinkService(collector);
  const { eventId } = svc.start(baseStart(), { eventId: 'e1', runId: 'r1' });
  svc.append({ eventId, field: 'outputs', payload: { risk: 0.8 } });
  await collector.drain();
  const rec = svc.get(eventId);
  assert.equal(rec.outputs.risk, 0.8);
  assert.equal(rec.header.runId, 'r1');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].kind, 'start');
  assert.equal(seen[1].kind, 'append');
});

test('createLinkService rejects append to unknown event', () => {
  const collector = createCollector(async () => {});
  const svc = createLinkService(collector);
  assert.throws(
    () => svc.append({ eventId: 'nope', field: 'outputs', payload: {} }),
    /unknown eventId/,
  );
});

test('apply registers service via ctx.provide', () => {
  const provided = {};
  const ctx = {
    provide(n, v) { provided[n] = v; },
    effect(fn) { fn(); },
  };
  const svc = apply(ctx, {});
  assert.equal(provided.medlogEventLink, svc);
  assert.equal(typeof svc.start, 'function');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  // 宿主真实 Profile 中插件已加载时，直接核验真实服务，避免重复注册同名 service；
  // 未加载时才在本地 ctx 上装配一份新实例（不向宿主 context 转发 provide）。
  let svc = null;
  try {
    svc = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('medlogEventLink') : null;
  } catch {
    svc = null;
  }
  if (!svc || typeof svc.start !== 'function') {
    const provided = {};
    const local = {
      provide(n, v) { provided[n] = v; },
      effect(fn) { return typeof fn === 'function' ? fn() : undefined; },
    };
    svc = apply(local, {});
    assert.equal(provided.medlogEventLink, svc, 'service must be provided under prefixed name');
  }

  const { eventId, runId } = svc.start({
    model: { id: 'runtime-model', version: '0.0.1' },
    user: { id: 'runtime-user' },
    target: { id: 'runtime-target' },
    inputs: { hr: 72 },
  }, { runId: 'runtime-run' });
  assert.ok(eventId, 'eventId must be generated');
  assert.equal(runId, 'runtime-run');

  svc.append({ eventId, field: 'outputs', payload: { risk: 0.42 } });
  const rec = svc.get(eventId);
  assert.equal(rec.outputs.risk, 0.42, 'appended output must be visible');
  assert.equal(rec.header.runId, 'runtime-run');

  let rejected = false;
  try {
    svc.append({ eventId: 'missing-event', field: 'outputs', payload: {} });
  } catch (err) {
    rejected = true;
  }
  assert.equal(rejected, true, 'unknown eventId must be rejected');

  let badField = false;
  try {
    svc.append({ eventId, field: 'header', payload: {} });
  } catch (err) {
    badField = true;
  }
  assert.equal(badField, true, 'non-appendable field must be rejected');
}

// ---------------------------------------------------------------------------
// 真实拦截路径：宿主 `llm/stream` waterfall 上的模型调用必须进入事件链
// ---------------------------------------------------------------------------

function createFakeHost(config = {}) {
  const provided = {};
  const listeners = new Map();
  const ctx = {
    provide(n, v) { provided[n] = v; },
    on(n, fn) { listeners.set(n, fn); return () => listeners.delete(n); },
    effect(fn) { fn(); },
  };
  const svc = apply(ctx, config);
  return { ctx, provided, listeners, svc };
}

async function drive(listener, options, chunks) {
  let nextCalls = 0;
  const iterable = listener(options, () => {
    nextCalls += 1;
    return (async function* emit() { yield* chunks; })();
  });
  const forwarded = [];
  for await (const chunk of iterable) forwarded.push(chunk);
  return { forwarded, nextCalls, iterable };
}

function textOptions(overrides = {}) {
  return {
    provider: 'deterministic',
    model: 'deterministic-integration-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'MEDLOG-ACCEPT-ONE-nonce1' }] }],
    sessionId: 'session-alpha',
    toolHistory: { tools: [] },
    ...overrides,
  };
}

const textChunks = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'finish', reason: { kind: 'stop' } },
];

const toolCallChunks = (id, toolName, answerText) => [
  { type: 'block-start', index: 0, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 0, id, name: toolName, argumentsDelta: '{"q":' },
  { type: 'tool-call-delta', index: 0, argumentsDelta: '1}' },
  {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name: toolName, arguments: '{"q":1}' },
  },
  { type: 'block-end', index: 1, block: { type: 'text', text: answerText } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];

test('apply hooks the real llm/stream waterfall', () => {
  const { listeners, provided, svc } = createFakeHost({});
  assert.equal(typeof listeners.get('llm/stream'), 'function');
  assert.equal(provided.medlogEventLink, svc);
});

test('a real model call is recorded with header, model, user, inputs and outputs', async () => {
  const { listeners, svc } = createFakeHost({});
  const listener = listeners.get('llm/stream');
  const options = textOptions();
  const chunks = textChunks('MEDLOG-ANSWER-ONE-nonce1');
  const { forwarded, nextCalls } = await drive(listener, options, chunks);

  assert.equal(nextCalls, 1, 'next() must be called exactly once');
  assert.deepEqual(forwarded, chunks, 'every chunk must be forwarded unchanged');

  const ids = svc.list();
  assert.equal(ids.length, 1, 'one model call yields exactly one event');
  const record = svc.get(ids[0]);
  assert.equal(record.header.medlogVersion, '0.0.1');
  assert.ok(record.header.eventId);
  assert.ok(record.header.timestamp);
  assert.equal(typeof record.header.runId, 'string');
  assert.ok(record.header.runId.length > 0);
  assert.equal(record.header.parentEventId, undefined);
  assert.equal(record.model.id, 'deterministic-integration-model');
  assert.equal(record.model.provider, 'deterministic');
  assert.equal(record.user.id, 'dsh-agent-loop');
  assert.equal(record.user.sessionId, 'session-alpha');
  assert.match(JSON.stringify(record.inputs), /MEDLOG-ACCEPT-ONE-nonce1/);
  assert.equal(record.outputs.text, 'MEDLOG-ANSWER-ONE-nonce1');
  assert.equal(record.outcomes.status, 'completed');
  assert.equal(record.outcomes.finishReason.kind, 'stop');
});

test('tool continuation calls share run_id and expose a resolvable parent_event_id', async () => {
  const { listeners, svc } = createFakeHost({});
  const listener = listeners.get('llm/stream');

  await drive(listener, textOptions(), toolCallChunks('call-1', 'lookup', 'let me check'));
  await drive(
    listener,
    textOptions({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'MEDLOG-ACCEPT-ONE-nonce1' }] },
        { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'MEDLOG-TOOL-OUT-nonce1' }] },
      ],
    }),
    textChunks('MEDLOG-ANSWER-TWO-nonce1'),
  );

  const ids = svc.list();
  assert.equal(ids.length, 2);
  const first = svc.get(ids[0]);
  const second = svc.get(ids[1]);

  assert.ok(first.header.runId, 'first call opens the run');
  assert.equal(first.header.parentEventId, undefined);
  assert.equal(second.header.runId, first.header.runId, 'continuation must reuse run_id');
  assert.equal(second.header.parentEventId, first.header.eventId, 'continuation must point at its parent');
  assert.ok(svc.get(second.header.parentEventId), 'parent must be resolvable');
  assert.match(JSON.stringify(second.inputs), /MEDLOG-TOOL-OUT-nonce1/);

  assert.equal(first.artifacts.toolCalls.length, 1);
  assert.equal(first.artifacts.toolCalls[0].name, 'lookup');
  assert.equal(first.artifacts.toolCalls[0].arguments, '{"q":1}');
  assert.equal(first.outcomes.status, 'completed');
  assert.equal(first.outcomes.finishReason.kind, 'tool-calls');
  assert.equal(second.outcomes.status, 'completed');
});

test('host auxiliary calls (purpose-tagged) do not join the agent run chain', async () => {
  const { listeners, svc } = createFakeHost({});
  const listener = listeners.get('llm/stream');

  await drive(listener, textOptions({ purpose: 'session-title' }), textChunks('title'));
  assert.equal(svc.list().length, 0, 'auxiliary calls are not part of the inference chain');

  await drive(listener, textOptions({ purpose: 'auto-review' }), textChunks('review'));
  assert.equal(svc.list().length, 0);

  await drive(listener, textOptions(), textChunks('MEDLOG-ANSWER-ONE-nonce1'));
  const ids = svc.list();
  assert.equal(ids.length, 1);
  assert.equal(svc.get(ids[0]).header.parentEventId, undefined);
});

test('includeAuxiliary opt-in records purpose-tagged calls', async () => {
  const { listeners, svc } = createFakeHost({ includeAuxiliary: true });
  await drive(listeners.get('llm/stream'), textOptions({ purpose: 'compaction' }), textChunks('c'));
  assert.equal(svc.list().length, 1);
  assert.equal(svc.get(svc.list()[0]).model.id, 'deterministic-integration-model');
});

test('a failing stream is recorded as failed and the original error is rethrown', async () => {
  const { listeners, svc } = createFakeHost({});
  const listener = listeners.get('llm/stream');
  const boom = new Error('upstream boom');
  const chunks = [{ type: 'text-delta', index: 0, text: 'partial' }];

  let nextCalls = 0;
  const iterable = listener(textOptions(), () => {
    nextCalls += 1;
    return (async function* emit() {
      yield chunks[0];
      throw boom;
    })();
  });

  await assert.rejects(async () => {
    for await (const chunk of iterable) void chunk;
  }, (err) => err === boom);

  assert.equal(nextCalls, 1);
  const record = svc.get(svc.list()[0]);
  assert.equal(record.outcomes.status, 'failed');
  assert.equal(record.outcomes.error.message, 'upstream boom');
  assert.equal(record.outputs.text, 'partial', 'partial output is still recorded');
});

test('an aborted finish reason is recorded as aborted', async () => {
  const { listeners, svc } = createFakeHost({});
  const chunks = [
    { type: 'text-delta', index: 0, text: 'cut' },
    { type: 'finish', reason: { kind: 'aborted' } },
  ];
  await drive(listeners.get('llm/stream'), textOptions(), chunks);
  const record = svc.get(svc.list()[0]);
  assert.equal(record.outcomes.status, 'aborted');
});

test('a throwing sink never breaks the model stream', async () => {
  const { listeners, svc } = createFakeHost({
    sink: async () => { throw new Error('sink down'); },
    maxRetries: 1,
  });
  const chunks = textChunks('still delivered');
  const { forwarded } = await drive(listeners.get('llm/stream'), textOptions(), chunks);
  assert.deepEqual(forwarded, chunks);
  const record = svc.get(svc.list()[0]);
  assert.equal(record.outputs.text, 'still delivered');
});

test('the interceptor returns a synchronous async-iterable, not a promise', () => {
  const { listeners } = createFakeHost({});
  const iterable = listeners.get('llm/stream')(textOptions(), () => (async function* emit() {
    yield { type: 'text-delta', index: 0, text: 'x' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })());
  assert.equal(typeof iterable[Symbol.asyncIterator], 'function');
  assert.equal(iterable instanceof Promise, false);
});
