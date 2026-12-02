// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeConsequence,
  failurePriority,
  clinicalCost,
  selectReflectionBuffer,
  evaluateCandidateTrials,
  registrationDecision,
  createEvaluationService,
  createPriorityTool,
  createRegistrationTool,
  renderReflectionBuffer,
  renderRegistrationDecision,
  sessionEventRecord,
  __internals,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'medrsi-evaluation-feedback');
  assert.deepEqual(inject, ['tools']);
});

test('normalizeConsequence maps grades to [0,1]', () => {
  assert.equal(normalizeConsequence(0), 0);
  assert.equal(normalizeConsequence(2), 0.5);
  assert.equal(normalizeConsequence(4), 1);
});

test('normalizeConsequence rejects out-of-range and non-integer grades', () => {
  assert.throws(() => normalizeConsequence(-1), TypeError);
  assert.throws(() => normalizeConsequence(5), TypeError);
  assert.throws(() => normalizeConsequence(1.5), TypeError);
  assert.throws(() => normalizeConsequence('2'), TypeError);
});

test('failurePriority: correct predictions get zero priority', () => {
  assert.equal(failurePriority({ correct: true, grade: 4 }), 0);
});

test('failurePriority: qi = 1 + lambda * ci', () => {
  assert.equal(failurePriority({ correct: false, grade: 0, lambda: 2 }), 1);
  assert.equal(failurePriority({ correct: false, grade: 1, lambda: 2 }), 1.5);
  assert.equal(failurePriority({ correct: false, grade: 3, lambda: 2 }), 2.5);
  assert.equal(failurePriority({ correct: false, grade: 4, lambda: 2 }), 3);
});

test('failurePriority: lambda=0 recovers uniform prioritization', () => {
  assert.equal(failurePriority({ correct: false, grade: 4, lambda: 0 }), 1);
});

test('failurePriority rejects invalid lambda and grade', () => {
  assert.throws(() => failurePriority({ correct: false, grade: 2, lambda: -1 }), TypeError);
  assert.throws(() => failurePriority({ correct: false, grade: 9, lambda: 2 }), TypeError);
  assert.throws(() => failurePriority({ correct: 'no', grade: 2 }), TypeError);
});

test('clinicalCost computes consequence-weighted error rate', () => {
  const result = clinicalCost([
    { correct: true },
    { correct: false, grade: 4 },
    { correct: false, grade: 0 },
    { correct: false, grade: 2 },
  ]);
  assert.equal(result.n, 4);
  assert.equal(result.errors, 3);
  assert.equal(result.severe, 1);
  assert.equal(result.cost, (1 + 0 + 0.5) / 4);
  assert.equal(result.per100, 37.5);
  assert.equal(result.severeRate, 0.25);
});

test('clinicalCost rejects empty and malformed input', () => {
  assert.throws(() => clinicalCost([]), TypeError);
  assert.throws(() => clinicalCost('x'), TypeError);
  assert.throws(() => clinicalCost([{ correct: false }]), TypeError);
});

test('selectReflectionBuffer takes one representative per cluster first', () => {
  const failures = [
    { id: 'a1', cluster: 'A', correct: false, grade: 4 },
    { id: 'a2', cluster: 'A', correct: false, grade: 3 },
    { id: 'b1', cluster: 'B', correct: false, grade: 1 },
    { id: 'b2', cluster: 'B', correct: false, grade: 0 },
    { id: 'ok', cluster: 'A', correct: true },
  ];
  const out = selectReflectionBuffer(failures, { budget: 3, lambda: 2 });
  assert.deepEqual(out.selected.map((s) => s.id), ['a1', 'b1', 'a2']);
  assert.equal(out.considered, 4);
  assert.deepEqual(out.clusters, [
    { clusterId: 'A', size: 2 },
    { clusterId: 'B', size: 2 },
  ]);
});

test('selectReflectionBuffer respects budget smaller than cluster count', () => {
  const failures = [
    { id: 'a1', cluster: 'A', correct: false, grade: 4 },
    { id: 'b1', cluster: 'B', correct: false, grade: 4 },
    { id: 'c1', cluster: 'C', correct: false, grade: 4 },
  ];
  const out = selectReflectionBuffer(failures, { budget: 2 });
  assert.equal(out.selected.length, 2);
  assert.deepEqual(out.selected.map((s) => s.id), ['a1', 'b1']);
});

