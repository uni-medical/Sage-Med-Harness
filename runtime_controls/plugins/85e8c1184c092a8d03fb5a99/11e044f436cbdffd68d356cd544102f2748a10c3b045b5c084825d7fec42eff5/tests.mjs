// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createState,
  appendEvent,
  eventsAfter,
  cacheKeyFor,
  cacheLookup,
  cacheStore,
  recordStep,
  lastFailedStep,
  serializeState,
  deserializeState,
  deriveSeed,
  buildContextText,
} from './index.mjs';

const SERVICE_NAME = 'emulatrxContextMemoryState';
const SECTION_NAME = 'emulatrxContextMemory-state';

test('exports name and inject', () => {
  assert.equal(name, 'emulatrx-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('appendEvent increments seq and is immutable', () => {
  const s0 = createState();
  const s1 = appendEvent(s0, { kind: 'turn/start', agent: 'supervisor' });
  assert.equal(s0.events.length, 0);
  assert.equal(s1.seq, 1);
  assert.equal(s1.events[0].kind, 'turn/start');
  assert.equal(s1.events[0].agent, 'supervisor');
  const s2 = appendEvent(s1, { kind: 'turn/end' });
  assert.equal(s2.seq, 2);
  assert.equal(s2.events[1].agent, null);
  assert.equal(s1.seq, 1, 'later appends must not rewrite the previous state');
});

test('appendEvent rejects invalid input', () => {
  const s = createState();
  assert.throws(() => appendEvent(s, null), TypeError);
  assert.throws(() => appendEvent(s, { kind: '' }), TypeError);
  assert.throws(() => appendEvent(s, { kind: 5 }), TypeError);
});

test('eventsAfter returns only later events', () => {
  let s = createState();
  s = appendEvent(s, { kind: 'a' });
  s = appendEvent(s, { kind: 'b' });
  s = appendEvent(s, { kind: 'c' });
  const later = eventsAfter(s, 1);
  assert.deepEqual(later.map((e) => e.kind), ['b', 'c']);
  assert.deepEqual(eventsAfter(s, 0).map((e) => e.kind), ['a', 'b', 'c']);
  assert.deepEqual(eventsAfter(s, 3), []);
  assert.deepEqual(eventsAfter(s, 99), []);
  assert.throws(() => eventsAfter(s, -1), TypeError);
});

test('cacheKeyFor is stable and order-insensitive for params', () => {
  const a = cacheKeyFor({ model: 'm', messages: [{ role: 'user', content: 'x' }], params: { t: 1, p: 2 } });
  const b = cacheKeyFor({ model: 'm', messages: [{ role: 'user', content: 'x' }], params: { p: 2, t: 1 } });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  const c = cacheKeyFor({ model: 'm', messages: [{ role: 'user', content: 'y' }] });
  assert.notEqual(a, c);
  assert.throws(() => cacheKeyFor(null), TypeError);
});

test('cache miss then hit returns stored value', () => {
  let s = createState();
  const req = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  const miss = cacheLookup(s, req);
  assert.equal(miss.hit, false);
  s = cacheStore(s, req, { text: 'hello' });
  const hit = cacheLookup(s, req);
  assert.equal(hit.hit, true);
  assert.deepEqual(hit.value, { text: 'hello' });
  const variant = cacheLookup(s, { model: 'm', messages: [{ role: 'user', content: 'hi' }], params: { t: 2 } });
  assert.equal(variant.hit, false, 'a changed request must not hit');
});

test('recordStep and lastFailedStep', () => {
  let s = createState();
  assert.equal(lastFailedStep(s), null);
  assert.equal(recordStep(s, { plan: 'fit cox', tool: 'coxph', validation: true }).steps.length, 1);
  s = recordStep(s, { plan: 'fit cox', tool: 'coxph', validation: true });
  s = recordStep(s, { plan: 'balance check', tool: 'smd', validation: false, selfCorrection: 'drop eosinophils' });
  s = recordStep(s, { plan: 'refit', tool: 'coxph', validation: true });
  const failed = lastFailedStep(s);
  assert.equal(failed.index, 1);
  assert.equal(failed.selfCorrection, 'drop eosinophils');
  assert.equal(s.steps[2].index, 2, 'steps are numbered in insertion order');
  assert.throws(() => recordStep(s, { plan: '' }), TypeError);
  assert.throws(() => recordStep(s, null), TypeError);
});

test('serialize/deserialize round trip', () => {
  let s = createState({ baseSeed: 7 });
  s = appendEvent(s, { kind: 'x' });
  s = recordStep(s, { plan: 'p', validation: true });
  const text = serializeState(s);
  const back = deserializeState(text);
  assert.deepEqual(back, s);
  assert.throws(() => deserializeState('not json'), TypeError);
  assert.throws(() => deserializeState('{"version":99}'), TypeError);
});

test('restored snapshot keeps replaying seq and cached responses', () => {
  let s = createState({ baseSeed: 2 });
  const req = { model: 'm', messages: [{ role: 'user', content: 'q' }], tools: [], params: {} };
  s = appendEvent(s, { kind: 'a' });
  s = cacheStore(s, req, { text: 'answer' });
  const restored = deserializeState(serializeState(s));
  const continued = appendEvent(restored, { kind: 'b' });
  assert.equal(continued.seq, 2, 'append after restore continues the sequence');
  assert.deepEqual(cacheLookup(continued, req), { hit: true, key: cacheKeyFor(req), value: { text: 'answer' } });
});

test('deriveSeed is deterministic and bounded', () => {
  const a = deriveSeed(0, 'coxph');
  const b = deriveSeed(0, 'coxph');
  assert.equal(a, b);
  assert.notEqual(a, deriveSeed(0, 'psm'));
  assert.ok(a >= 0 && a <= 0xffffffff);
  assert.throws(() => deriveSeed(-1, 'x'), TypeError);
  assert.throws(() => deriveSeed(0, ''), TypeError);
});

test('buildContextText reflects state and failure', () => {
  let s = createState();
  s = appendEvent(s, { kind: 'turn/start', agent: 'statistician' });
  s = recordStep(s, { plan: 'fit', tool: 'psm', validation: false, selfCorrection: 'switch to IPTW' });
  const text = buildContextText(s);
  assert.match(text, /Recorded events: 1/);
  assert.match(text, /Last failed validation at step 0 \(plan: fit, tool: psm\)/);
  assert.match(text, /Self-correction from step 0: switch to IPTW/);
  assert.match(text, /turn\/start \[statistician\]/);
  assert.match(text, /- #1 turn\/start/);
  const clean = buildContextText(recordStep(createState(), { plan: 'fit', validation: true }));
  assert.doesNotMatch(clean, /Self-correction/, 'successful steps must not add self-correction text');
});

test('apply registers a prefixed dynamic prompt section', () => {
  const sections = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(def) {
        sections.push(def);
      },
    },
    provide(key, value) {
      provided[key] = value;
    },
  };
  const svc = apply(fakeCtx, { baseSeed: 3 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /Centralized session state/);
  svc.appendEvent({ kind: 'turn/start' });
  assert.match(sections[0].text(), /Recorded events: 1/);
  assert.equal(svc.contextText(), sections[0].text());
  assert.ok(provided[SERVICE_NAME]);
  assert.equal(svc.seedFor('x'), deriveSeed(3, 'x'));
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

// Real DSH Profile check: the plugin is already installed into this profile by the host,
// so the check must consume that instance instead of applying the plugin a second time.
export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.section, 'function');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function');
  // Self-check runs this module as the installed Entry; only independent runs declare a role.
  if (meta && meta.role !== undefined) assert.equal(meta.role, 'contextMemory');

  const service =
    typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  const assembledForNames = await ctx.systemPrompt.assemble({});
  const sectionNames = (assembledForNames.sections || []).map((section) => section.name).join(', ');
  assert.ok(
    service && typeof service.appendEvent === 'function',
    `installed service ${SERVICE_NAME} must be readable from the profile; sections: ${sectionNames}`,
  );

  const initial = service.getState();
  assert.deepEqual(
    { seq: initial.seq, events: initial.events.length, steps: initial.steps.length, cached: Object.keys(initial.cache).length },
    { seq: 0, events: 0, steps: 0, cached: 0 },
    'a freshly installed plugin must expose an empty centralized state',
  );
  assert.equal(Number.isInteger(initial.version) && initial.version >= 1, true, 'state must carry a checkable version');

  // Centralized sequential event log with immutable snapshots.
  const firstSeq = service.appendEvent({ kind: 'trialist/protocol', agent: 'Trialist', payload: { criteria: 12 } });
  assert.equal(firstSeq, 1, 'first appended event gets seq 1');
  assert.equal(service.appendEvent({ kind: 'informatician/cohort', agent: 'Informatician', payload: { rows: 1124 } }), 2);
  const snapshotBefore = service.getState();
  assert.equal(snapshotBefore.events.length, 2);
  assert.deepEqual(
    { seq: snapshotBefore.events[0].seq, kind: snapshotBefore.events[0].kind, agent: snapshotBefore.events[0].agent },
    { seq: 1, kind: 'trialist/protocol', agent: 'Trialist' },
  );
  const leaked = service.getState();
  leaked.events.push({ seq: 999, kind: 'injected' });
  assert.equal(service.getState().events.length, 2, 'mutating a returned snapshot must not touch the state');

  assert.deepEqual(service.eventsAfter(0).map((event) => event.seq), [1, 2]);
  assert.deepEqual(service.eventsAfter(1).map((event) => event.seq), [2]);
  assert.equal(service.eventsAfter(2).length, 0);
  assert.equal(service.eventsAfter(99).length, 0);
  assert.throws(() => service.eventsAfter(-1), TypeError);

  // Deterministic LLM response cache, keyed by a normalized request digest.
  const request = { model: 'emulatrx-statistician', messages: [{ role: 'user', content: 'PSM or IPTW?' }], tools: ['cox'], params: { alpha: 0.05, power: 0.8 } };
  const miss = service.cacheLookup(request);
  assert.equal(miss.hit, false);
  assert.match(miss.key, /^[0-9a-f]{64}$/);
  assert.equal(service.cacheStore(request, { choice: 'PSM' }), miss.key);
  const hit = service.cacheLookup({ params: { power: 0.8, alpha: 0.05 }, tools: ['cox'], messages: [{ role: 'user', content: 'PSM or IPTW?' }], model: 'emulatrx-statistician' });
  assert.equal(hit.hit, true);
  assert.deepEqual(hit.value, { choice: 'PSM' });
  assert.equal(service.cacheLookup({ ...request, params: { alpha: 0.05, power: 0.9 } }).hit, false);
  assert.throws(() => service.cacheLookup(null), TypeError);

  // Fixed seed derivation for downstream statistical tools.
  const seedA = service.seedFor('psm');
  assert.equal(service.seedFor('psm'), seedA);
  assert.equal(Number.isInteger(seedA) && seedA >= 0, true);
  assert.notEqual(service.seedFor('iptw'), seedA);
  assert.throws(() => service.seedFor(''), TypeError);

  // Multi-turn internal loop memory with self-correction context.
  assert.equal(service.recordStep({ plan: 'balance covariates', tool: 'psm', validation: true }), 0);
  assert.equal(service.recordStep({ plan: 'check SMD threshold', tool: 'smd', validation: false, selfCorrection: 'eosinophils imbalanced; switch to IPTW' }), 1);
  service.recordStep({ plan: 'refit weighted Cox model', tool: 'cox', validation: true });
  const failed = service.lastFailedStep();
  assert.deepEqual(
    { index: failed.index, plan: failed.plan, tool: failed.tool },
    { index: 1, plan: 'check SMD threshold', tool: 'smd' },
  );
  const contextText = service.contextText();
  assert.ok(contextText.includes('check SMD threshold'));
  assert.ok(contextText.includes('eosinophils imbalanced; switch to IPTW'));
  assert.throws(() => service.recordStep({ plan: '' }), TypeError);
  assert.throws(() => service.recordStep(null), TypeError);

  // Serializable snapshot round trip that keeps replaying.
  const serialized = service.snapshot();
  assert.equal(typeof serialized, 'string');
  const parsed = JSON.parse(serialized);
  assert.deepEqual(
    { seq: parsed.seq, events: parsed.events.length, steps: parsed.steps.length, cached: Object.keys(parsed.cache).length },
    { seq: 2, events: 2, steps: 3, cached: 1 },
  );
  assert.equal(service.restore(serialized), 2);
  assert.deepEqual(service.getState(), parsed);
  assert.equal(service.appendEvent({ kind: 'statistician/analysis', agent: 'Statistician', payload: { hr: 0.59 } }), 3);
  assert.equal(service.cacheLookup(request).hit, true);
  assert.throws(() => service.restore('not-json'), TypeError);
  assert.throws(() => service.restore('{"version":99}'), TypeError);

  // Dynamic system prompt: the section text is derived from live state on every assemble().
  const assembled = await ctx.systemPrompt.assemble({});
  const section = (assembled.sections || []).find((entry) => entry.name === SECTION_NAME);
  assert.ok(section, `assembled prompt must contain ${SECTION_NAME}; got: ${(assembled.sections || []).map((entry) => entry.name).join(', ')}`);
  assert.ok(String(section.text).includes(service.contextText()), 'section text must be generated from the current state');
  assert.ok(String(section.text).includes('statistician/analysis'), 'section text must reflect the newest event');
  assert.ok(String(section.text).includes('check SMD threshold'), 'section text must carry the failed-step self-correction');

  const beforeCount = String(section.text);
  service.appendEvent({ kind: 'supervisor/decision', agent: 'Supervisor', payload: { iterate: false } });
  service.recordStep({ plan: 'summarize final report', tool: 'report', validation: false, selfCorrection: 'add subgroup analysis' });
  const reassembled = await ctx.systemPrompt.assemble({});
  const updated = (reassembled.sections || []).find((entry) => entry.name === SECTION_NAME);
  assert.ok(updated, 'the state section must survive a state update');
  assert.notEqual(String(updated.text), beforeCount, 'state updates must be visible on the next assemble()');
  assert.ok(String(updated.text).includes('supervisor/decision'));
  assert.ok(String(updated.text).includes('add subgroup analysis'));
  assert.equal(service.lastFailedStep().index, 3);

  return { ok: true, entryId: meta && meta.entryId, role: meta && meta.role };
}