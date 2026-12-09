// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  CONTEXT_NAME,
  CAPTURE_POLICIES,
  ARTIFACT_KINDS,
  buildInferenceDescriptor,
  normalizeConfig,
  decideCapture,
  referenceLargeInput,
  buildSnapshot,
  summarizeSnapshot,
  createSnapshotStore,
  renderContextText,
  apply,
} from './index.mjs';

/** Minimal host stand-in: provide/on/systemPrompt.context, no real DSH runtime. */
function createFakeHost() {
  const contexts = [];
  const provided = new Map();
  const handlers = new Map();
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
  };
  return { ctx, contexts, provided, handlers };
}

function preStepPayload(overrides = {}) {
  return {
    agent: { id: 'agent-1', session: { id: 'session-abcdef12' } },
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'report the active capture policy' }] }],
    turn: 1,
    step: 1,
    signal: { aborted: false },
    modelSelection: { provider: 'deepseek', model: 'chat', reasoningEffort: 'medium' },
    ...overrides,
  };
}

function enterDecision(messages) {
  return { kind: 'enter', messages };
}

test('exports name and inject', () => {
  assert.equal(name, 'medlog-context-snapshot');
  assert.equal(CONTEXT_NAME, 'medlog-context-snapshot');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeConfig applies defaults', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.policy, 'continuous');
  assert.equal(cfg.sampleRate, 0.1);
  assert.equal(cfg.riskThreshold, 0.5);
  assert.equal(cfg.maxSnapshots, 50);
  assert.equal(cfg.enhanced, false);
});

test('normalizeConfig rejects invalid policy', () => {
  assert.throws(() => normalizeConfig({ policy: 'nope' }), RangeError);
});

test('normalizeConfig rejects out-of-range sampleRate', () => {
  assert.throws(() => normalizeConfig({ sampleRate: 1.5 }), RangeError);
  assert.throws(() => normalizeConfig({ sampleRate: -0.1 }), RangeError);
});

test('normalizeConfig rejects non-integer maxSnapshots', () => {
  assert.throws(() => normalizeConfig({ maxSnapshots: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ maxSnapshots: 2.5 }), RangeError);
});

test('decideCapture continuous always captures', () => {
  const d = decideCapture({ policy: 'continuous' }, {});
  assert.deepEqual(d, { capture: true, reason: 'continuous' });
});

test('decideCapture random uses injected random', () => {
  const low = decideCapture({ policy: 'random', sampleRate: 0.5, random: () => 0.2 }, {});
  assert.equal(low.capture, true);
  assert.equal(low.reason, 'random-sampled');
  const high = decideCapture({ policy: 'random', sampleRate: 0.5, random: () => 0.8 }, {});
  assert.equal(high.capture, false);
  assert.equal(high.reason, 'random-skipped');
});

test('decideCapture risk-triggered compares threshold', () => {
  const hit = decideCapture({ policy: 'risk-triggered', riskThreshold: 0.7 }, { riskScore: 0.9 });
  assert.equal(hit.capture, true);
  assert.equal(hit.reason, 'risk-triggered');
  const miss = decideCapture({ policy: 'risk-triggered', riskThreshold: 0.7 }, { riskScore: 0.1 });
  assert.equal(miss.capture, false);
  assert.equal(miss.reason, 'risk-below-threshold');
});

test('decideCapture risk-triggered without risk score does not capture', () => {
  const d = decideCapture({ policy: 'risk-triggered' }, {});
  assert.equal(d.capture, false);
  assert.equal(d.reason, 'risk-missing');
});

test('decideCapture enhanced flag overrides policy', () => {
  const d = decideCapture({ policy: 'random', sampleRate: 0, enhanced: true, random: () => 0.99 }, {});
  assert.equal(d.capture, true);
  assert.equal(d.reason, 'enhanced-tracing');
});

test('referenceLargeInput replaces large payload with stable ref', () => {
  const out = referenceLargeInput({ kind: 'imaging', ref: 'study-123', bytes: 999 });
  assert.deepEqual(out, { kind: 'imaging', ref: 'study-123', referenced: true });
});

test('referenceLargeInput keeps small inputs', () => {
  const out = referenceLargeInput({ kind: 'prompt', text: 'hello' });
  assert.equal(out.referenced, false);
  assert.equal(out.text, 'hello');
});

test('referenceLargeInput rejects large input without ref', () => {
  assert.throws(() => referenceLargeInput({ kind: 'genomic' }), TypeError);
});

