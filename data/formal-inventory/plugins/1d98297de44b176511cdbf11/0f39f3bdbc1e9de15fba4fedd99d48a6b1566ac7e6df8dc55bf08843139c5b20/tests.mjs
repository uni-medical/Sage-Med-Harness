// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  ISSUE_TYPES,
  DEFAULT_MAX_ITERATIONS,
  SERVICE_KEY,
  EVENT_PREFIX,
  AUDIT_EVENT_TYPE,
  PLUGIN_RECORD_TYPE,
  normalizeVerifierResult,
  classifyIssue,
  buildAuditReport,
  mergeAuditReports,
  buildRepairPrompt,
  buildAuditEvent,
  runVerifierLoop,
  createVerifierFeedbackService,
  loadAppendPluginRecord,
  apply,
} from './index.mjs';

test('exports metadata', () => {
  assert.equal(name, 'pathwise-verifier-feedback');
  assert.deepEqual(inject, ['loader']);
  assert.equal(DEFAULT_MAX_ITERATIONS, 3);
  assert.equal(SERVICE_KEY, 'pathwiseVerifierFeedback');
  assert.equal(EVENT_PREFIX, 'pathwise-verifier-feedback');
  assert.equal(AUDIT_EVENT_TYPE, 'plugin:pathwise-verifier-feedback/run');
  assert.match(AUDIT_EVENT_TYPE, PLUGIN_RECORD_TYPE);
  assert.ok(AUDIT_EVENT_TYPE.includes(EVENT_PREFIX));
  assert.deepEqual([...ISSUE_TYPES], [
    'content-ambiguity',
    'content-complexity',
    'content-error',
    'format-inconsistency',
    'other',
  ]);
});

test('normalizeVerifierResult handles boolean', () => {
  assert.deepEqual(normalizeVerifierResult(true), { ok: true, errors: [] });
  const f = normalizeVerifierResult(false);
  assert.equal(f.ok, false);
  assert.equal(f.errors.length, 1);
});

test('normalizeVerifierResult handles ok/errors object', () => {
  const r = normalizeVerifierResult({ ok: false, errors: ['bad syntax', { message: 'type mismatch', code: 'E42' }] });
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 2);
  assert.equal(r.errors[1].code, 'E42');
});

test('normalizeVerifierResult infers from errors array', () => {
  assert.equal(normalizeVerifierResult({ errors: [] }).ok, true);
  assert.equal(normalizeVerifierResult({ errors: ['x'] }).ok, false);
});

test('normalizeVerifierResult rejects invalid input', () => {
  assert.throws(() => normalizeVerifierResult(null), TypeError);
  assert.throws(() => normalizeVerifierResult(42), TypeError);
  assert.throws(() => normalizeVerifierResult({}), TypeError);
  assert.throws(() => normalizeVerifierResult({ ok: false, errors: [42] }), TypeError);
});

test('classifyIssue maps keywords deterministically', () => {
  assert.equal(classifyIssue('typo in identifier'), 'content-error');
  assert.equal(classifyIssue('ambiguous threshold for high risk'), 'content-ambiguity');
  assert.equal(classifyIssue('unsupported aggregate expression'), 'content-complexity');
  assert.equal(classifyIssue('format: inconsistent indentation'), 'format-inconsistency');
  assert.equal(classifyIssue('something else entirely'), 'other');
  assert.throws(() => classifyIssue(''), TypeError);
  assert.throws(() => classifyIssue(undefined), TypeError);
});

test('buildAuditReport aggregates by type', () => {
  const report = buildAuditReport([
    'typo here',
    { message: 'ambiguous threshold', code: 'A1' },
    'format issue',
    'unknown thing',
  ]);
  assert.equal(report.total, 4);
  assert.equal(report.byType['content-error'], 1);
  assert.equal(report.byType['content-ambiguity'], 1);
  assert.equal(report.byType['format-inconsistency'], 1);
  assert.equal(report.byType.other, 1);
  assert.equal(report.findings[1].code, 'A1');
  assert.throws(() => buildAuditReport('nope'), TypeError);
});

