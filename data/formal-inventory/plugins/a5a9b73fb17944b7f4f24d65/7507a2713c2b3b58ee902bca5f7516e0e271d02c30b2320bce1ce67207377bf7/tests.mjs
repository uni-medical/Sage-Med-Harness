// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  EVENT_TYPES,
  CARE_CYCLE,
  EVENT_ROLE,
  EVENT_AREA,
  AREAS,
  normalizeConfig,
  assertEventType,
  nextEvent,
  projectPatientView,
  shouldReadBooks,
  createOrchestrator,
} from './index.mjs';

const SERVICE = 'medagentzero.orchestrator';
const TOOL = 'medagentzero_orchestrate';

test('plugin metadata', () => {
  assert.equal(name, 'medagentzero-hospital-orchestrator');
  assert.deepEqual(inject, ['agents', 'tools']);
  assert.equal(typeof apply, 'function');
});

test('event types cover 8 care events plus reading_books', () => {
  assert.equal(CARE_CYCLE.length, 8);
  assert.equal(EVENT_TYPES.length, 9);
  assert.ok(EVENT_TYPES.includes('reading_books'));
  for (const t of CARE_CYCLE) assert.ok(EVENT_TYPES.includes(t));
});

test('every event has role and area', () => {
  for (const t of EVENT_TYPES) {
    assert.ok(['patient', 'nurse', 'doctor'].includes(EVENT_ROLE[t]), t);
    assert.ok(AREAS.includes(EVENT_AREA[t]), t);
  }
  assert.equal(AREAS.length, 16);
  assert.equal(new Set(AREAS).size, 16);
});

test('normalizeConfig defaults and validation', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(cfg.maxCareCycles, 3);
  assert.equal(cfg.maxRetries, 2);
  // Out-of-range integers are RangeError; wrong types are TypeError.
  assert.throws(() => normalizeConfig({ maxCareCycles: -1 }), RangeError);
  assert.throws(() => normalizeConfig({ maxRetries: 1.5 }), TypeError);
  assert.throws(() => normalizeConfig({ unknown: 1 }), TypeError);
  assert.throws(() => normalizeConfig({ maxConcurrentPerRole: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ maxConcurrentPerArea: -2 }), RangeError);
});

test('assertEventType rejects unknown', () => {
  assert.equal(assertEventType('triage'), 'triage');
  assert.throws(() => assertEventType('unknown'), TypeError);
  assert.throws(() => assertEventType(42), TypeError);
});

test('nextEvent advances care cycle', () => {
  assert.equal(nextEvent('disease_onset'), 'triage');
  assert.equal(nextEvent('triage'), 'registration');
  assert.equal(nextEvent('registration'), 'consultation');
  assert.equal(nextEvent('consultation'), 'examination');
  assert.equal(nextEvent('examination'), 'diagnosis');
  assert.equal(nextEvent('diagnosis'), 'dispensary');
  assert.equal(nextEvent('dispensary'), 'convalescence');
  assert.equal(nextEvent('convalescence', { recovered: true }), null);
  assert.equal(nextEvent('convalescence', { recovered: false }), 'disease_onset');
  assert.equal(nextEvent('reading_books'), null);
  assert.throws(() => nextEvent('convalescence'), TypeError);
  assert.throws(() => nextEvent('convalescence', { recovered: 'yes' }), TypeError);
});

test('projectPatientView hides examination reports before diagnosis', () => {
  const patient = {
    basicInfo: { age: 55 },
    medicalHistory: ['chickenpox'],
    symptoms: ['blisters'],
    examinationReports: { pcr: 'positive' },
    diagnosis: 'herpes zoster',
  };
  const consult = projectPatientView('consultation', patient);
  assert.deepEqual(Object.keys(consult).sort(), ['basicInfo', 'medicalHistory', 'symptoms']);
  assert.equal(consult.examinationReports, undefined);
  const exam = projectPatientView('examination', patient);
  assert.equal(exam.examinationReports, undefined);
  const diag = projectPatientView('diagnosis', patient);
  assert.deepEqual(
    Object.keys(diag).sort(),
    ['basicInfo', 'examinationReports', 'medicalHistory', 'symptoms'],
  );
  assert.equal(diag.diagnosis, undefined);
  assert.deepEqual(projectPatientView('triage', patient), {});
  assert.equal(Object.keys(patient).length, 5);
  assert.throws(() => projectPatientView('consultation', null), TypeError);
});