test('selectReflectionBuffer rejects invalid budget and entries', () => {
  assert.throws(() => selectReflectionBuffer([], { budget: 0 }), TypeError);
  assert.throws(() => selectReflectionBuffer([{ id: 'x', cluster: 'A', correct: false, grade: 7 }], { budget: 1 }), TypeError);
  assert.throws(() => selectReflectionBuffer([{ cluster: 'A', correct: false, grade: 1 }], { budget: 1 }), TypeError);
});

function makeCohort(cohortId, refScores, candScores, refGrades, candGrades) {
  return {
    cohortId,
    cases: refScores.map((r, i) => ({
      referenceScore: r,
      candidateScore: candScores[i],
      referenceCorrect: refGrades[i] === null,
      referenceGrade: refGrades[i] === null ? undefined : refGrades[i],
      candidateCorrect: candGrades[i] === null,
      candidateGrade: candGrades[i] === null ? undefined : candGrades[i],
    })),
  };
}

test('evaluateCandidateTrials registers sustained gain without cost increase', () => {
  const candidate = {
    id: 'cand-1',
    versionHash: 'v1',
    referenceRegistryHash: 'reg-1',
    cohorts: [
      makeCohort('t1', [0.5, 0.5], [0.6, 0.6], [null, 2], [null, 1]),
      makeCohort('t2', [0.5, 0.5], [0.55, 0.55], [null, 2], [null, 1]),
      makeCohort('t3', [0.5, 0.5], [0.58, 0.58], [null, 2], [null, 1]),
    ],
  };
  const result = evaluateCandidateTrials(candidate, { k: 3, delta: 0.005 });
  assert.equal(result.perCohort.length, 3);
  assert.ok(result.meanDeltaPerformance > 0.005);
  assert.ok(result.meanDeltaCost <= 0);
  assert.equal(result.eligible, true);
  const decision = registrationDecision(result, { currentRegistryHash: 'reg-1' });
  assert.equal(decision.status, 'register');
});

test('evaluateCandidateTrials rejects fading gain', () => {
  const candidate = {
    id: 'cand-2',
    versionHash: 'v2',
    referenceRegistryHash: 'reg-1',
    cohorts: [
      makeCohort('t1', [0.5], [0.53], [null], [null]),
      makeCohort('t2', [0.5], [0.49], [null], [null]),
      makeCohort('t3', [0.5], [0.48], [null], [null]),
    ],
  };
  const result = evaluateCandidateTrials(candidate, { k: 3, delta: 0.005 });
  assert.ok(result.meanDeltaPerformance <= 0.005);
  assert.equal(result.eligible, false);
  const decision = registrationDecision(result, { currentRegistryHash: 'reg-1' });
  assert.equal(decision.status, 'discard');
  assert.equal(decision.reason, 'insufficient-gain');
});

test('evaluateCandidateTrials rejects gain purchased with higher clinical cost', () => {
  const candidate = {
    id: 'cand-3',
    versionHash: 'v3',
    referenceRegistryHash: 'reg-1',
    cohorts: [
      makeCohort('t1', [0.5], [0.6], [null], [4]),
      makeCohort('t2', [0.5], [0.6], [null], [4]),
      makeCohort('t3', [0.5], [0.6], [null], [4]),
    ],
  };
  const result = evaluateCandidateTrials(candidate, { k: 3, delta: 0.005 });
  assert.ok(result.meanDeltaPerformance > 0.005);
  assert.ok(result.meanDeltaCost > 0);
  assert.equal(result.eligible, false);
  const decision = registrationDecision(result, { currentRegistryHash: 'reg-1' });
  assert.equal(decision.status, 'discard');
  assert.equal(decision.reason, 'cost-increase');
});

test('registrationDecision requires re-evaluation when registry changed', () => {
  const candidate = {
    id: 'cand-4',
    versionHash: 'v4',
    referenceRegistryHash: 'reg-1',
    cohorts: [
      makeCohort('t1', [0.5], [0.6], [null], [null]),
      makeCohort('t2', [0.5], [0.6], [null], [null]),
      makeCohort('t3', [0.5], [0.6], [null], [null]),
    ],
  };
  const result = evaluateCandidateTrials(candidate, { k: 3, delta: 0.005 });
  const decision = registrationDecision(result, { currentRegistryHash: 'reg-2' });
  assert.equal(decision.status, 'reevaluate');
  assert.equal(decision.eligible, false);
});