test('buildRepairPrompt preserves raw error text and verifier codes', () => {
  const p = buildRepairPrompt({ attempt: 1, maxIterations: 3, errors: ['line 4: unknown identifier'], artifactLabel: 'definitions.cql' });
  assert.match(p, /attempt 1 of 3/);
  assert.match(p, /definitions\.cql/);
  assert.match(p, /line 4: unknown identifier/);

  const withCode = buildRepairPrompt({
    attempt: 2,
    maxIterations: 3,
    errors: [{ message: 'line 4: typo in identifier', code: 'CQL001' }],
  });
  assert.match(withCode, /attempt 2 of 3/);
  assert.match(withCode, /\[CQL001\] line 4: typo in identifier/);

  assert.throws(() => buildRepairPrompt({ attempt: 0, maxIterations: 3, errors: ['x'] }), TypeError);
  assert.throws(() => buildRepairPrompt({ attempt: 1, maxIterations: 3, errors: [] }), TypeError);
});

test('mergeAuditReports keeps distinct findings and deduplicates repeats', () => {
  const first = buildAuditReport(['typo in identifier', { message: 'ambiguous threshold for high risk', code: 'CQL001' }]);
  const second = buildAuditReport([{ message: 'ambiguous threshold for high risk', code: 'CQL001' }]);
  const merged = mergeAuditReports([first, second]);
  assert.equal(merged.total, 2);
  assert.equal(merged.byType['content-error'], 1);
  assert.equal(merged.byType['content-ambiguity'], 1);
  assert.equal(merged.findings[1].code, 'CQL001');
  assert.deepEqual(merged.findings.map((f) => f.index), [0, 1]);

  const repeated = mergeAuditReports([
    buildAuditReport(['unsupported weighted aggregate expression']),
    buildAuditReport(['unsupported weighted aggregate expression']),
    buildAuditReport(['unsupported weighted aggregate expression']),
  ]);
  assert.equal(repeated.total, 1, 'the same error repeated by retries is one finding, not three');
  assert.equal(repeated.byType['content-complexity'], 1);
  assert.throws(() => mergeAuditReports('nope'), TypeError);
  assert.throws(() => mergeAuditReports([{}]), TypeError);
});

test('buildAuditEvent marks one run as a plugin-namespaced audit record', () => {
  const audit = buildAuditReport([{ message: 'line 4: typo in identifier', code: 'CQL001' }, 'ambiguous threshold']);
  const event = buildAuditEvent({
    runId: 'run-1',
    ok: false,
    iterations: 3,
    maxIterations: 3,
    exhausted: true,
    audit,
    artifactLabel: 'definitions.cql',
    sessionId: 'session-1',
  });
  assert.equal(event.type, AUDIT_EVENT_TYPE);
  assert.match(event.type, PLUGIN_RECORD_TYPE, 'record type must follow the DSH plugin record grammar');
  assert.ok(event.type.includes(EVENT_PREFIX));
  assert.equal(event.data.runId, 'run-1');
  assert.equal(event.data.sessionId, 'session-1');
  assert.equal(event.data.ok, false);
  assert.equal(event.data.exhausted, true);
  assert.equal(event.data.totalFindings, 2);
  assert.equal(event.data.byType['content-error'], 1);
  assert.equal(event.data.byType['content-ambiguity'], 1);
  assert.equal(event.data.findings.length, 2);
  assert.equal(event.data.findings[0].code, 'CQL001');
  assert.equal(event.data.artifactLabel, 'definitions.cql');
  assert.deepEqual(JSON.parse(JSON.stringify(event.data)), event.data, 'audit payload must be JSON lossless');
  assert.throws(() => buildAuditEvent({ runId: 'x' }), TypeError);
  assert.throws(() => buildAuditEvent({ runId: 'x', ok: true, iterations: 1, maxIterations: 3, exhausted: false, audit: {}, sessionId: 's' }), TypeError);
});