test('shouldReadBooks only off duty at interval', () => {
  assert.equal(shouldReadBooks({ onDuty: true, treatedCount: 10, interval: 5 }), false);
  assert.equal(shouldReadBooks({ onDuty: false, treatedCount: 10, interval: 5 }), true);
  assert.equal(shouldReadBooks({ onDuty: false, treatedCount: 7, interval: 5 }), false);
  assert.equal(shouldReadBooks({ onDuty: false, treatedCount: 0, interval: 5 }), false);
  assert.equal(shouldReadBooks({ onDuty: false, treatedCount: 10, interval: 0 }), false);
  assert.throws(() => shouldReadBooks({ onDuty: 'no', treatedCount: 1, interval: 1 }), TypeError);
});

test('queue dispatches by priority then FIFO', () => {
  const o = createOrchestrator();
  o.enqueue({ type: 'consultation', patientId: 'p1', priority: 0 });
  o.enqueue({ type: 'triage', patientId: 'p2', priority: 5 });
  o.enqueue({ type: 'dispensary', patientId: 'p3', priority: 0 });
  const first = o.dequeue();
  assert.equal(first.patientId, 'p2');
  assert.equal(first.type, 'triage');
  o.complete(first.id, { ok: true });
  const second = o.dequeue();
  assert.equal(second.patientId, 'p1');
  o.complete(second.id, { ok: true });
  const third = o.dequeue();
  assert.equal(third.patientId, 'p3');
  o.complete(third.id, { ok: true });
  assert.equal(o.snapshot().queued, 0);
  assert.equal(o.snapshot().running, 0);
});

test('concurrency caps are shared by role and area and release', () => {
  const o = createOrchestrator({ maxConcurrentPerRole: 3, maxConcurrentPerArea: 2 });
  const cap = Math.min(o.config.maxConcurrentPerRole, o.config.maxConcurrentPerArea);
  for (let i = 0; i <= cap; i += 1) o.enqueue({ type: 'triage', patientId: `c${i}` });
  const dispatched = [];
  for (let i = 0; i < cap; i += 1) dispatched.push(o.dequeue());
  assert.equal(o.dequeue(), null);
  const snap = o.snapshot();
  assert.equal(snap.roleLoad.nurse, cap);
  assert.equal(snap.areaLoad.triage_station, cap);
  o.complete(dispatched[0].id, { ok: true });
  const next = o.dequeue();
  assert.ok(next);
  for (const task of dispatched.slice(1)) o.complete(task.id, { ok: true });
  o.complete(next.id, { ok: true });
});

test('failed tasks retry then drop and update stats', () => {
  const o = createOrchestrator({ maxRetries: 2 });
  const before = o.snapshot();
  o.enqueue({ type: 'examination', patientId: 'r1' });
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    const task = o.dequeue();
    assert.equal(task.attempts, attempt);
    const res = o.complete(task.id, { ok: false });
    assert.equal(res.status, attempt < 2 ? 'retrying' : 'dropped');
  }
  const after = o.snapshot();
  assert.equal(after.stats.retried - before.stats.retried, 2);
  assert.equal(after.stats.failed - before.stats.failed, 1);
  assert.equal(after.stats.dropped - before.stats.dropped, 1);
  assert.equal(after.queued, 0);
  assert.equal(after.running, 0);
});