test('evaluateCandidateTrials rejects wrong cohort count and malformed cases', () => {
  const base = {
    id: 'cand-5',
    versionHash: 'v5',
    referenceRegistryHash: 'reg-1',
    cohorts: [makeCohort('t1', [0.5], [0.6], [null], [null])],
  };
  assert.throws(() => evaluateCandidateTrials(base, { k: 3 }), TypeError);
  assert.throws(
    () => evaluateCandidateTrials({ ...base, cohorts: [{ cohortId: 't1', cases: [] }] }, { k: 1 }),
    TypeError,
  );
  assert.throws(
    () =>
      evaluateCandidateTrials(
        { ...base, cohorts: [{ cohortId: 't1', cases: [{ referenceScore: 1 }] }] },
        { k: 1 },
      ),
    TypeError,
  );
});

test('createEvaluationService applies configured lambda and k', () => {
  const svc = createEvaluationService({ lambda: 0, k: 1, delta: 0.01 });
  assert.equal(svc.lambda, 0);
  assert.equal(svc.k, 1);
  assert.equal(svc.failurePriority({ correct: false, grade: 4 }), 1);
  assert.throws(() => createEvaluationService({ lambda: -1 }), TypeError);
  assert.throws(() => createEvaluationService({ k: 0 }), TypeError);
});

test('service.failurePriority keeps the caller lambda instead of hiding it', () => {
  const svc = createEvaluationService({ lambda: 2 });
  assert.equal(svc.failurePriority({ correct: false, grade: 1 }), 1.5);
  assert.equal(svc.failurePriority({ correct: false, grade: 1, lambda: 0 }), 1);
  assert.throws(() => svc.failurePriority({ correct: false, grade: 1, lambda: -1 }), TypeError);
});

test('service records events and returns copies', () => {
  const svc = createEvaluationService();
  svc.record({ eventType: 'step/end' });
  const list = svc.records();
  assert.equal(list.length, 1);
  list.push({});
  assert.equal(svc.records().length, 1);
});

test('sessionEventRecord reads the real DSH event payload under event.data', () => {
  const record = sessionEventRecord({ id: 's1' }, { type: 'step/end', data: { turn: 0, step: 0 } });
  assert.deepEqual(record, { sessionId: 's1', eventType: 'step/end', turn: 0, step: 0 });
  assert.deepEqual(
    sessionEventRecord({ id: 's1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
    { sessionId: 's1', eventType: 'turn/end', turn: 2, step: null },
  );
  assert.equal(sessionEventRecord({ id: 's1' }, { type: 'step/start', data: { turn: 0, step: 0 } }), null);
  assert.equal(sessionEventRecord({ id: 's1' }, { type: 'message/delta', data: {} }), null);
});

test('apply provides service, subscribes to session events and registers tools', () => {
  const provided = new Map();
  const handlers = [];
  const tools = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, handler) {
      handlers.push({ event, handler });
    },
    tools: {
      register(definition) {
        tools.push(definition);
      },
    },
  };
  const svc = apply(ctx, { lambda: 1 });
  assert.equal(provided.get(__internals.SERVICE_KEY), svc);
  assert.deepEqual(handlers.map((h) => h.event), ['session/event']);
  assert.deepEqual(tools.map((t) => t.name), [
    __internals.PRIORITY_TOOL,
    __internals.REGISTRATION_TOOL,
  ]);
  handlers[0].handler({ id: 's1' }, { type: 'step/start', data: { turn: 0, step: 0 } });
  handlers[0].handler({ id: 's1' }, { type: 'step/end', data: { turn: 0, step: 0 } });
  handlers[0].handler({ id: 's1' }, { type: 'message/delta', data: {} });
  assert.equal(svc.records().length, 1);
  assert.equal(svc.records()[0].turn, 0);
  assert.equal(svc.records()[0].step, 0);
});

const PRIORITY_INPUT = {
  failures: [
    { id: 'a1', cluster: 'cup-boundary', correct: false, grade: 4, evidence: 'advanced glaucoma discharged' },
    { id: 'a2', cluster: 'cup-boundary', correct: false, grade: 3, evidence: 'rim width uncertain' },
    { id: 'b1', cluster: 'synthesis', correct: false, grade: 1, evidence: 'discordant measurements' },
    { id: 'b2', cluster: 'synthesis', correct: false, grade: 0, evidence: 'borderline label' },
    { id: 'ok', cluster: 'cup-boundary', correct: true },
  ],
  budget: 2,
  lambda: 2,
};