test('runVerifierLoop succeeds on first attempt', async () => {
  const res = await runVerifierLoop({
    generate: () => 'good',
    verify: () => true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.iterations, 1);
  assert.equal(res.exhausted, false);
  assert.equal(res.audit.total, 0);
  assert.equal(res.maxIterations, 3);
});

test('runVerifierLoop repairs then succeeds with an aggregate audit', async () => {
  const seen = [];
  let n = 0;
  const res = await runVerifierLoop({
    generate: (fb) => { seen.push(fb); n += 1; return `v${n}`; },
    verify: (a) => a === 'v2' ? true : { ok: false, errors: [{ message: 'typo in v1', code: 'E7' }] },
    artifactLabel: 'definitions.cql',
  });
  assert.equal(res.ok, true);
  assert.equal(res.iterations, 2);
  assert.equal(seen[0], null);
  assert.match(seen[1], /typo in v1/);
  assert.match(seen[1], /\[E7\]/);
  assert.match(seen[1], /attempt 1 of 3/);
  assert.match(seen[1], /definitions\.cql/);
  assert.equal(res.audit.total, 1);
  assert.equal(res.audit.findings[0].code, 'E7');
  assert.equal(res.history.length, 2);
  assert.equal(res.history[0].ok, false);
  assert.equal(res.history[1].ok, true);
});

test('runVerifierLoop exhausts at maxIterations without inflating findings', async () => {
  let calls = 0;
  const res = await runVerifierLoop({
    generate: () => { calls += 1; return 'bad'; },
    verify: () => ({ ok: false, errors: ['ambiguous threshold'] }),
    maxIterations: 3,
  });
  assert.equal(res.ok, false);
  assert.equal(res.exhausted, true);
  assert.equal(res.iterations, 3);
  assert.equal(calls, 3);
  assert.equal(res.audit.byType['content-ambiguity'], 1);
  assert.equal(res.history.length, 3);
});

test('runVerifierLoop rejects bad args', async () => {
  await assert.rejects(() => runVerifierLoop({}), TypeError);
  await assert.rejects(() => runVerifierLoop({ generate: () => 1 }), TypeError);
  await assert.rejects(() => runVerifierLoop({ generate: () => 1, verify: () => true, maxIterations: 0 }), TypeError);
});

test('service records runs and notifies listeners', async () => {
  const svc = createVerifierFeedbackService({ maxIterations: 2 });
  const events = [];
  svc.onRecord((e) => events.push(e));
  const r = await svc.evaluate({ generate: () => 'x', verify: () => true });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, null);
  assert.equal(svc.getRuns().length, 1);
  assert.equal(events.length, 1);
  assert.equal(svc.getLastRun().runId, r.runId);
  assert.throws(() => createVerifierFeedbackService({ maxIterations: -1 }), TypeError);
});

test('service writes exactly one SDK plugin record per accepted run', async () => {
  const writes = [];
  const session = {
    id: 'session-unit-1',
    append: () => { throw new Error('raw session.append must not be used for audit records'); },
  };
  const svc = createVerifierFeedbackService({
    appendPluginRecord: (target, type, data) => { writes.push({ target, type, data }); return 0; },
  });
  let attempt = 0;
  const result = await svc.evaluate({
    session,
    artifactLabel: 'definitions.cql',
    generate: () => { attempt += 1; return `draft-${attempt}`; },
    verify: (artifact) => artifact === 'draft-2'
      ? { ok: true, errors: [] }
      : { ok: false, errors: [{ message: 'line 4: typo in identifier', code: 'CQL001' }, 'ambiguous threshold for high risk'] },
  });
  assert.equal(result.ok, true);
  assert.equal(result.iterations, 2);
  assert.equal(result.sessionId, 'session-unit-1');
  assert.equal(result.audit.total, 2);
  assert.equal(writes.length, 1, 'one run must produce one audit record, not one per retry');
  assert.equal(writes[0].target, session);
  assert.equal(writes[0].type, AUDIT_EVENT_TYPE);
  assert.match(writes[0].type, PLUGIN_RECORD_TYPE);
  assert.ok(writes[0].type.includes(EVENT_PREFIX));
  assert.equal(writes[0].data.runId, result.runId);
  assert.equal(writes[0].data.sessionId, 'session-unit-1');
  assert.equal(writes[0].data.ok, true);
  assert.equal(writes[0].data.totalFindings, 2);
  assert.equal(writes[0].data.byType['content-error'], 1);
  assert.equal(writes[0].data.byType['content-ambiguity'], 1);
  assert.equal(writes[0].data.findings[0].code, 'CQL001');
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0].data)), writes[0].data);
  assert.equal(svc.getLastRun().sessionId, 'session-unit-1');
});

