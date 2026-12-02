// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeToolCall,
  normalizePlan,
  toolCallF1,
  aggregateToolCallF1,
  validateAgainstSchema,
  buildPlanFeedback,
  refinePlanUntilValid,
  apply,
} from './index.mjs';

const PLAN_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    required: ['tool', 'args'],
    additionalProperties: false,
    properties: {
      tool: { type: 'string', enum: ['segment', 'union', 'dilate', 'subtract'] },
      args: { type: 'object' },
    },
  },
};

const REF = [
  { tool: 'segment', args: { structure: 'Lung_L' } },
  { tool: 'union', args: { inputs: ['Lung_L', 'Lung_R'] } },
  { tool: 'dilate', args: { input: 'GTV', mm: 30 } },
  { tool: 'subtract', args: { a: 'CTV_base', b: 'OAR_union' } },
];

/* ---------------- normalizeToolCall ---------------- */

test('normalizeToolCall accepts tool/args and name/arguments shapes', () => {
  const a = normalizeToolCall({ tool: 'dilate', args: { mm: 5 } });
  const b = normalizeToolCall({ name: 'dilate', arguments: { mm: 5 } });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.signature, b.signature);
});

test('normalizeToolCall is key-order insensitive', () => {
  const a = normalizeToolCall({ tool: 'x', args: { p: 1, q: 2 } });
  const b = normalizeToolCall({ tool: 'x', args: { q: 2, p: 1 } });
  assert.equal(a.signature, b.signature);
});

test('normalizeToolCall rejects non-object and empty tool name', () => {
  assert.equal(normalizeToolCall(null).ok, false);
  assert.equal(normalizeToolCall([]).ok, false);
  assert.equal(normalizeToolCall({ tool: '   ', args: {} }).ok, false);
  assert.equal(normalizeToolCall({ tool: 'x', args: [] }).ok, false);
});

/* ---------------- normalizePlan ---------------- */

test('normalizePlan reports per-index errors', () => {
  const r = normalizePlan([{ tool: 'a', args: {} }, { args: {} }]);
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /index 1/);
});

test('normalizePlan rejects non-array', () => {
  assert.equal(normalizePlan({}).ok, false);
});

/* ---------------- toolCallF1 ---------------- */

test('toolCallF1 identical plans score 1', () => {
  const r = toolCallF1(REF, REF);
  assert.equal(r.ok, true);
  assert.equal(r.f1, 1);
  assert.equal(r.precision, 1);
  assert.equal(r.recall, 1);
});

test('toolCallF1 is order-insensitive (set-level)', () => {
  const shuffled = [REF[3], REF[0], REF[2], REF[1]];
  assert.equal(toolCallF1(shuffled, REF).f1, 1);
});

test('toolCallF1 half overlap yields 2/3', () => {
  const pred = [REF[0], REF[1]];
  const r = toolCallF1(pred, REF);
  assert.equal(r.matched, 2);
  assert.equal(r.precision, 1);
  assert.equal(r.recall, 0.5);
  assert.ok(Math.abs(r.f1 - 2 / 3) < 1e-12);
});

test('toolCallF1 multiset does not double-credit duplicates', () => {
  const pred = [REF[0], REF[0], REF[0], REF[0]];
  const r = toolCallF1(pred, REF);
  assert.equal(r.matched, 1);
  assert.equal(r.precision, 0.25);
  assert.equal(r.recall, 0.25);
  assert.equal(r.f1, 0.25);
});

test('toolCallF1 empty vs empty is 1, empty vs non-empty is 0', () => {
  assert.equal(toolCallF1([], []).f1, 1);
  assert.equal(toolCallF1([], REF).f1, 0);
  assert.equal(toolCallF1(REF, []).f1, 0);
});

test('toolCallF1 rejects malformed plans', () => {
  const r = toolCallF1([{ tool: 'a', args: {} }, 5], REF);
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
});

