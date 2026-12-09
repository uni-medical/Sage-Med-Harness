// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRequirement,
  normalizeCandidates,
  computeObservation,
  compareObservation,
  computeResidual,
  auditCandidateSet,
  reduceSessionEvent,
  createAuditService,
  formatAuditFeedback,
  apply,
  name,
  inject,
} from './index.mjs';

test('plugin exports name and inject declares systemPrompt', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('systemPrompt'));
});

test('normalizeRequirement accepts valid requirement', () => {
  const r = normalizeRequirement({ id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 });
  assert.equal(r.ok, true);
  assert.equal(r.requirement.id, 'qed');
  assert.equal(r.requirement.operator, '>=');
});

test('normalizeRequirement rejects missing id', () => {
  const r = normalizeRequirement({ field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 });
  assert.equal(r.ok, false);
});

test('normalizeRequirement rejects bad aggregation', () => {
  const r = normalizeRequirement({ id: 'x', field: 'qed', aggregation: 'median', operator: '>=', threshold: 0.5 });
  assert.equal(r.ok, false);
});

test('normalizeRequirement rejects non-finite threshold', () => {
  const r = normalizeRequirement({ id: 'x', field: 'qed', aggregation: 'min', operator: '>=', threshold: NaN });
  assert.equal(r.ok, false);
});

test('normalizeCandidates rejects non-array', () => {
  const r = normalizeCandidates({});
  assert.equal(r.ok, false);
});

test('normalizeCandidates rejects non-numeric property', () => {
  const r = normalizeCandidates([{ id: 'a', properties: { qed: 'high' } }]);
  assert.equal(r.ok, false);
});

test('computeObservation min picks worst lower-bound molecule', () => {
  const req = { id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 };
  const cands = [
    { id: 'a', properties: { qed: 0.9 } },
    { id: 'b', properties: { qed: 0.3 } },
    { id: 'c', properties: { qed: 0.7 } },
  ];
  const r = computeObservation(req, cands);
  assert.equal(r.ok, true);
  assert.equal(r.observation, 0.3);
});

test('computeObservation max picks worst upper-bound molecule', () => {
  const req = { id: 'sas', field: 'sas', aggregation: 'max', operator: '<=', threshold: 3.0 };
  const cands = [
    { id: 'a', properties: { sas: 2.1 } },
    { id: 'b', properties: { sas: 4.5 } },
  ];
  const r = computeObservation(req, cands);
  assert.equal(r.ok, true);
  assert.equal(r.observation, 4.5);
});

test('computeObservation cardinality returns pool size', () => {
  const req = { id: 'n', field: 'n', aggregation: 'cardinality', operator: '>=', threshold: 5 };
  const cands = [{ id: 'a', properties: {} }, { id: 'b', properties: {} }];
  const r = computeObservation(req, cands);
  assert.equal(r.ok, true);
  assert.equal(r.observation, 2);
});