test('care cycle cap closes an unrecovered patient and recovery ends it', () => {
  const o = createOrchestrator({ maxCareCycles: 2 });
  o.enqueue({ type: 'convalescence', patientId: 'k1', cycle: 0 });
  const r1 = o.complete(o.dequeue().id, { ok: true, recovered: false });
  assert.equal(r1.nextType, 'disease_onset');
  assert.equal(r1.cycle, 1);
  o.enqueue({ type: 'convalescence', patientId: 'k1', cycle: 1 });
  const r2 = o.complete(o.dequeue().id, { ok: true, recovered: false });
  assert.equal(r2.nextType, null);
  assert.equal(r2.exhausted, true);

  o.enqueue({ type: 'convalescence', patientId: 'k2', cycle: 0 });
  const r3 = o.complete(o.dequeue().id, { ok: true, recovered: true });
  assert.equal(r3.nextType, null);
  assert.equal(r3.exhausted, undefined);

  o.enqueue({ type: 'convalescence', patientId: 'k3', cycle: 0 });
  const malformed = o.dequeue();
  assert.throws(() => o.complete(malformed.id, { ok: true }), TypeError);
  assert.equal(o.snapshot().running, 0, 'a rejected outcome must not leave a hanging task');
});

test('reading_books completes with a statistics delta', () => {
  const o = createOrchestrator();
  const before = o.snapshot();
  o.enqueue({ type: 'reading_books', patientId: 'b1' });
  const task = o.dequeue();
  assert.equal(task.role, 'doctor');
  assert.equal(task.area, 'library');
  const res = o.complete(task.id, { ok: true });
  assert.equal(res.nextType, null);
  assert.equal(o.snapshot().stats.readingBooks - before.stats.readingBooks, 1);
});

test('invalid queue and transition input is rejected', () => {
  const o = createOrchestrator();
  assert.throws(() => o.enqueue({ type: 'not_an_event', patientId: 'x' }), TypeError);
  assert.throws(() => o.enqueue({ type: 'triage' }), TypeError);
  assert.throws(() => o.enqueue({ type: 'triage', patientId: 'x', priority: 1.5 }), TypeError);
  assert.throws(() => o.complete('missing-task-id', { ok: true }), TypeError);
});

test('apply registers the service and the model-visible orchestration tool', async () => {
  const registered = [];
  const provided = [];
  const ctx = {
    provide: (n, s) => { provided.push([n, s]); },
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
    effect: (fn) => { fn(); },
  };
  const service = apply(ctx, {});
  assert.equal(provided.length, 1);
  assert.equal(provided[0][0], SERVICE);
  assert.equal(provided[0][1], service);
  assert.equal(service.name, SERVICE);
  for (const method of ['enqueue', 'dequeue', 'complete', 'snapshot', 'projectPatientView', 'nextEvent', 'shouldReadBooks']) {
    assert.equal(typeof service[method], 'function');
  }
  assert.equal(registered.length, 1);
  const tool = registered[0];
  assert.equal(tool.name, TOOL);
  assert.equal(typeof tool.execute, 'function');
  assert.equal(tool.parameters.type, 'object');
  assert.ok(tool.parameters.required.includes('action'));
  assert.equal(tool.parameters.properties.action.enum.includes('enqueue'), true);

  const enq = await tool.execute({ action: 'enqueue', event: 'consultation', patientId: 'p1', priority: 0 });
  assert.equal(enq.action, 'enqueue');
  assert.equal(typeof enq.taskId, 'string');
  assert.equal(enq.task.type, 'consultation');
  assert.equal(enq.task.role, 'doctor');
  assert.equal(enq.task.area, 'consultation_room');

  const high = await tool.execute({ action: 'enqueue', event: 'triage', patientId: 'p2', priority: 5 });
  const dequeued = await tool.execute({ action: 'dequeue' });
  assert.equal(dequeued.task.id, high.taskId);
  assert.equal(dequeued.task.priority, 5);
  assert.equal(dequeued.queued, 1);
  assert.equal(dequeued.running, 1);

  const snap = await tool.execute({ action: 'snapshot' });
  assert.equal(snap.action, 'snapshot');
  assert.equal(snap.queued, 1);
  assert.equal(snap.running, 1);
  assert.equal(snap.stats.enqueued, 2);

  const done = await tool.execute({ action: 'complete', taskId: high.taskId, ok: true });
  assert.equal(done.action, 'complete');
  assert.equal(done.status, 'completed');
  assert.equal(done.nextType, 'registration');

  const pending = await tool.execute({ action: 'dequeue' });
  assert.equal(pending.task.id, enq.taskId);
  const closed = await tool.execute({ action: 'complete', taskId: enq.taskId, ok: true });
  assert.equal(closed.nextType, 'examination');
  const end = await tool.execute({ action: 'snapshot' });
  assert.equal(end.queued, 0);
  assert.equal(end.running, 0);
  const text = tool.output.render({}, end);
  assert.equal(text[0].type, 'text');
  assert.equal(JSON.parse(text[0].text).action, 'snapshot');
});