test('service refuses to audit into a session without the official plugin record writer', async () => {
  const svc = createVerifierFeedbackService();
  const session = { id: 'session-unit-2', append: () => {} };
  await assert.rejects(
    () => svc.evaluate({ session, generate: () => 'x', verify: () => true }),
    TypeError,
  );
  assert.equal(svc.getRuns().length, 0, 'a rejected evaluation must not leave a run record');
});

test('service validates the session contract and leaves no state on rejection', async () => {
  const writes = [];
  const svc = createVerifierFeedbackService({
    appendPluginRecord: (session, type, data) => { writes.push({ session, type, data }); return 0; },
  });
  await assert.rejects(() => svc.evaluate({ session: {}, generate: () => 'x', verify: () => true }), TypeError);
  await assert.rejects(() => svc.evaluate({ session: { id: '', append: () => {} }, generate: () => 'x', verify: () => true }), TypeError);
  await assert.rejects(() => svc.evaluate({ generate: () => 'x' }), TypeError);
  await assert.rejects(
    () => svc.evaluate({ session: { id: 's', append: () => {} }, generate: () => 'x', verify: () => ({ ok: false, errors: [42] }) }),
    TypeError,
  );
  assert.equal(svc.getRuns().length, 0);
  assert.equal(writes.length, 0);
});

test('apply loads appendPluginRecord from the host and provides the service', async () => {
  const writes = [];
  const provided = new Map();
  let specifier = null;
  const ctx = {
    provide(key, value) { provided.set(key, value); },
    loader: {
      async import(requested) {
        specifier = requested;
        return {
          appendPluginRecord(session, type, data) {
            writes.push({ session, type, data });
            return 0;
          },
        };
      },
    },
  };
  const returned = await apply(ctx, {});
  assert.equal(returned, undefined, 'apply must not return a non-disposer effect (cordis Invalid effect)');
  assert.equal(specifier, '@deepseek-ai/dsh-session');
  assert.ok(provided.has(SERVICE_KEY), 'apply must provide the service on the host context');
  const svc = provided.get(SERVICE_KEY);
  assert.equal(svc.maxIterations, 3);

  const session = { id: 'session-apply-1', append: () => {} };
  const result = await svc.evaluate({ session, generate: () => 'ok', verify: () => true });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].type, AUDIT_EVENT_TYPE);
  assert.equal(writes[0].data.runId, result.runId);
  assert.equal(writes[0].data.totalFindings, 0);
});

test('apply rejects a host without the loader or without appendPluginRecord', async () => {
  await assert.rejects(() => apply({ provide() {} }, {}), TypeError);
  await assert.rejects(
    () => apply({ provide() {}, loader: { import: async () => ({}) } }, {}),
    TypeError,
  );
  await assert.rejects(
    () => apply({ provide() {}, loader: { import: async () => ({ appendPluginRecord: 42 }) } }, {}),
    TypeError,
  );
  await assert.rejects(() => loadAppendPluginRecord(undefined), TypeError);
});