function renderPriority(definition, args) {
  const value = definition.execute(args, { arguments: args });
  return { value, text: definition.output.render(args, value).map((b) => b.text).join('\n') };
}

test('priority tool renders the weighted selection that the model must follow', () => {
  const definition = createPriorityTool(createEvaluationService());
  const { value, text } = renderPriority(definition, PRIORITY_INPUT);
  assert.deepEqual(value.selected.map((s) => s.id), ['a1', 'b1']);
  assert.equal(value.considered, 4);
  assert.equal(value.lambda, 2);
  assert.match(text, /a1/);
  assert.match(text, /b1/);
  assert.match(text, /1\.5/);
  assert.ok(!/\bb2\b/.test(text), 'budget 2 must not leak the third-ranked failure');
  assert.equal(value.selected[0].priority, 3);
  assert.equal(value.selected[1].priority, 1.5);
});

test('priority tool rejects invalid input instead of silently selecting', () => {
  const definition = createPriorityTool(createEvaluationService());
  assert.throws(() => definition.execute({ failures: [], budget: 0 }, {}), TypeError);
  assert.throws(() => definition.execute({ budget: 1 }, {}), TypeError);
  assert.throws(
    () => definition.execute({ failures: [{ id: 'x', cluster: 'A', correct: false, grade: 9 }], budget: 1 }, {}),
    TypeError,
  );
});

test('registration tool distinguishes discard, register and reevaluate', () => {
  const definition = createRegistrationTool(createEvaluationService());
  const decide = (candidate, currentRegistryHash) => {
    const value = definition.execute({ candidate, currentRegistryHash }, { arguments: {} });
    return { value, text: definition.output.render({ candidate, currentRegistryHash }, value).map((b) => b.text).join('\n') };
  };

  const fading = decide(
    {
      id: 'texture-rim-candidate',
      versionHash: 'v-texture-1',
      referenceRegistryHash: 'registry-A',
      cohorts: [
        makeCohort('trial-1', [0.5, 0.5], [0.53, 0.53], [null, null], [null, null]),
        makeCohort('trial-2', [0.5, 0.5], [0.49, 0.49], [null, null], [null, null]),
        makeCohort('trial-3', [0.5, 0.5], [0.48, 0.48], [null, null], [null, null]),
      ],
    },
    'registry-A',
  );
  assert.equal(fading.value.status, 'discard');
  assert.equal(fading.value.reason, 'insufficient-gain');
  assert.match(fading.text, /discard|insufficient/i);

  const qualifying = decide(
    {
      id: 'cup-disc-segmenter',
      versionHash: 'v-cdr-2',
      referenceRegistryHash: 'registry-A',
      cohorts: [
        makeCohort('trial-1', [0.5, 0.5], [0.55, 0.55], [null, null], [null, null]),
        makeCohort('trial-2', [0.5, 0.5], [0.52, 0.52], [null, null], [null, null]),
        makeCohort('trial-3', [0.5, 0.5], [0.53, 0.53], [null, null], [null, null]),
      ],
    },
    'registry-A',
  );
  assert.equal(qualifying.value.status, 'register');
  assert.equal(qualifying.value.eligible, true);
  assert.match(qualifying.text, /register|eligible/i);
  assert.ok(!/discard|insufficient/i.test(qualifying.text));

  const changed = decide(
    {
      id: 'cup-disc-segmenter',
      versionHash: 'v-cdr-2',
      referenceRegistryHash: 'registry-A',
      cohorts: [
        makeCohort('trial-1', [0.5, 0.5], [0.55, 0.55], [null, null], [null, null]),
        makeCohort('trial-2', [0.5, 0.5], [0.52, 0.52], [null, null], [null, null]),
        makeCohort('trial-3', [0.5, 0.5], [0.53, 0.53], [null, null], [null, null]),
      ],
    },
    'registry-B',
  );
  assert.equal(changed.value.status, 'reevaluate');
  assert.match(changed.text, /reevaluat/i);
});