test('computeObservation set requires identical values', () => {
  const req = { id: 'dvs', field: 'dvs', aggregation: 'set', operator: '>=', threshold: 0.8 };
  const ok = computeObservation(req, [
    { id: 'a', properties: { dvs: 0.85 } },
    { id: 'b', properties: { dvs: 0.85 } },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.observation, 0.85);
  const bad = computeObservation(req, [
    { id: 'a', properties: { dvs: 0.85 } },
    { id: 'b', properties: { dvs: 0.9 } },
  ]);
  assert.equal(bad.ok, false);
});

test('computeObservation rejects empty set for non-cardinality', () => {
  const req = { id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 };
  const r = computeObservation(req, []);
  assert.equal(r.ok, false);
});

test('compareObservation handles strict and non-strict operators', () => {
  assert.equal(compareObservation(0.5, '>=', 0.5).satisfied, true);
  assert.equal(compareObservation(0.5, '>', 0.5).satisfied, false);
  assert.equal(compareObservation(0.5, '<=', 0.5).satisfied, true);
  assert.equal(compareObservation(0.5, '<', 0.5).satisfied, false);
  assert.equal(compareObservation(0.5, '==', 0.5).satisfied, true);
});

test('computeResidual sign convention: negative means violated', () => {
  const lower = computeResidual(0.3, '>=', 0.5);
  assert.equal(lower.ok, true);
  assert.ok(lower.residual < 0);
  assert.equal(lower.residual, -0.2);
  const upper = computeResidual(4.5, '<=', 3.0);
  assert.equal(upper.ok, true);
  assert.ok(upper.residual < 0);
  assert.equal(upper.residual, -1.5);
  const pass = computeResidual(0.9, '>=', 0.5);
  assert.ok(pass.residual > 0);
});

test('auditCandidateSet passes when all requirements satisfied', () => {
  const result = auditCandidateSet({
    requirements: [
      { id: 'n', field: 'n', aggregation: 'cardinality', operator: '>=', threshold: 2 },
      { id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.4 },
    ],
    candidates: [
      { id: 'a', properties: { qed: 0.6 } },
      { id: 'b', properties: { qed: 0.5 } },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.passed, true);
  assert.equal(result.violations.length, 0);
  assert.equal(result.actionBias, 'stop');
});

test('auditCandidateSet localizes dominant violation by residual magnitude', () => {
  const result = auditCandidateSet({
    requirements: [
      { id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 },
      { id: 'sas', field: 'sas', aggregation: 'max', operator: '<=', threshold: 3.0 },
    ],
    candidates: [
      { id: 'a', properties: { qed: 0.45, sas: 2.0 } },
      { id: 'b', properties: { qed: 0.48, sas: 6.0 } },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.passed, false);
  assert.equal(result.violations.length, 2);
  assert.equal(result.dominant.id, 'sas');
  assert.ok(result.dominant.severity > 0);
  assert.equal(result.actionBias, 'optimize');
  assert.match(result.repairHint, /sas/);
  assert.match(result.repairHint, /qed/);
});

test('auditCandidateSet recommends generate for cardinality violation', () => {
  const result = auditCandidateSet({
    requirements: [
      { id: 'n', field: 'n', aggregation: 'cardinality', operator: '>=', threshold: 5 },
    ],
    candidates: [{ id: 'a', properties: {} }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.passed, false);
  assert.equal(result.actionBias, 'generate');
});

test('auditCandidateSet rejects empty requirements', () => {
  const result = auditCandidateSet({ requirements: [], candidates: [] });
  assert.equal(result.ok, false);
});

test('auditCandidateSet rejects missing field', () => {
  const result = auditCandidateSet({
    requirements: [{ id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 }],
    candidates: [{ id: 'a', properties: { sas: 1.0 } }],
  });
  assert.equal(result.ok, false);
});

test('auditCandidateSet rejects unsupported aggregation and null input', () => {
  assert.equal(auditCandidateSet({
    requirements: [{ id: 'qed', field: 'qed', aggregation: 'mean', operator: '>=', threshold: 0.5 }],
    candidates: [{ id: 'a', properties: { qed: 0.9 } }],
  }).ok, false);
  assert.equal(auditCandidateSet(null).ok, false);
});

test('strict equality boundary fails with zero residual', () => {
  const result = auditCandidateSet({
    requirements: [{ id: 'qed', field: 'qed', aggregation: 'min', operator: '>', threshold: 0.5 }],
    candidates: [{ id: 'a', properties: { qed: 0.5 } }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.passed, false);
  assert.equal(result.violations[0].residual, 0);
});

test('reduceSessionEvent reads real event.data and plugin: record types', () => {
  let state = { requirements: undefined, candidates: undefined, lastAudit: undefined, auditCount: 0 };
  state = reduceSessionEvent(state, { type: 'plugin:cacm/requirements', data: { requirements: [{ id: 'n', field: 'n', aggregation: 'cardinality', operator: '>=', threshold: 1 }] } });
  state = reduceSessionEvent(state, { type: 'plugin:cacm/candidates', data: { candidates: [{ id: 'a', properties: {} }] } });
  state = reduceSessionEvent(state, { type: 'plugin:cacm/audit', data: {} });
  assert.equal(state.auditCount, 1);
  assert.equal(state.lastAudit.ok, true);
  assert.equal(state.lastAudit.passed, true);
});

test('reduceSessionEvent ignores unknown types and legacy payload field', () => {
  const state = { requirements: undefined, candidates: undefined, lastAudit: undefined, auditCount: 0 };
  const next = reduceSessionEvent(state, { type: 'cacm/candidates', payload: { candidates: [{ id: 'a', properties: {} }] } });
  assert.equal(next.candidates, undefined, 'legacy payload field must not be read');
  const other = reduceSessionEvent(state, { type: 'step/start', data: {} });
  assert.equal(other.lastAudit, undefined);
  assert.equal(other.auditCount, 0);
});

test('createAuditService records and exposes last audit', () => {
  const svc = createAuditService();
  svc.record('s1', { type: 'plugin:cacm/requirements', data: { requirements: [{ id: 'n', field: 'n', aggregation: 'cardinality', operator: '>=', threshold: 3 }] } });
  svc.record('s1', { type: 'plugin:cacm/candidates', data: { candidates: [{ id: 'a', properties: {} }] } });
  svc.record('s1', { type: 'plugin:cacm/audit', data: {} });
  const last = svc.lastAudit('s1');
  assert.equal(last.ok, true);
  assert.equal(last.passed, false);
  assert.equal(last.dominant.id, 'n');
  assert.equal(svc.lastAudit('other'), undefined);
});

test('createAuditService records malformed audit input as ok:false', () => {
  const svc = createAuditService();
  svc.record('s1', { type: 'plugin:cacm/requirements', data: { requirements: [{ id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 }] } });
  svc.record('s1', { type: 'plugin:cacm/candidates', data: { candidates: [{ id: 'bad', properties: { qed: 'high' } }] } });
  svc.record('s1', { type: 'plugin:cacm/audit', data: {} });
  const last = svc.lastAudit('s1');
  assert.ok(last);
  assert.equal(last.ok, false);
});

test('formatAuditFeedback renders failure and pass semantics without leaking failure ids', () => {
  const svc = createAuditService();
  const requirements = [
    { id: 'sas', field: 'sas', aggregation: 'max', operator: '<=', threshold: 3.0 },
  ];
  const fail = svc.audit({ requirements, candidates: [{ id: 'a', properties: { sas: 5.5 } }] });
  const failText = formatAuditFeedback(fail);
  assert.match(failText, /audit/i);
  assert.match(failText, /fail/i);
  assert.match(failText, /sas/);
  assert.match(failText, /optimi[sz]e/i);
  const pass = svc.audit({ requirements, candidates: [{ id: 'a', properties: { sas: 1.0 } }] });
  const passText = formatAuditFeedback(pass);
  assert.match(passText, /pass|satisf/i);
  assert.ok(!passText.includes('sas'));
  assert.equal(formatAuditFeedback(undefined), '');
});

test('apply wires the evaluation service onto a real host', () => {
  const provided = {};
  const contexts = [];
  const handlers = [];
  // 仅验证装配形状；真实宿主行为由 runtimeCheck 断言。
  const ctx = {
    provide(key, value) { provided[key] = value; },
    on(evt, fn) { handlers.push({ evt, fn }); },
    systemPrompt: {
      context(spec) { contexts.push(spec); return () => {}; },
    },
  };
  const out = apply(ctx, {});
  assert.ok(out.service);
  assert.ok(provided.cacmSetAuditFeedback);
  assert.equal(provided.cacmSetAuditFeedback, out.service);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'cacmSetAuditFeedback:audit');
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(contexts[0].text({}), '');
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].evt, 'session/event');

  handlers[0].fn({ id: 's-real' }, {
    type: 'plugin:cacm/requirements',
    data: { requirements: [{ id: 'n', field: 'n', aggregation: 'cardinality', operator: '>=', threshold: 2 }] },
  });
  handlers[0].fn({ id: 's-real' }, {
    type: 'plugin:cacm/candidates',
    data: { candidates: [{ id: 'a', properties: {} }] },
  });
  handlers[0].fn({ id: 's-real' }, { type: 'plugin:cacm/audit', data: {} });
  assert.equal(provided.cacmSetAuditFeedback.lastAudit('s-real').passed, false);
  assert.match(contexts[0].text({ agent: { id: 's-real' } }), /fail/i);
  assert.equal(contexts[0].text({ agent: { id: 'unknown' } }), '');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create is required');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');

  const service = ctx.cacmSetAuditFeedback;
  assert.ok(service, 'cacmSetAuditFeedback service must be provided');
  assert.equal(typeof service.audit, 'function');
  assert.equal(typeof service.lastAudit, 'function');

  const requirements = [
    { id: 'n', field: 'n', aggregation: 'cardinality', operator: '>=', threshold: 3 },
    { id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 },
  ];
  const candidates = [
    { id: 'a', properties: { qed: 0.6 } },
    { id: 'b', properties: { qed: 0.4 } },
  ];

  session.append('plugin:cacm/requirements', { requirements });
  session.append('plugin:cacm/candidates', { candidates });
  session.append('plugin:cacm/audit', {});

  const last = service.lastAudit(session.id);
  assert.ok(last, 'audit must be recorded from real session events');
  assert.equal(last.ok, true);
  assert.equal(last.passed, false);
  assert.equal(last.violations.length, 2);
  assert.equal(last.dominant.id, 'n');
  assert.equal(last.actionBias, 'generate');

  const direct = service.audit({ requirements, candidates });
  assert.equal(direct.ok, true);
  assert.equal(direct.passed, false);

  const rejected = service.audit({ requirements: [], candidates: [] });
  assert.equal(rejected.ok, false);

  const missing = service.audit({
    requirements: [{ id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 }],
    candidates: [{ id: 'a', properties: { sas: 1.0 } }],
  });
  assert.equal(missing.ok, false);

  session.append('plugin:cacm/candidates', {
    candidates: [
      { id: 'a', properties: { qed: 0.9 } },
      { id: 'b', properties: { qed: 0.8 } },
      { id: 'c', properties: { qed: 0.7 } },
    ],
  });
  session.append('plugin:cacm/audit', {});
  const satisfied = service.lastAudit(session.id);
  assert.ok(satisfied, 'second audit must be recorded');
  assert.equal(satisfied.passed, true);
  assert.equal(satisfied.actionBias, 'stop');

  session.append('plugin:cacm/candidates', { candidates: [{ id: 'bad', properties: { qed: 'high' } }] });
  session.append('plugin:cacm/audit', {});
  assert.equal(service.lastAudit(session.id).ok, false);

  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(service.lastAudit(other.id), undefined, 'audit state is scoped to its session');

  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
}