test('buildSnapshot normalizes artifacts and inputs', () => {
  const snap = buildSnapshot(
    {
      eventId: 'evt-1',
      modelInstance: 'ModelX v1',
      inputs: [{ kind: 'waveform', ref: 'w-1' }, { kind: 'prompt', text: 'hi' }],
      artifacts: [{ kind: 'uncertainty', value: 0.21 }, { kind: 'retrieval', value: ['a'] }],
    },
    { captureReason: 'continuous', now: '2026-01-01T00:00:00.000Z' },
  );
  assert.equal(snap.eventId, 'evt-1');
  assert.equal(snap.modelInstance, 'ModelX v1');
  assert.equal(snap.captureReason, 'continuous');
  assert.equal(snap.recordedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(snap.inputs[0].referenced, true);
  assert.equal(snap.inputs[1].referenced, false);
  assert.equal(snap.artifacts.length, 2);
});

test('buildSnapshot rejects unknown artifact kind', () => {
  assert.throws(
    () => buildSnapshot({ modelInstance: 'm', artifacts: [{ kind: 'bogus' }] }),
    RangeError,
  );
});

test('buildSnapshot rejects missing modelInstance', () => {
  assert.throws(() => buildSnapshot({}), TypeError);
});

test('summarizeSnapshot lists unique artifact kinds', () => {
  const snap = buildSnapshot({
    eventId: 'e',
    modelInstance: 'm',
    inputs: [{ kind: 'imaging', ref: 'r' }],
    artifacts: [{ kind: 'uncertainty' }, { kind: 'uncertainty' }, { kind: 'retrieval' }],
  });
  const line = summarizeSnapshot(snap);
  assert.match(line, /event=e/);
  assert.match(line, /artifacts=\[uncertainty,retrieval\]/);
  assert.match(line, /referencedInputs=1/);
});

test('createSnapshotStore evicts oldest beyond capacity', () => {
  const store = createSnapshotStore(2);
  store.add({ eventId: 'a' });
  store.add({ eventId: 'b' });
  store.add({ eventId: 'c' });
  assert.equal(store.size(), 2);
  assert.deepEqual(store.list().map((s) => s.eventId), ['b', 'c']);
  assert.equal(store.latest().eventId, 'c');
});

test('renderContextText reflects store contents', () => {
  const store = createSnapshotStore(5);
  const empty = renderContextText({}, store);
  assert.match(empty, /no snapshots recorded yet/);
  store.add(buildSnapshot({ eventId: 'x', modelInstance: 'M1', artifacts: [{ kind: 'agent-trace' }] }));
  const filled = renderContextText({}, store);
  assert.match(filled, /recorded snapshots: 1\/5/);
  assert.match(filled, /event=x/);
});

test('renderContextText advertises the automatic per-inference capture', () => {
  const store = createSnapshotStore(3);
  const text = renderContextText({ policy: 'continuous', maxSnapshots: 3 }, store);
  assert.match(text, /capture policy: continuous/);
  assert.match(text, /automatic capture: one policy-gated snapshot per inference/);
  assert.match(text, /recorded snapshots: 0\/3/);
});

test('apply registers prefixed context and service', () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'continuous', maxSnapshots: 3 });
  assert.equal(fake.contexts.length, 1);
  assert.equal(fake.contexts[0].name, 'medlog-context-snapshot');
  assert.equal(typeof fake.contexts[0].text, 'function');
  assert.equal(fake.provided.get('medlogContextSnapshot'), service);
  const before = fake.contexts[0].text();
  assert.match(before, /no snapshots recorded yet/);
  const result = service.record({ eventId: 'e1', modelInstance: 'M', artifacts: [{ kind: 'reasoning-trace' }] });
  assert.equal(result.captured, true);
  const after = fake.contexts[0].text();
  assert.match(after, /event=e1/);
  assert.notEqual(before, after);
});

test('apply respects risk-triggered policy and skips low risk', () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'risk-triggered', riskThreshold: 0.8 });
  const skipped = service.record({ eventId: 'low', modelInstance: 'M' }, { signal: { riskScore: 0.1 } });
  assert.equal(skipped.captured, false);
  assert.equal(skipped.reason, 'risk-below-threshold');
  const kept = service.record({ eventId: 'high', modelInstance: 'M' }, { signal: { riskScore: 0.95 } });
  assert.equal(kept.captured, true);
  assert.equal(service.size(), 1);
});