/**
 * Behaviour check against the real host context.
 * `entryId` and `role` are optional: the native contract probe calls
 * runtimeCheck(ctx, assert, {}) without harness metadata, while the
 * independent check always supplies them.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (entryId !== undefined) assert.equal(typeof entryId, 'string');
  if (role !== undefined) assert.equal(role, 'orchestration');

  assert.ok(ctx && ctx.agents && typeof ctx.agents.create === 'function', 'native agents.create must remain available');
  assert.ok(typeof ctx.agents.resume === 'function', 'native agents.resume must remain available');

  let svc;
  if (typeof ctx.get === 'function') {
    try {
      svc = ctx.get(SERVICE, false);
    } catch {
      svc = undefined;
    }
  }
  if (svc === undefined || svc === null) svc = ctx[SERVICE];
  assert.ok(svc && typeof svc === 'object', `installed Profile must register ${SERVICE}`);
  assert.equal(svc.name, SERVICE);
  for (const method of ['enqueue', 'dequeue', 'complete', 'snapshot', 'projectPatientView', 'nextEvent', 'shouldReadBooks']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} must be callable`);
  }

  // Care cycle: exact order, terminates after convalescence. The terminal
  // transition needs an explicit recovery outcome; only a true outcome closes
  // the cycle. The missing-outcome type error is asserted separately below.
  const walked = [];
  let cursor = 'disease_onset';
  while (cursor && walked.length <= CARE_CYCLE.length) {
    walked.push(cursor);
    cursor = svc.nextEvent(cursor, { recovered: true });
  }
  assert.equal(cursor, null);
  assert.deepEqual(walked, [...CARE_CYCLE]);
  assert.equal(svc.eventTypes.length, 9);
  assert.equal(svc.nextEvent('reading_books'), null);
  assert.throws(() => svc.nextEvent('convalescence'), TypeError);

  // 16 areas, one role and one area per event.
  assert.equal(svc.areas.length, 16);
  assert.equal(new Set(svc.areas).size, 16);
  for (const eventType of svc.eventTypes) {
    assert.equal(svc.eventRole[eventType], EVENT_ROLE[eventType]);
    assert.equal(svc.eventArea[eventType], EVENT_AREA[eventType]);
    assert.ok(svc.areas.includes(svc.eventArea[eventType]));
  }

  // Stage visibility.
  const patient = {
    basicInfo: { age: 55 },
    medicalHistory: ['chickenpox'],
    symptoms: ['blisters'],
    examinationReports: { pcr: 'positive' },
    diagnosis: 'herpes zoster',
  };
  assert.deepEqual(Object.keys(svc.projectPatientView('consultation', patient)).sort(), ['basicInfo', 'medicalHistory', 'symptoms']);
  assert.deepEqual(Object.keys(svc.projectPatientView('diagnosis', patient)).sort(), ['basicInfo', 'examinationReports', 'medicalHistory', 'symptoms']);
  assert.equal(svc.projectPatientView('examination', patient).examinationReports, undefined);
  assert.deepEqual(svc.projectPatientView('triage', patient), {});
  assert.throws(() => svc.projectPatientView('consultation', null), TypeError);

  // reading_books schedule.
  assert.equal(svc.shouldReadBooks({ onDuty: true, treatedCount: 10, interval: 5 }), false);
  assert.equal(svc.shouldReadBooks({ onDuty: false, treatedCount: 10, interval: 5 }), true);

  // Drain anything a previous phase left behind, then verify priority/FIFO.
  for (let i = 0; i < 50; i += 1) {
    const task = svc.dequeue();
    if (!task) break;
    svc.complete(task.id, { ok: true, recovered: true });
  }
  svc.enqueue({ type: 'consultation', patientId: 'rt-p1', priority: 0 });
  svc.enqueue({ type: 'triage', patientId: 'rt-p2', priority: 5 });
  const first = svc.dequeue();
  assert.equal(first.patientId, 'rt-p2');
  svc.complete(first.id, { ok: true });
  const second = svc.dequeue();
  assert.equal(second.patientId, 'rt-p1');
  svc.complete(second.id, { ok: true });

  // Retry then drop.
  const cfg = svc.snapshot().config;
  const beforeRetry = svc.snapshot();
  svc.enqueue({ type: 'examination', patientId: 'rt-retry' });
  for (let attempt = 0; attempt <= cfg.maxRetries; attempt += 1) {
    const task = svc.dequeue();
    assert.equal(task.attempts, attempt);
    const result = svc.complete(task.id, { ok: false });
    assert.equal(result.status, attempt < cfg.maxRetries ? 'retrying' : 'dropped');
  }
  const afterRetry = svc.snapshot();
  assert.equal(afterRetry.stats.retried - beforeRetry.stats.retried, cfg.maxRetries);
  assert.equal(afterRetry.stats.dropped - beforeRetry.stats.dropped, 1);
  assert.equal(afterRetry.stats.failed - beforeRetry.stats.failed, 1);

  // Care cycle cap and recovery closure.
  svc.enqueue({ type: 'convalescence', patientId: 'rt-cycle', cycle: 0 });
  for (let round = 1; round <= cfg.maxCareCycles; round += 1) {
    const result = svc.complete(svc.dequeue().id, { ok: true, recovered: false });
    if (round < cfg.maxCareCycles) {
      assert.equal(result.nextType, 'disease_onset');
      assert.equal(result.cycle, round);
      svc.enqueue({ type: 'convalescence', patientId: 'rt-cycle', cycle: round });
    } else {
      assert.equal(result.nextType, null);
      assert.equal(result.exhausted, true);
    }
  }
  svc.enqueue({ type: 'convalescence', patientId: 'rt-recovered', cycle: 0 });
  const recoveredTask = svc.dequeue();
  const recovered = svc.complete(recoveredTask.id, { ok: true, recovered: true });
  assert.equal(recovered.nextType, null);
  assert.equal(recovered.exhausted, undefined);

  // reading_books statistics.
  const beforeBooks = svc.snapshot();
  svc.enqueue({ type: 'reading_books', patientId: 'rt-books' });
  const bookTask = svc.dequeue();
  assert.equal(bookTask.role, 'doctor');
  assert.equal(bookTask.area, 'library');
  assert.equal(svc.complete(bookTask.id, { ok: true }).nextType, null);
  assert.equal(svc.snapshot().stats.readingBooks - beforeBooks.stats.readingBooks, 1);

  // Invalid input is rejected.
  assert.throws(() => svc.enqueue({ type: 'not_an_event', patientId: 'x' }), TypeError);
  assert.throws(() => svc.enqueue({ type: 'triage' }), TypeError);
  assert.throws(() => svc.enqueue({ type: 'triage', patientId: 'x', priority: 1.5 }), TypeError);
  assert.throws(() => svc.complete('missing-task-id', { ok: true }), TypeError);

  const done = svc.snapshot();
  assert.equal(done.queued, 0);
  assert.equal(done.running, 0);
}