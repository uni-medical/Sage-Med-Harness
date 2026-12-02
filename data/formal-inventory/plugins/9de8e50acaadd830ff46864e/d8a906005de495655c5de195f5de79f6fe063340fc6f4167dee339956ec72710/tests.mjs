// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  pseudonymize,
  contentAddress,
  canRead,
  aggregateDeidentified,
  minimizeRecord,
  createGovernanceService,
  apply,
  name,
  inject,
} from './index.mjs';

const SALT = 'unit-test-salt';
const CLOCK = () => '2026-01-01T00:00:00.000Z';

test('plugin metadata', () => {
  assert.equal(name, 'medlog-access-governance');
  assert.deepEqual(inject, []);
});

test('pseudonymize is deterministic and salt-sensitive', () => {
  const a = pseudonymize('MRN-123', 's1');
  const b = pseudonymize('MRN-123', 's1');
  const c = pseudonymize('MRN-123', 's2');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^psn_[0-9a-f]{32}$/);
  assert.ok(!a.includes('MRN-123'));
});

test('pseudonymize requires an explicit salt and rejects bad input', () => {
  assert.throws(() => pseudonymize('x', undefined), TypeError);
  assert.throws(() => pseudonymize('', 's'), TypeError);
  assert.throws(() => pseudonymize('x', ''), TypeError);
  assert.throws(() => pseudonymize(42, 's'), TypeError);
});

test('contentAddress is stable and distinguishes payloads', () => {
  const a = contentAddress('hello');
  const b = contentAddress('hello');
  const c = contentAddress('world');
  assert.equal(a.ref, b.ref);
  assert.notEqual(a.ref, c.ref);
  assert.equal(a.bytes, 5);
  assert.match(a.ref, /^cas:sha256:[0-9a-f]{64}$/);
});

test('contentAddress rejects null', () => {
  assert.throws(() => contentAddress(null), TypeError);
  assert.throws(() => contentAddress(undefined), TypeError);
});

test('canRead enforces roles and grants', () => {
  const grants = [{ role: 'reader', recordId: 'e1' }, { role: 'auditor', recordId: '*' }];
  assert.equal(canRead('admin', grants, 'e9'), true);
  assert.equal(canRead('reader', grants, 'e1'), true);
  assert.equal(canRead('reader', grants, 'e2'), false);
  assert.equal(canRead('auditor', grants, 'e2'), true);
  assert.equal(canRead('nobody', grants, 'e1'), false);
  assert.equal(canRead('reader', null, 'e1'), false);
});

test('aggregateDeidentified counts and sorts', () => {
  const recs = [{ g: 'b' }, { g: 'a' }, { g: 'b' }, { g: null }, {}];
  const out = aggregateDeidentified(recs, 'g');
  assert.equal(out.total, 3);
  assert.deepEqual(out.buckets, [{ value: 'a', count: 1 }, { value: 'b', count: 2 }]);
});

test('aggregateDeidentified rejects bad input', () => {
  assert.throws(() => aggregateDeidentified('nope', 'g'), TypeError);
  assert.throws(() => aggregateDeidentified([], ''), TypeError);
});

test('minimizeRecord strips raw media and pseudonymizes ids', () => {
  const out = minimizeRecord({ eventId: 'e1', patientId: 'MRN-1', userId: 'NPI-2', media: 'rawbytes', payload: { a: 1 } }, SALT);
  assert.equal(out.eventId, 'e1');
  assert.match(out.patientPseudonym, /^psn_[0-9a-f]{32}$/);
  assert.match(out.userPseudonym, /^psn_[0-9a-f]{32}$/);
  assert.match(out.mediaRef, /^cas:sha256:[0-9a-f]{64}$/);
  assert.match(out.payloadRef, /^cas:sha256:[0-9a-f]{64}$/);
  assert.equal(out.media, undefined);
  assert.equal(out.patientId, undefined);
});

test('service append is write-only and read is role gated with audit', () => {
  const svc = createGovernanceService({ pseudonymSalt: SALT, now: CLOCK, grants: [{ role: 'reader', recordId: 'e1' }] });
  const res = svc.append({ eventId: 'e1', patientId: 'MRN-9', media: 'img' });
  assert.deepEqual(res, { eventId: 'e1', accepted: true });
  assert.throws(() => svc.append({ eventId: 'e1' }), /duplicate/);
  const rec = svc.read('reader', 'e1');
  assert.equal(rec.eventId, 'e1');
  assert.equal(rec.media, undefined);
  assert.throws(() => svc.read('reader', 'e2'), (e) => e.code === 'EACCES');
  const audit = svc.listAudit();
  assert.equal(audit.length, 3);
  assert.equal(audit[0].action, 'append');
  assert.equal(audit[1].outcome, 'granted');
  assert.equal(audit[2].outcome, 'denied');
  // 注入的时钟被实际采用，而不是固定纪元常量。
  assert.equal(audit[0].at, '2026-01-01T00:00:00.000Z');
  assert.equal(audit[2].at, '2026-01-01T00:00:00.000Z');
});