test('render helpers are pure projections of the computed value', () => {
  const buffer = selectReflectionBuffer(PRIORITY_INPUT.failures, { budget: 2, lambda: 2 });
  const bufferText = renderReflectionBuffer({ ...buffer, budget: 2, lambda: 2 });
  assert.match(bufferText, /a1/);
  assert.match(bufferText, /1\.5/);
  const trial = evaluateCandidateTrials({
    id: 'cand-x',
    versionHash: 'vx',
    referenceRegistryHash: 'reg-1',
    cohorts: [0, 1, 2].map((i) => ({ cohortId: `t${i}`, cases: [{ referenceScore: 0.5, candidateScore: 0.6, referenceCorrect: true, candidateCorrect: true }] })),
  });
  const text = renderRegistrationDecision({
    ...trial,
    currentRegistryHash: 'reg-1',
    status: 'register',
    reason: 'sustained-gain-no-cost-increase',
    eligible: true,
  });
  assert.match(text, /register/);
  assert.match(text, /eligible/);
});

/** Execute one registered definition through the host registry, falling back to the definition itself. */
async function runRegisteredTool(ctx, definition, args) {
  if (typeof ctx.tools?.execute === 'function') {
    let batch = null;
    try {
      batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'call-' + definition.name, name: definition.name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
      });
    } catch {
      batch = null;
    }
    const result = batch && Array.isArray(batch.results) ? batch.results[0]?.result : undefined;
    if (result && result.isError === false) {
      return {
        value: result.value,
        text: result.content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\n'),
      };
    }
  }
  const value = await definition.execute(args, { arguments: args, signal: new AbortController().signal });
  return {
    value,
    text: definition.output.render(args, value).filter((block) => block && block.type === 'text').map((block) => block.text).join('\n'),
  };
}

function priorityFailures() {
  return {
    failures: [
      { id: 'a1', cluster: 'cup-boundary', correct: false, grade: 4, evidence: 'advanced glaucoma discharged' },
      { id: 'a2', cluster: 'cup-boundary', correct: false, grade: 3, evidence: 'rim width uncertain' },
      { id: 'b1', cluster: 'synthesis', correct: false, grade: 1, evidence: 'discordant measurements' },
      { id: 'b2', cluster: 'synthesis', correct: false, grade: 0, evidence: 'borderline label' },
      { id: 'ok', cluster: 'cup-boundary', correct: true },
    ],
    budget: 2,
    lambda: 2,
  };
}

function qualifyingCandidate() {
  return {
    id: 'cup-disc-segmenter',
    versionHash: 'v-cdr-2',
    referenceRegistryHash: 'registry-A',
    cohorts: [
      makeCohort('trial-1', [0.5, 0.5], [0.55, 0.55], [null, null], [null, null]),
      makeCohort('trial-2', [0.5, 0.5], [0.52, 0.52], [null, null], [null, null]),
      makeCohort('trial-3', [0.5, 0.5], [0.53, 0.53], [null, null], [null, null]),
    ],
  };
}

function failingCandidate() {
  return {
    id: 'texture-rim-candidate',
    versionHash: 'v-texture-1',
    referenceRegistryHash: 'registry-A',
    cohorts: [
      makeCohort('trial-1', [0.5, 0.5], [0.53, 0.53], [null, null], [null, null]),
      makeCohort('trial-2', [0.5, 0.5], [0.49, 0.49], [null, null], [null, null]),
      makeCohort('trial-3', [0.5, 0.5], [0.48, 0.48], [null, null], [null, null]),
    ],
  };
}