export async function runtimeCheck(ctx, assert, options = {}) {
  // 独立检查传入 {entryId, role}；原生 Profile 自检不传，二者都不能改变行为断言。
  const { entryId, role } = options || {};
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback');
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');

  const viaReflect = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined;
  const svc = viaReflect === undefined ? ctx[SERVICE_KEY] : viaReflect;
  assert.ok(svc, 'the installed pathwiseVerifierFeedback service must be readable from the host');
  assert.equal(typeof svc.evaluate, 'function');
  assert.equal(typeof svc.getRuns, 'function');
  assert.equal(typeof svc.getLastRun, 'function');
  assert.equal(typeof svc.onRecord, 'function');
  assert.equal(svc.maxIterations, DEFAULT_MAX_ITERATIONS);

  const runsBefore = svc.getRuns().length;

  // 真实宿主 session：审计记录必须由服务通过 SDK 的 appendPluginRecord 写入该会话。
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'a real DSH session is required');
  assert.equal(typeof session.append, 'function');
  assert.equal(typeof session.snapshotEvents, 'function');
  assert.equal(session.header.cwd, process.cwd(), 'session must carry the real working directory');

  const auditRecordsFor = (runId) => session.snapshotEvents()
    .filter((event) => event && event.data && event.data.runId === runId);

  const feedbacks = [];
  let draft = 0;
  const repaired = await svc.evaluate({
    session,
    artifactLabel: 'definitions.cql',
    generate: (feedback) => {
      feedbacks.push(feedback);
      draft += 1;
      return feedback === null ? 'draft-definitions' : 'fixed-definitions';
    },
    verify: (artifact) => artifact === 'fixed-definitions'
      ? { ok: true, errors: [] }
      : { ok: false, errors: [{ message: 'line 4: typo in identifier', code: 'CQL001' }, 'ambiguous threshold for high risk'] },
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.iterations, 2);
  assert.equal(repaired.exhausted, false);
  assert.equal(draft, 2);
  assert.equal(feedbacks.length, 2);
  assert.equal(feedbacks[0], null);
  assert.match(feedbacks[1], /line 4: typo in identifier/);
  assert.match(feedbacks[1], /ambiguous threshold for high risk/);
  assert.match(feedbacks[1], /attempt 1 of 3/);
  assert.match(feedbacks[1], /definitions\.cql/);
  assert.match(feedbacks[1], /\[CQL001\]/);
  assert.equal(repaired.audit.total, 2);
  assert.equal(repaired.audit.byType['content-error'], 1);
  assert.equal(repaired.audit.byType['content-ambiguity'], 1);
  assert.equal(repaired.audit.findings[0].code, 'CQL001');
  assert.equal(repaired.history.length, 2);
  assert.equal(repaired.history[0].ok, false);
  assert.equal(repaired.history[1].ok, true);
  assert.equal(repaired.sessionId, session.id);

  // 审计记录必须是 SDK 支持的 ignorable plugin record（一次运行一条）。
  const repairedRecords = auditRecordsFor(repaired.runId);
  assert.equal(repairedRecords.length, 1, 'one evaluation run must write exactly one audit record');
  const record = repairedRecords[0];
  assert.equal(record.ignorable, true, 'audit record must be marked ignorable by the SDK');
  assert.match(record.type, PLUGIN_RECORD_TYPE, 'audit record type must follow the plugin record grammar');
  assert.ok(record.type.includes(EVENT_PREFIX));
  assert.equal(record.data.ok, true);
  assert.equal(record.data.totalFindings, 2);
  assert.equal(record.data.byType['content-error'], 1);
  assert.equal(record.data.findings[0].code, 'CQL001');
  assert.equal(record.data.sessionId, session.id);
  assert.equal(record.data.artifactLabel, 'definitions.cql');
  assert.deepEqual(JSON.parse(JSON.stringify(record.data)), record.data, 'audit payload must be JSON lossless');

  // 原生存储读回：持久化层接受该扩展记录并原样返回。
  const query = (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('sessionQuery') : undefined) ?? ctx.sessionQuery;
  assert.ok(query && typeof query.readSession === 'function', 'real sessionQuery.readSession is required for storage readback');
  if (ctx.sessions && typeof ctx.sessions.flush === 'function') await ctx.sessions.flush(session);
  const stored = await query.readSession(session.id);
  assert.ok(stored && Array.isArray(stored.events), 'readSession must return the stored event log');
  const storedRecord = stored.events.filter((event) => event && event.data && event.data.runId === repaired.runId);
  assert.equal(storedRecord.length, 1, 'the audit record must survive native storage readback');
  assert.equal(storedRecord[0].ignorable, true);
  assert.deepEqual(storedRecord[0].data, JSON.parse(JSON.stringify(record.data)), 'stored audit payload must round-trip unchanged');

  // 耗尽路径：确定性校验器始终失败时必须如实报告失败，且同一错误不重复计数。
  let generated = 0;
  let verified = 0;
  const exhausted = await svc.evaluate({
    session,
    generate: () => { generated += 1; return 'always-bad'; },
    verify: () => { verified += 1; return { ok: false, errors: ['unsupported aggregate expression requiring weighted score'] }; },
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.iterations, 3);
  assert.equal(generated, 3);
  assert.equal(verified, 3);
  assert.equal(exhausted.history.length, 3);
  assert.equal(exhausted.audit.byType['content-complexity'], 1);
  assert.equal(exhausted.audit.total, 1, 'retries of the same problem must not inflate the audit');
  assert.equal(auditRecordsFor(exhausted.runId).length, 1);

  // 显式预算：maxIterations=2 时刚好两次，耗尽且仍只算一条问题。
  const capped = await svc.evaluate({
    session,
    maxIterations: 2,
    generate: () => 'always-bad',
    verify: () => ({ ok: false, errors: [{ message: 'line 4: typo in identifier', code: 'CQL002' }] }),
  });
  assert.equal(capped.ok, false);
  assert.equal(capped.iterations, 2);
  assert.equal(capped.exhausted, true);
  assert.equal(capped.audit.total, 1);
  assert.equal(capped.audit.findings[0].code, 'CQL002');

  // 五类分类：一次尝试覆盖全部类别，第二次通过。
  const classified = await svc.evaluate({
    session,
    generate: (feedback) => feedback === null ? 'draft' : 'fixed',
    verify: (artifact) => artifact === 'fixed' ? { ok: true, errors: [] } : {
      ok: false,
      errors: [
        'typo in node identifier',
        'ambiguous threshold for high risk',
        'unsupported weighted aggregate expression',
        'format: inconsistent indentation',
        'free text that maps nowhere',
      ],
    },
  });
  assert.equal(classified.ok, true);
  assert.equal(classified.iterations, 2);
  assert.equal(classified.audit.total, 5);
  assert.equal(classified.audit.findings.length, 5);
  for (const type of ISSUE_TYPES) assert.equal(classified.audit.byType[type], 1, `exactly one finding of ${type}`);
  assert.equal(auditRecordsFor(classified.runId).length, 1);

  // 缺失或非法输入的拒绝路径：不得写审计、不得留下运行记录。
  const recordsBefore = session.snapshotEvents().filter((event) => event && event.data && typeof event.data.runId === 'string').length;
  await assert.rejects(() => svc.evaluate({ generate: () => 'x' }), TypeError);
  await assert.rejects(() => svc.evaluate({ generate: () => 'x', verify: () => ({ ok: false, errors: [42] }) }), TypeError);
  await assert.rejects(() => svc.evaluate({ session: 'not-a-session', generate: () => 'x', verify: () => true }), TypeError);
  assert.equal(session.snapshotEvents().filter((event) => event && event.data && typeof event.data.runId === 'string').length, recordsBefore);

  assert.equal(svc.getRuns().length, runsBefore + 4);
  assert.equal(svc.getLastRun().runId, classified.runId);
  assert.equal(svc.getLastRun().sessionId, session.id);
}