test('every read attempt is audited, including denials for known and unknown roles', () => {
  const svc = createGovernanceService({ pseudonymSalt: SALT });
  svc.append({ eventId: 'e1' });
  assert.throws(() => svc.read('reader', 'e1'), (e) => e.code === 'EACCES');
  assert.throws(() => svc.read('auditor', 'e1'), (e) => e.code === 'EACCES');
  assert.throws(() => svc.read('nobody', 'e1'), (e) => e.code === 'EACCES');
  assert.deepEqual(
    svc.listAudit().map((e) => [e.action, e.outcome, e.role]),
    [
      ['append', 'accepted', undefined],
      ['read', 'denied', 'reader'],
      ['read', 'denied', 'auditor'],
      ['read', 'denied', 'nobody'],
    ],
  );
});

test('service queue flush drains and reports errors', () => {
  const svc = createGovernanceService({ pseudonymSalt: SALT });
  svc.enqueue({ eventId: 'q1' });
  svc.enqueue({ eventId: 'q1' });
  assert.equal(svc.backlog().depth, 2);
  const out = svc.flush();
  assert.equal(out.length, 2);
  assert.equal(out[0].accepted, true);
  assert.equal(out[1].accepted, false);
  assert.equal(svc.size(), 1);
  assert.equal(svc.flush().length, 0);
  assert.equal(svc.backlog().depth, 0);
});

test('queue exposes drop accounting when a bound is configured', () => {
  const svc = createGovernanceService({ pseudonymSalt: SALT, maxQueue: 1 });
  const first = svc.enqueue({ eventId: 'a' });
  const second = svc.enqueue({ eventId: 'b' });
  assert.equal(first.queued, 1);
  assert.equal(second.dropped, true);
  assert.equal(svc.backlog().dropped, 1);
  assert.equal(svc.backlog().depth, 1);
  const flushed = svc.flush();
  assert.equal(flushed.length, 1);
  assert.equal(svc.size(), 1);
});

test('queue can drain at a configured threshold without a caller flush', () => {
  const svc = createGovernanceService({ pseudonymSalt: SALT, autoFlushAt: 2 });
  svc.enqueue({ eventId: 't1' });
  assert.equal(svc.size(), 0);
  const out = svc.enqueue({ eventId: 't2' });
  assert.equal(svc.backlog().depth, 0);
  assert.equal(out.flushed, 2);
  assert.equal(out.accepted, 2);
  assert.equal(svc.size(), 2);
});

test('per-deployment random salt is not shared between service instances', () => {
  const a = createGovernanceService({});
  const b = createGovernanceService({});
  a.append({ eventId: 'e1', patientId: 'MRN-1' });
  b.append({ eventId: 'e1', patientId: 'MRN-1' });
  const pa = a.read('admin', 'e1').patientPseudonym;
  const pb = b.read('admin', 'e1').patientPseudonym;
  assert.match(pa, /^psn_[0-9a-f]{32}$/);
  assert.match(pb, /^psn_[0-9a-f]{32}$/);
  assert.notEqual(pa, pb);
});

test('service exportAggregate returns deidentified buckets', () => {
  const svc = createGovernanceService({ pseudonymSalt: SALT });
  svc.append({ eventId: 'a', payload: 'x' });
  svc.append({ eventId: 'b', payload: 'x' });
  const agg = svc.exportAggregate('payloadRef');
  assert.equal(agg.total, 2);
  assert.equal(agg.buckets.length, 1);
  assert.equal(agg.buckets[0].count, 2);
  assert.equal(svc.exportAggregate('patientId').total, 0);
  assert.deepEqual(svc.exportAggregate('patientId').buckets, []);
});

test('apply provides service on ctx', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; } };
  const svc = apply(ctx, { pseudonymSalt: SALT, grants: [{ role: 'reader', recordId: '*' }] });
  assert.equal(provided.medlogAccessGovernance, svc);
  svc.append({ eventId: 'z' });
  assert.equal(svc.read('reader', 'z').eventId, 'z');
});