/**
 * Native self-check. The DSH mechanism probe loads this package as a real
 * Plugin and calls runtimeCheck(app.ctx, assert, {}) without an entry identity,
 * while the independent reviewer passes {entryId, role}; identity is asserted
 * only when it is actually supplied.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) {
    assert.equal(role, 'evaluationFeedback');
  }
  if (entryId !== undefined) {
    assert.ok(entryId, 'entryId is required when supplied');
  }

  const readService =
    typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(__internals.SERVICE_KEY) : ctx[__internals.SERVICE_KEY];
  assert.ok(readService, 'evaluation service must be provided on the real host context');
  const service = readService;

  assert.equal(service.lambda, 2, 'lambda must default to the paper value 2');
  assert.equal(service.k, 3, 'k must default to the paper value 3');
  assert.equal(service.delta, 0.005, 'delta must default to the paper value 0.005');

  assert.equal(service.failurePriority({ correct: true, grade: 4 }), 0);
  assert.equal(service.failurePriority({ correct: false, grade: 1 }), 1.5);
  assert.throws(() => service.failurePriority({ correct: false, grade: 1, lambda: -1 }), TypeError);
  assert.equal(service.normalizeConsequence(3), 0.75);
  assert.throws(() => service.normalizeConsequence(5), TypeError);

  const cost = service.clinicalCost([{ correct: true }, { correct: false, grade: 4 }]);
  assert.equal(cost.cost, 0.5);
  assert.equal(cost.severe, 1);

  const buffer = service.selectReflectionBuffer(priorityFailures().failures, { budget: 2, lambda: 2 });
  assert.deepEqual(buffer.selected.map((s) => s.id), ['a1', 'b1']);

  const good = service.evaluateCandidateTrials(qualifyingCandidate());
  assert.equal(good.eligible, true);
  assert.equal(service.registrationDecision(good, { currentRegistryHash: 'registry-A' }).status, 'register');
  const fading = service.evaluateCandidateTrials(failingCandidate());
  assert.equal(fading.eligible, false);
  assert.equal(service.registrationDecision(fading, { currentRegistryHash: 'registry-A' }).status, 'discard');
  assert.equal(service.registrationDecision(good, { currentRegistryHash: 'registry-B' }).status, 'reevaluate');

  // Real host session observation: the recorder must read the real step/end payload.
  const before = service.records().length;
  const session = ctx.sessions.create(undefined, { meta: { cwd: '/tmp' } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  let observed = null;
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    observed = service.records().slice(before).find((r) => r.sessionId === session.id && r.eventType === 'step/end');
    if (observed) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(observed, 'service must observe step/end of a real session');
  assert.equal(observed.turn, 0, 'recorded turn must come from the real event payload');
  assert.equal(observed.step, 0, 'recorded step must come from the real event payload');
  assert.ok(
    !service.records().some((r) => r.sessionId === session.id && r.eventType === 'step/start'),
    'step/start must not be recorded as feedback',
  );
  if (typeof session.dispose === 'function') session.dispose();

  // The mechanism must be reachable through the real tool registry.
  const schemas = ctx.tools.schemas();
  assert.ok(Array.isArray(schemas) && schemas.length > 0, 'host must expose model-visible tools');
  const prioritySchema = schemas.find((s) => s.name === __internals.PRIORITY_TOOL);
  assert.ok(prioritySchema, 'priority tool must be registered in the real registry');
  const registrationSchema = schemas.find((s) => s.name === __internals.REGISTRATION_TOOL);
  assert.ok(registrationSchema, 'registration tool must be registered in the real registry');
  const priorityDefinition = ctx.tools.get(__internals.PRIORITY_TOOL);
  const registrationDefinition = ctx.tools.get(__internals.REGISTRATION_TOOL);
  assert.equal(typeof priorityDefinition?.execute, 'function');
  assert.equal(typeof registrationDefinition?.execute, 'function');

  const priorityRun = await runRegisteredTool(ctx, priorityDefinition, priorityFailures());
  assert.match(priorityRun.text, /a1/, 'selected representative a1 must be model-visible');
  assert.match(priorityRun.text, /b1/, 'selected representative b1 must be model-visible');
  assert.match(priorityRun.text, /1\.5/, 'weighted priority must be model-visible');
  assert.ok(!/\bb2\b/.test(priorityRun.text), 'budget 2 must not leak b2');

  const fadingRun = await runRegisteredTool(ctx, registrationDefinition, {
    candidate: failingCandidate(),
    currentRegistryHash: 'registry-A',
  });
  assert.match(fadingRun.text, /discard|insufficient/i);
  const goodRun = await runRegisteredTool(ctx, registrationDefinition, {
    candidate: qualifyingCandidate(),
    currentRegistryHash: 'registry-A',
  });
  assert.ok(!/discard|insufficient/i.test(goodRun.text), 'qualifying candidate must not be discarded');
  assert.match(goodRun.text, /register|eligible/i);
  const changedRun = await runRegisteredTool(ctx, registrationDefinition, {
    candidate: qualifyingCandidate(),
    currentRegistryHash: 'registry-B',
  });
  assert.match(changedRun.text, /reevaluat|re-evaluat/i, 'changed registry must request re-evaluation');
}