test('buildInferenceDescriptor keeps only admitted user text and bounded artifacts', () => {
  const longText = 'x'.repeat(5000);
  const descriptor = buildInferenceDescriptor(
    preStepPayload({
      turn: 3,
      step: 2,
      messages: [
        { source: { kind: 'user' }, content: [{ type: 'text', text: 'first ask' }] },
        { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'host context' }] },
        { source: { kind: 'user' }, content: longText },
      ],
    }),
    'inference-evt',
  );
  assert.equal(descriptor.eventId, 'inference-evt');
  assert.equal(descriptor.modelInstance, 'deepseek/chat');
  assert.equal(descriptor.runId, 'agent-1');
  assert.equal(descriptor.inputs.length, 1);
  assert.equal(descriptor.inputs[0].kind, 'prompt');
  assert.equal(descriptor.inputs[0].text.length, 281);
  assert.ok(!descriptor.inputs[0].text.includes('host context'));
  assert.deepEqual(descriptor.artifacts.map((artifact) => artifact.kind), ['agent-trace', 'model-state']);
  assert.deepEqual(descriptor.artifacts[0].value, { sessionId: 'session-abcdef12', turn: 3, step: 2 });
});

test('apply captures automatically on every admitted inference step', async () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'continuous', maxSnapshots: 5 });
  const preStep = fake.handlers.get('agent/pre-step');
  assert.equal(typeof preStep, 'function', 'apply must hook the host step admission event');

  assert.equal(service.size(), 0);
  assert.equal(service.latest(), null);

  const payload = preStepPayload();
  const decision = enterDecision(payload.messages);
  let nextCalls = 0;
  const returned = await preStep(payload, async () => {
    nextCalls += 1;
    return decision;
  });
  assert.equal(nextCalls, 1, 'the hook must delegate to the host decision');
  assert.equal(returned, decision, 'the hook must return the host decision unchanged');
  assert.equal(service.size(), 1, 'one inference must produce one snapshot');

  const snapshot = service.latest();
  assert.equal(snapshot.captureReason, 'continuous');
  assert.equal(snapshot.modelInstance, 'deepseek/chat');
  assert.equal(snapshot.runId, 'agent-1');
  assert.match(snapshot.eventId, /^inference-session--t1s1-/);
  assert.equal(snapshot.inputs[0].kind, 'prompt');
  assert.match(snapshot.inputs[0].text, /report the active capture policy/);
  assert.deepEqual(snapshot.artifacts.map((artifact) => artifact.kind), ['agent-trace', 'model-state']);

  const text = fake.contexts[0].text();
  assert.match(text, /recorded snapshots: 1\/5/);
  assert.ok(text.includes('event=' + snapshot.eventId), 'automatic capture must be rendered into the prompt context');
});

test('apply captures once per step and chains the capture history', async () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'continuous', maxSnapshots: 5 });
  const preStep = fake.handlers.get('agent/pre-step');

  const first = preStepPayload();
  await preStep(first, async () => enterDecision(first.messages));
  await preStep(first, async () => enterDecision(first.messages));
  assert.equal(service.size(), 1, 'a re-dispatched step must not double capture');
  const firstEventId = service.latest().eventId;

  const second = preStepPayload({ step: 2 });
  await preStep(second, async () => enterDecision(second.messages));
  assert.equal(service.size(), 2, 'a new inference step must capture again');
  assert.equal(service.latest().parentEventId, firstEventId, 'captures must chain for later reconstruction');
  assert.notEqual(service.latest().eventId, firstEventId);
});

test('apply defers to the host decision and never captures a rejected step', async () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'continuous', maxSnapshots: 5 });
  const preStep = fake.handlers.get('agent/pre-step');

  const payload = preStepPayload();
  const rejection = { kind: 'reject', reason: 'host-veto' };
  const returned = await preStep(payload, async () => rejection);
  assert.equal(returned, rejection);
  assert.equal(service.size(), 0, 'a rejected step spends no inference and records nothing');

  const aborted = preStepPayload({ step: 2, signal: { aborted: true } });
  await preStep(aborted, async () => enterDecision(aborted.messages));
  assert.equal(service.size(), 0, 'an aborted signal must not capture');
});

test('apply honours a declining capture policy on automatic captures', async () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'risk-triggered', riskThreshold: 0.5, maxSnapshots: 5 });
  const preStep = fake.handlers.get('agent/pre-step');
  const payload = preStepPayload();
  await preStep(payload, async () => enterDecision(payload.messages));
  assert.equal(service.size(), 0);
  assert.match(fake.contexts[0].text(), /recorded snapshots: 0\/5/);
});