// ---- 真实 DSH Profile 运行时检查：使用宿主已安装实例，不新建 fake ctx ----
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 宿主 native 阶段不传 role（见 review.json F1），仅在提供时校验声明。
  if (role !== undefined) assert.equal(role, 'permissions', 'this entry declares harness role permissions');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real DSH Context with reflect is required');

  const svc = ctx.reflect.get('medlogAccessGovernance');
  assert.ok(svc && typeof svc === 'object', 'plugin must provide the medlogAccessGovernance service');
  for (const method of ['append', 'read', 'listAudit', 'enqueue', 'flush', 'exportAggregate']) {
    assert.equal(typeof svc[method], 'function', 'service.' + method + ' must be a real function');
  }
  assert.equal(typeof svc.backlog, 'function', 'service.backlog must expose queue depth/drop counters');

  const nonce = randomUUID().replace(/-/g, '').slice(0, 10);
  const eventId = 'rt-' + nonce;
  const patient = 'MRN-RT-' + nonce;
  const rawMedia = 'raw-media-bytes-' + nonce;
  const recordsBefore = svc.exportAggregate('eventId').total;
  const auditBefore = svc.listAudit().length;

  // 允许路径：write-only 写入 + admin 可读，读回只有假名与内容引用。
  const receipt = svc.append({ eventId, patientId: patient, userId: 'NPI-RT-' + nonce, media: rawMedia });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.eventId, eventId);
  assert.ok(!JSON.stringify(receipt).includes(patient), 'receipt must not echo the patient identifier');
  assert.ok(!JSON.stringify(receipt).includes(rawMedia), 'receipt must not echo raw media');
  assert.equal(svc.exportAggregate('eventId').total, recordsBefore + 1);

  const rec = svc.read('admin', eventId);
  assert.equal(rec.eventId, eventId);
  assert.equal(rec.media, undefined);
  assert.equal(rec.patientId, undefined);
  assert.equal(rec.userId, undefined);
  assert.match(rec.patientPseudonym, /^psn_[0-9a-f]{32}$/);
  assert.match(rec.mediaRef, /^cas:sha256:[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(rec).includes(patient));
  assert.ok(!JSON.stringify(rec).includes(rawMedia));

  // 拒绝路径：无授权 reader 被拒（EACCES）并留审计。
  let denied = false;
  try {
    svc.read('reader', eventId);
  } catch (err) {
    denied = err instanceof Error && err.code === 'EACCES';
  }
  assert.equal(denied, true, 'unauthorized read must be denied');

  const auditAfter = svc.listAudit();
  assert.equal(auditAfter.length, auditBefore + 3, 'append + granted read + denied read must append three entries');
  assert.deepEqual(
    auditAfter.slice(-3).map((e) => [e.action, e.outcome]),
    [['append', 'accepted'], ['read', 'granted'], ['read', 'denied']],
  );
  assert.equal(auditAfter[auditAfter.length - 1].role, 'reader');

  // 缺失/空输入路径。
  let emptyRejected = false;
  try {
    svc.read('admin', '');
  } catch (err) {
    emptyRejected = err instanceof TypeError;
  }
  assert.equal(emptyRejected, true, 'empty eventId must raise TypeError');
  assert.equal(svc.read('admin', 'missing-' + nonce), null);
  assert.equal(svc.listAudit()[svc.listAudit().length - 1].outcome, 'missing');

  // 异步队列不阻塞：enqueue 立即返回，flush 才落库。
  const storeBeforeQueue = svc.exportAggregate('eventId').total;
  const auditBeforeQueue = svc.listAudit().length;
  const queuedFirst = svc.enqueue({ eventId: 'rt-q-' + nonce });
  const queuedSecond = svc.enqueue({ eventId: 'rt-q-' + nonce });
  assert.equal(queuedFirst.queued >= 1, true);
  assert.ok(queuedSecond.queued > queuedFirst.queued, 'queue depth must grow without writing');
  assert.equal(svc.exportAggregate('eventId').total, storeBeforeQueue);
  assert.equal(svc.listAudit().length, auditBeforeQueue);
  const flushed = svc.flush();
  assert.equal(flushed.filter((r) => r.accepted === true).length, 1);
  assert.equal(flushed.filter((r) => r.accepted === false).length, 1);
  assert.equal(svc.exportAggregate('eventId').total, storeBeforeQueue + 1);
  assert.deepEqual(svc.flush(), []);
  assert.equal(svc.backlog().depth, 0);
}