/* ---------------- aggregateToolCallF1 ---------------- */

test('aggregateToolCallF1 groups by guideline and reports means', () => {
  const r = aggregateToolCallF1([
    { predicted: REF, reference: REF, group: 'IJROBP' },
    { predicted: [REF[0]], reference: REF, group: 'CROSS' },
    { predicted: REF, reference: REF, group: 'CROSS' },
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.caseCount, 3);
  assert.equal(r.groups.IJROBP.meanF1, 1);
  // [REF[0]] vs the 4-step REF matches 1 call: P=1, R=1/4, F1=2/5.
  assert.ok(Math.abs(r.groups.CROSS.meanF1 - (2 / 5 + 1) / 2) < 1e-12);
  assert.ok(r.overallMeanF1 < 1);
});

test('aggregateToolCallF1 defaults missing group to ungrouped', () => {
  const r = aggregateToolCallF1([{ predicted: REF, reference: REF }]);
  assert.equal(r.ok, true);
  assert.equal(r.groups.ungrouped.count, 1);
});

test('aggregateToolCallF1 rejects non-array and bad cases', () => {
  assert.equal(aggregateToolCallF1(null).ok, false);
  assert.equal(aggregateToolCallF1([42]).ok, false);
});

/* ---------------- validateAgainstSchema ---------------- */

test('validateAgainstSchema accepts a conforming plan', () => {
  assert.deepEqual(validateAgainstSchema(REF, PLAN_SCHEMA), []);
});

test('validateAgainstSchema flags missing required and bad enum', () => {
  const v = validateAgainstSchema([{ tool: 'explode', args: {} }, { args: {} }], PLAN_SCHEMA);
  const keywords = v.map((x) => x.keyword);
  assert.ok(keywords.includes('enum'));
  assert.ok(keywords.includes('required'));
});

test('validateAgainstSchema flags additionalProperties and type mismatch', () => {
  const v = validateAgainstSchema([{ tool: 'dilate', args: {}, extra: 1 }], PLAN_SCHEMA);
  assert.ok(v.some((x) => x.keyword === 'additionalProperties'));
  const t = validateAgainstSchema('not-a-plan', PLAN_SCHEMA);
  assert.equal(t[0].keyword, 'type');
});

test('validateAgainstSchema handles integer vs number', () => {
  assert.deepEqual(validateAgainstSchema(3, { type: 'number' }), []);
  assert.equal(validateAgainstSchema(3.5, { type: 'integer' }).length, 1);
});

/* ---------------- buildPlanFeedback ---------------- */

test('buildPlanFeedback returns empty feedback when valid', () => {
  const r = buildPlanFeedback(REF, PLAN_SCHEMA);
  assert.equal(r.valid, true);
  assert.equal(r.feedback, '');
});

test('buildPlanFeedback lists violations deterministically', () => {
  const r = buildPlanFeedback([{ tool: 'nope', args: {} }], PLAN_SCHEMA);
  assert.equal(r.valid, false);
  assert.match(r.feedback, /1 violation/);
  assert.match(r.feedback, /\$\[0\]\.tool/);
});

/* ---------------- refinePlanUntilValid ---------------- */

test('refinePlanUntilValid converges when refine fixes the plan', async () => {
  let calls = 0;
  const r = await refinePlanUntilValid([{ tool: 'bad', args: {} }], PLAN_SCHEMA, async () => {
    calls += 1;
    return REF;
  });
  assert.equal(r.valid, true);
  assert.equal(r.attempts, 1);
  assert.equal(calls, 1);
});

test('refinePlanUntilValid exhausts bounded attempts', async () => {
  let calls = 0;
  const r = await refinePlanUntilValid([{ tool: 'bad', args: {} }], PLAN_SCHEMA, async () => {
    calls += 1;
    return [{ tool: 'stillbad', args: {} }];
  }, { maxAttempts: 2 });
  assert.equal(r.valid, false);
  assert.equal(r.exhausted, true);
  assert.equal(calls, 2);
});

test('refinePlanUntilValid rejects non-function refine', async () => {
  const r = await refinePlanUntilValid(REF, PLAN_SCHEMA, null);
  assert.equal(r.valid, false);
  assert.match(r.error, /refine must be a function/);
});

/* ---------------- apply() with a minimal fake ctx (unit only) ---------------- */

test('apply provides a prefixed service and records session events', () => {
  const provided = {};
  const handlers = [];
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    on: (evt, fn) => { handlers.push([evt, fn]); },
  };
  const svc = apply(ctx, { planSchema: PLAN_SCHEMA, maxAttempts: 2 });
  assert.ok(provided.oncoagentPlanEvalService);
  assert.equal(provided.oncoagentPlanEvalService, svc);
  assert.equal(svc.validatePlan(REF).valid, true);
  assert.equal(svc.scorePlan(REF, REF).f1, 1);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0][0], 'session/event');
  handlers[0][1]({ id: 's1' }, { type: 'step/end', turn: 0, step: 0 });
  assert.equal(svc.records('s1').length, 1);
  assert.equal(svc.summary('s1').total, 1);
});

