// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createActivityModule,
  createActivityRegistry,
  createSessionStore,
  summarizeSession,
  summarizeRegistry,
} from './index.mjs';

const sampleModule = {
  id: 'breathing',
  title: 'Box Breathing',
  version: 1,
  steps: [
    {
      id: 'intro',
      responses: [{ id: 'ready', type: 'boolean', required: true }],
      robotBehaviors: [{ command: 'speak:intro', at: 'step-start' }],
      processingLocation: 'cloud',
    },
    {
      id: 'practice',
      responses: [{ id: 'cycles', type: 'number' }],
      robotBehaviors: [{ command: 'breathe:4-4-4-4', at: 'step-start' }],
      processingLocation: 'robot',
    },
  ],
};

test('module metadata', () => {
  assert.equal(name, 'dart-cloud-session-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createActivityModule normalizes defaults', () => {
  const mod = createActivityModule({ id: 'a', title: 'A', steps: [{ id: 's1' }] });
  assert.equal(mod.version, 1);
  assert.equal(mod.steps[0].processingLocation, 'cloud');
  assert.deepEqual(mod.steps[0].responses, []);
  assert.deepEqual(mod.steps[0].robotBehaviors, []);
});

test('createActivityModule rejects invalid input', () => {
  assert.throws(() => createActivityModule(null), TypeError);
  assert.throws(() => createActivityModule({ id: '', title: 'x', steps: [{ id: 's' }] }), TypeError);
  assert.throws(() => createActivityModule({ id: 'a', title: 'x', steps: [] }), TypeError);
  assert.throws(
    () => createActivityModule({ id: 'a', title: 'x', steps: [{ id: 's', processingLocation: 'edge' }] }),
    TypeError,
  );
});

test('registry rejects duplicate or older versions', () => {
  const registry = createActivityRegistry([sampleModule]);
  assert.equal(registry.size(), 1);
  assert.throws(() => registry.register(sampleModule), /already registered/);
  const v2 = { ...sampleModule, version: 2, title: 'Box Breathing v2' };
  const registered = registry.register(v2);
  assert.equal(registered.version, 2);
  assert.equal(registry.get('breathing').title, 'Box Breathing v2');
});

test('registry list is sorted by id', () => {
  const registry = createActivityRegistry([
    { id: 'zeta', title: 'Z', steps: [{ id: 's' }] },
    { id: 'alpha', title: 'A', steps: [{ id: 's' }] },
  ]);
  assert.deepEqual(registry.list().map((m) => m.id), ['alpha', 'zeta']);
});

test('session store persists progress and resumes', () => {
  const store = createSessionStore();
  assert.equal(store.getSession('u1', 's1'), null);
  store.startSession('u1', 's1');
  store.setProgress('u1', 's1', 'breathing', 1);
  const resumed = store.resume('u1', 's1');
  assert.equal(resumed.found, true);
  assert.equal(resumed.resumePoint.currentActivityId, 'breathing');
  assert.equal(resumed.resumePoint.currentStepIndex, 1);
});

test('resume on unknown session reports not found', () => {
  const store = createSessionStore();
  assert.deepEqual(store.resume('nobody', 'nothing'), { found: false, resumePoint: null });
});

test('completeActivity clears current pointer and dedupes', () => {
  const store = createSessionStore();
  store.setProgress('u1', 's1', 'breathing', 1);
  store.completeActivity('u1', 's1', 'breathing');
  store.completeActivity('u1', 's1', 'breathing');
  const record = store.getSession('u1', 's1');
  assert.deepEqual(record.completedActivityIds, ['breathing']);
  assert.equal(record.currentActivityId, null);
  assert.equal(record.currentStepIndex, 0);
});

test('responses and events are bounded', () => {
  const store = createSessionStore({ maxResponses: 2, maxEvents: 2 });
  for (let i = 0; i < 5; i += 1) {
    store.recordResponse('u1', 's1', 'a', 's', `r${i}`, i);
    store.recordEvent('u1', 's1', 'tick', { i });
  }
  const record = store.getSession('u1', 's1');
  assert.equal(record.responses.length, 2);
  assert.equal(record.responses[1].responseId, 'r4');
  assert.equal(record.events.length, 2);
  assert.equal(record.events[1].payload.i, 4);
});

test('recordResponse rejects invalid identifiers', () => {
  const store = createSessionStore();
  assert.throws(() => store.recordResponse('u1', 's1', '', 's', 'r', 1), TypeError);
  assert.throws(() => store.recordResponse('u1', 's1', 'a', 's', 'r', undefined), TypeError);
});

test('setProgress rejects negative step index', () => {
  const store = createSessionStore();
  assert.throws(() => store.setProgress('u1', 's1', 'a', -1), TypeError);
  assert.throws(() => store.setProgress('u1', 's1', 'a', 1.5), TypeError);
});

test('artifacts are recorded separately from structured data', () => {
  const store = createSessionStore();
  store.recordArtifact('u1', 's1', { key: 'video/1.webm', contentType: 'video/webm', bytes: 1024 });
  const record = store.getSession('u1', 's1');
  assert.equal(record.artifacts.length, 1);
  assert.equal(record.artifacts[0].key, 'video/1.webm');
  assert.equal(record.responses.length, 0);
});

test('summarizeSession reports progress text and response values', () => {
  const registry = createActivityRegistry([sampleModule]);
  const store = createSessionStore();
  store.setProgress('u1', 's1', 'breathing', 1);
  store.recordResponse('u1', 's1', 'breathing', 'practice', 'cycles', 4);
  const text = summarizeSession(store.getSession('u1', 's1'), registry);
  assert.match(text, /Box Breathing/);
  assert.match(text, /step index 1/);
  assert.match(text, /Recorded responses: 1/);
  assert.match(text, /practice\/cycles/);
  assert.match(text, /4/);
});

test('summarizeSession handles missing record', () => {
  assert.match(summarizeSession(null, null), /No persisted session state/);
});

test('summarizeRegistry lists modules', () => {
  const registry = createActivityRegistry([sampleModule]);
  assert.match(summarizeRegistry(registry), /breathing v1: Box Breathing \(2 steps\)/);
  assert.match(summarizeRegistry(createActivityRegistry()), /No activity modules/);
});

test('apply registers service and prompt context', () => {
  const contexts = [];
  const provided = {};
  const ctx = {
    systemPrompt: {
      context: (spec) => contexts.push(spec),
    },
    provide: (key, value) => {
      provided[key] = value;
    },
  };
  const service = apply(ctx, { modules: [sampleModule], activeSession: { userId: 'u1', sessionId: 's1' } });
  assert.ok(provided.dartCloudSessionMemoryService);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'dartCloudSessionMemoryState');
  service.setProgress('u1', 's1', 'breathing', 1);
  const text = contexts[0].text();
  assert.match(text, /Box Breathing/);
  assert.match(text, /breathing v1/);
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

test('startSession binds prompt state to the agent session', () => {
  const contexts = [];
  const ctx = {
    systemPrompt: { context: (spec) => contexts.push(spec) },
    provide: () => {},
  };
  const service = apply(ctx, { modules: [sampleModule] });
  const text = (assembleContext) => contexts[0].text(assembleContext);

  assert.match(text({}), /No active session bound to this context/);

  service.startSession('u1', 's1');
  service.setProgress('u1', 's1', 'breathing', 1);
  service.recordResponse('u1', 's1', 'breathing', 'practice', 'cycles', 4);

  assert.match(text(), /step index 1/);
  assert.match(text(), /cycles/);
  assert.match(text({ agent: { sessionId: 's1' } }), /step index 1/);
  assert.match(text({ agent: { sessionId: 's1' } }), /cycles/);

  // An agent whose session has no binding must not inherit another session's state.
  const other = text({ agent: { sessionId: 's2' } });
  assert.match(other, /No active session bound to this context/);
  assert.doesNotMatch(other, /step index 1/);
  assert.doesNotMatch(other, /cycles/);
});

test('bindSession and unbindSession control the prompt binding', () => {
  const contexts = [];
  const ctx = {
    systemPrompt: { context: (spec) => contexts.push(spec) },
    provide: () => {},
  };
  const service = apply(ctx, { modules: [sampleModule] });
  const text = () => contexts[0].text({});

  service.bindSession('u2', 's2');
  service.setProgress('u2', 's2', 'breathing', 1);
  assert.match(text(), /Session s2 \(user u2\)/);

  service.unbindSession('s2');
  assert.match(text(), /No active session bound to this context/);
});

/** Read the text this plugin contributes to a real prompt assembly. */
async function pluginContext(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
  const target = contexts.find((entry) => entry.name === 'dartCloudSessionMemoryState');
  return target && typeof target.text === 'string' ? target.text : null;
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  // The install-time native contract calls this check without Harness metadata.
  if (role !== undefined) assert.equal(role, 'contextMemory');
  assert.ok(ctx && typeof ctx === 'object', 'real DSH ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');

  const service = ctx.reflect.get('dartCloudSessionMemoryService');
  assert.ok(service && typeof service === 'object', 'installed plugin must register its service');
  assert.equal(typeof service.registerModule, 'function');
  assert.equal(typeof service.summarize, 'function');

  const activityId = 'selfcheck-grounding';
  const baseSteps = [
    { id: 'see', responses: [{ id: 'items', type: 'text', required: true }], robotBehaviors: [{ command: 'speak:see' }] },
    { id: 'hear', responses: [{ id: 'sounds', type: 'text' }], robotBehaviors: [{ command: 'play:chime' }] },
    { id: 'touch', responses: [{ id: 'texture', type: 'text' }], robotBehaviors: [{ command: 'speak:touch' }] },
  ];

  service.registerModule({ id: activityId, title: 'Self Check Grounding', version: 1, steps: baseSteps.slice(0, 2) });
  const v1Text = await pluginContext(ctx);
  assert.ok(v1Text, 'registered module must appear in real prompt assembly');
  assert.match(v1Text, /selfcheck-grounding v1: Self Check Grounding \(2 steps\)/);
  assert.match(v1Text, /No active session bound to this context/);

  service.registerModule({ id: activityId, title: 'Self Check Grounding revised', version: 2, steps: baseSteps });
  const v2Text = await pluginContext(ctx);
  assert.ok(v2Text, 'hot update must still be visible in prompt assembly');
  assert.match(v2Text, /selfcheck-grounding v2: Self Check Grounding revised \(3 steps\)/);
  assert.ok(!v2Text.includes('selfcheck-grounding v1: Self Check Grounding (2 steps)'), 'old module line must be replaced');

  let staleRejected = false;
  try {
    service.registerModule({ id: activityId, title: 'stale', version: 1, steps: [{ id: 'only' }] });
  } catch (err) {
    staleRejected = true;
  }
  assert.equal(staleRejected, true, 'stale module registration must be rejected');

  service.startSession('runtime-user', 'runtime-session');
  service.setProgress('runtime-user', 'runtime-session', activityId, 1);
  service.recordResponse('runtime-user', 'runtime-session', activityId, 'see', 'items', 'lamp, window');
  service.recordEvent('runtime-user', 'runtime-session', 'step-advanced', { from: 0, to: 1 });
  service.recordArtifact('runtime-user', 'runtime-session', { key: 'video/runtime.webm', bytes: 2048 });

  const boundText = await pluginContext(ctx);
  assert.ok(boundText, 'bound session state must appear in prompt assembly');
  assert.match(boundText, /In progress: Self Check Grounding revised at step index 1/);
  assert.match(boundText, /Recorded responses: 1/);
  assert.match(boundText, /lamp, window/);
  assert.ok(!boundText.includes('No active session bound to this context'));

  const resumed = service.resume('runtime-user', 'runtime-session');
  assert.equal(resumed.found, true);
  assert.equal(resumed.resumePoint.currentStepIndex, 1);

  const record = service.getSession('runtime-user', 'runtime-session');
  assert.equal(record.responses.length, 1);
  assert.equal(record.responses[0].value, 'lamp, window');
  assert.equal(record.artifacts.length, 1);
  assert.ok(!JSON.stringify(record.responses).includes('video/runtime.webm'));

  service.completeActivity('runtime-user', 'runtime-session', activityId);
  service.completeActivity('runtime-user', 'runtime-session', activityId);
  const completed = service.resume('runtime-user', 'runtime-session');
  assert.equal(completed.resumePoint.currentActivityId, null);
  assert.equal(completed.resumePoint.currentStepIndex, 0);
  assert.deepEqual(completed.resumePoint.completedActivityIds, [activityId]);

  let rejected = false;
  try {
    service.setProgress('runtime-user', 'runtime-session', activityId, -3);
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.equal(rejected, true, 'invalid step index must be rejected');

  const missing = service.resume('runtime-user', 'absent-session');
  assert.equal(missing.found, false);
  assert.equal(missing.resumePoint, null);
}