test('automatic captures stay inside the bounded store', async () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'continuous', maxSnapshots: 3 });
  const preStep = fake.handlers.get('agent/pre-step');
  const allIds = [];
  for (let step = 1; step <= 8; step += 1) {
    const payload = preStepPayload({ step });
    await preStep(payload, async () => enterDecision(payload.messages));
    allIds.push(service.latest().eventId);
  }
  assert.equal(service.size(), 3);
  assert.equal(new Set(allIds).size, 8, 'captured event ids must be unique');
  const kept = service.list().map((snapshot) => snapshot.eventId);
  assert.deepEqual(kept, allIds.slice(-3), 'eviction must drop the oldest captures only');
  assert.equal(service.latest().eventId, allIds[7]);
  const text = fake.contexts[0].text();
  assert.match(text, /recorded snapshots: 3\/3/);
  assert.ok(!text.includes('event=' + allIds[0]), 'evicted captures must not be rendered');
  assert.ok(!text.includes('event=' + allIds[4]), 'evicted captures must not be rendered');
  assert.ok(text.includes('event=' + allIds[7]), 'the newest capture must be rendered');
});

test('a capture failure never breaks the host turn', async () => {
  const fake = createFakeHost();
  const service = apply(fake.ctx, { policy: 'continuous', maxSnapshots: 5 });
  const preStep = fake.handlers.get('agent/pre-step');
  const payload = preStepPayload();
  payload.agent = null;
  const decision = enterDecision([]);
  const returned = await preStep(payload, async () => decision);
  assert.equal(returned, decision);
  assert.equal(service.size(), 1, 'a capture with unknown host fields still records a bounded snapshot');
});

test('CAPTURE_POLICIES and ARTIFACT_KINDS are frozen', () => {
  assert.ok(Object.isFrozen(CAPTURE_POLICIES));
  assert.ok(Object.isFrozen(ARTIFACT_KINDS));
  assert.ok(CAPTURE_POLICIES.includes('risk-triggered'));
  assert.ok(ARTIFACT_KINDS.includes('memory-snapshot'));
});

export async function runtimeCheck(ctx, assert, meta = {}) {
  // The native profile self-check invokes runtimeCheck(ctx, assert) without
  // the entry metadata; assert it only when the caller supplies it.
  if (meta && meta.role !== undefined) assert.equal(meta.role, 'contextMemory');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'host must expose systemPrompt.assemble');

  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('medlogContextSnapshot')
    : ctx.medlogContextSnapshot;
  assert.ok(service, 'medlogContextSnapshot service must be provided');

  const before = await ctx.systemPrompt.assemble({});
  const beforeTexts = (before.contexts || []).map((c) => (typeof c.text === 'string' ? c.text : ''));
  const beforeJoined = beforeTexts.join('\n');
  assert.ok(
    beforeJoined.includes('MedLog context/memory snapshot recorder'),
    'plugin context must appear in assembled prompt',
  );
  assert.ok(
    beforeJoined.includes('no snapshots recorded yet'),
    'fresh session should report no snapshots',
  );
  assert.ok(
    beforeJoined.includes('automatic capture: one policy-gated snapshot per inference'),
    'injected context must declare the per-inference capture mechanism',
  );

  const rejected = service.record({ modelInstance: 'M' }, { signal: {} });
  assert.equal(typeof rejected.captured, 'boolean');

  const recorded = service.record(
    {
      eventId: 'runtime-check-event',
      modelInstance: 'RuntimeCheckModel v0',
      inputs: [{ kind: 'imaging', ref: 'study-runtime-1' }],
      artifacts: [
        { kind: 'retrieval', value: ['doc-1'] },
        { kind: 'uncertainty', value: 0.42 },
        { kind: 'memory-snapshot', value: { step: 3 } },
      ],
    },
    { signal: { riskScore: 1 } },
  );
  assert.equal(recorded.captured, true, 'continuous policy must capture');
  assert.equal(recorded.snapshot.eventId, 'runtime-check-event');
  assert.equal(recorded.snapshot.inputs[0].referenced, true);

  const after = await ctx.systemPrompt.assemble({});
  const afterJoined = (after.contexts || [])
    .map((c) => (typeof c.text === 'string' ? c.text : ''))
    .join('\n');
  assert.ok(
    afterJoined.includes('event=runtime-check-event'),
    'recorded snapshot must appear in assembled prompt after update',
  );
  assert.notEqual(beforeJoined, afterJoined, 'assembled prompt must change after recording');

  assert.throws(
    () => service.record({ modelInstance: 'M', artifacts: [{ kind: 'not-a-kind' }] }),
    RangeError,
  );
}