test('apply exposes a usable default plan schema without host configuration', () => {
  const provided = {};
  const svc = apply({ provide: (k, v) => { provided[k] = v; }, on: () => {} });
  assert.equal(provided.oncoagentPlanEvalService, svc);
  // The installed plugin must validate against the paper's tool-call plan shape
  // when the host has not supplied a per-call schema.
  assert.equal(svc.validatePlan(REF).valid, true);
  const bad = svc.validatePlan([{ tool: 'explode', args: {} }]);
  assert.equal(bad.valid, false);
  assert.ok(bad.violations.some((v) => v.path === '$[0].tool' && v.keyword === 'enum'));
});

/* ---------------- runtimeCheck: real DSH Profile ---------------- */

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The native contract does not inject role; the independent evaluator does.
  if (role !== undefined) assert.equal(role, 'evaluationFeedback');
  assert.ok(ctx, 'runtimeCheck requires a real DSH ctx');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck requires ctx.reflect.get');

  const svc = ctx.reflect.get('oncoagentPlanEvalService');
  assert.ok(svc, 'service oncoagentPlanEvalService must be provided by the plugin');
  for (const method of ['validatePlan', 'scorePlan', 'aggregate', 'refine']) {
    assert.equal(typeof svc[method], 'function', 'service must expose ' + method);
  }

  // 1. Real validation behavior differs from default: invalid plan rejected.
  const bad = svc.validatePlan([{ tool: 'explode', args: {} }]);
  assert.equal(bad.valid, false);
  assert.ok(bad.violations.length > 0);
  assert.ok(bad.feedback.length > 0);

  const good = svc.validatePlan(REF);
  assert.equal(good.valid, true);
  assert.equal(good.feedback, '');

  // 2. Missing-input rejection path.
  const missing = svc.validatePlan(undefined);
  assert.equal(missing.valid, false);

  // 3. Real Tool Call F1 scoring.
  const perfect = svc.scorePlan(REF, REF);
  assert.equal(perfect.ok, true);
  assert.equal(perfect.f1, 1);
  const partial = svc.scorePlan([REF[0]], REF);
  assert.ok(partial.f1 < 1 && partial.f1 > 0);

  // 4. Real session: native session publishes session/event; we observe it.
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sessionId = session.id ?? session.sessionId;
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  // Allow the event loop to deliver the native session/event notifications.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const rows = svc.records(sessionId);
  assert.ok(rows.length >= 1, 'plugin must observe at least one real session/event');
  assert.ok(rows.some((r) => r.kind === 'step-end'), 'step/end must be recorded');

  const summary = svc.summary(sessionId);
  assert.ok(summary.total >= 1);

  return { entryId: entryId ?? null, observedEvents: rows.length, summary };
}
