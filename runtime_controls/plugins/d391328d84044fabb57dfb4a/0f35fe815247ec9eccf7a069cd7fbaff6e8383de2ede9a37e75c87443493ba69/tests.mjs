// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeDifferential,
  updateDifferential,
  topHypotheses,
  certaintyOf,
  selectTests,
  applyStewardship,
  challengeAnchoring,
  validateAction,
  runDebateRound,
  aggregateEnsemble,
  createPanelState,
  advancePanelState,
  buildPanelPrompt,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'mai-dxo-panel');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeDifferential renormalizes and sorts', () => {
  const out = normalizeDifferential([
    { label: 'A', probability: 2 },
    { label: 'B', probability: 6 },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].label, 'B');
  assert.ok(Math.abs(out[0].probability - 0.75) < 1e-9);
  assert.ok(Math.abs(out[1].probability - 0.25) < 1e-9);
});

test('normalizeDifferential handles zero total with uniform', () => {
  const out = normalizeDifferential([
    { label: 'A', probability: 0 },
    { label: 'B', probability: 0 },
  ]);
  assert.ok(Math.abs(out[0].probability - 0.5) < 1e-9);
  assert.ok(Math.abs(out[1].probability - 0.5) < 1e-9);
});

test('normalizeDifferential rejects invalid input', () => {
  assert.throws(() => normalizeDifferential('nope'), TypeError);
  assert.throws(() => normalizeDifferential([{ label: '', probability: 1 }]), TypeError);
  assert.throws(() => normalizeDifferential([{ label: 'A', probability: -1 }]), RangeError);
});

test('updateDifferential applies likelihood ratios', () => {
  const prior = [
    { label: 'A', probability: 0.5 },
    { label: 'B', probability: 0.5 },
  ];
  const out = updateDifferential(prior, { A: 3, B: 1 });
  assert.equal(out[0].label, 'A');
  assert.ok(Math.abs(out[0].probability - 0.75) < 1e-9);
});

test('topHypotheses returns k items', () => {
  const out = topHypotheses([
    { label: 'A', probability: 0.6 },
    { label: 'B', probability: 0.3 },
    { label: 'C', probability: 0.1 },
  ], 2);
  assert.equal(out.length, 2);
  assert.equal(out[0].label, 'A');
});

test('certaintyOf returns leading probability', () => {
  assert.ok(Math.abs(certaintyOf([{ label: 'A', probability: 0.9 }, { label: 'B', probability: 0.1 }]) - 0.9) < 1e-9);
  assert.equal(certaintyOf([]), 0);
});

test('selectTests caps at limit and prefers discriminating cheap tests', () => {
  const candidates = [
    { name: 'cheap', cost: 10, discriminates: ['A', 'B'] },
    { name: 'expensive', cost: 1000, discriminates: ['A', 'B'] },
    { name: 'narrow', cost: 5, discriminates: ['A'] },
    { name: 'irrelevant', cost: 1, discriminates: ['Z'] },
  ];
  const out = selectTests(candidates, ['A', 'B'], 3);
  assert.equal(out.length, 3);
  assert.equal(out[0].name, 'cheap');
  assert.ok(!out.some((t) => t.name === 'irrelevant'));
});

test('selectTests rejects invalid limit', () => {
  assert.throws(() => selectTests([], [], -1), RangeError);
  assert.throws(() => selectTests([], [], 1.5), RangeError);
});

test('applyStewardship vetoes over-budget tests', () => {
  const out = applyStewardship(
    [{ name: 'a', cost: 100 }, { name: 'b', cost: 500 }],
    { spent: 0, maxBudget: 300 },
  );
  assert.equal(out.approved.length, 1);
  assert.equal(out.vetoed.length, 1);
  assert.equal(out.vetoed[0].name, 'b');
  assert.equal(out.totalCost, 100);
  assert.equal(out.remainingBudget, 200);
});

test('applyStewardship without budget approves all', () => {
  const out = applyStewardship([{ name: 'a', cost: 100 }], { spent: 0, maxBudget: null });
  assert.equal(out.approved.length, 1);
  assert.equal(out.remainingBudget, null);
});

test('challengeAnchoring detects repeated lead with contradictions', () => {
  const out = challengeAnchoring(
    [{ lead: 'A' }, { lead: 'A' }],
    ['finding contradicts A'],
  );
  assert.equal(out.anchored, true);
  assert.equal(out.shouldFalsify, true);
});

test('challengeAnchoring no anchoring when lead changes', () => {
  const out = challengeAnchoring([{ lead: 'A' }, { lead: 'B' }], ['x']);
  assert.equal(out.anchored, false);
  assert.equal(out.shouldFalsify, false);
});

test('validateAction accepts valid test action', () => {
  const out = validateAction({ type: 'test', tests: [{ name: 'CBC' }] });
  assert.equal(out.valid, true);
});

test('validateAction rejects too many tests', () => {
  const out = validateAction({
    type: 'test',
    tests: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }],
  });
  assert.equal(out.valid, false);
  assert.ok(out.errors.some((e) => e.includes('exceeds')));
});

test('validateAction rejects empty diagnosis', () => {
  const out = validateAction({ type: 'diagnose', diagnosis: '   ' });
  assert.equal(out.valid, false);
});

test('runDebateRound diagnoses when certainty threshold met', () => {
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.95 }, { label: 'B', probability: 0.05 }],
    certaintyThreshold: 0.9,
  });
  const out = runDebateRound(state);
  assert.equal(out.action.type, 'diagnose');
  assert.equal(out.action.diagnosis, 'A');
});

test('runDebateRound orders tests when below threshold', () => {
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.5 }, { label: 'B', probability: 0.5 }],
    candidateTests: [{ name: 'T1', cost: 10, discriminates: ['A', 'B'] }],
  });
  const out = runDebateRound(state);
  assert.equal(out.action.type, 'test');
  assert.equal(out.action.tests.length, 1);
});

test('runDebateRound respects budget veto and falls back to questions', () => {
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.5 }, { label: 'B', probability: 0.5 }],
    candidateTests: [{ name: 'T1', cost: 1000, discriminates: ['A', 'B'] }],
    budget: { spent: 0, maxBudget: 100 },
    pendingQuestions: ['Any fever?'],
  });
  const out = runDebateRound(state);
  assert.equal(out.action.type, 'question');
  assert.deepEqual(out.action.questions, ['Any fever?']);
});

test('runDebateRound forces diagnosis at round limit', () => {
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.5 }, { label: 'B', probability: 0.5 }],
    maxRounds: 2,
    round: 2,
  });
  assert.equal(state.round, 2);
  const out = runDebateRound(state);
  assert.equal(out.action.type, 'diagnose');
  assert.equal(out.action.diagnosis, 'A');
});

test('aggregateEnsemble majority vote', () => {
  const out = aggregateEnsemble([
    { diagnosis: 'A', certainty: 0.9, cost: 100 },
    { diagnosis: 'A', certainty: 0.8, cost: 200 },
    { diagnosis: 'B', certainty: 0.95, cost: 50 },
  ]);
  assert.equal(out.diagnosis, 'A');
  assert.equal(out.votes[0].count, 2);
});

test('aggregateEnsemble rejects empty input', () => {
  assert.throws(() => aggregateEnsemble([]), TypeError);
});

test('advancePanelState increments round and accumulates spend', () => {
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.5 }, { label: 'B', probability: 0.5 }],
    candidateTests: [{ name: 'T1', cost: 10, discriminates: ['A', 'B'] }],
  });
  const round = runDebateRound(state);
  const next = advancePanelState(state, round);
  assert.equal(next.round, 1);
  assert.equal(next.budget.spent, 10);
  assert.equal(next.history.length, 1);
});

test('buildPanelPrompt includes hypotheses and budget', () => {
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.7 }, { label: 'B', probability: 0.3 }],
    budget: { spent: 50, maxBudget: 500 },
  });
  const text = buildPanelPrompt(state);
  assert.ok(text.includes('A'));
  assert.ok(text.includes('500'));
});

test('buildPanelPrompt publishes the decision and approved tests', () => {
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.62 }, { label: 'B', probability: 0.38 }],
    candidateTests: [{ name: 'CBC', cost: 10, discriminates: ['A', 'B'] }],
    budget: { spent: 0, maxBudget: 1000 },
  });
  const round = runDebateRound(state);
  const text = buildPanelPrompt({ ...state, action: round.action, stewardship: round.stewardship });
  assert.ok(text.includes('Dr. Hypothesis'));
  assert.ok(text.includes('Dr. Test-Chooser'));
  assert.ok(text.includes('Dr. Challenger'));
  assert.ok(text.includes('Dr. Stewardship'));
  assert.ok(text.includes('Dr. Checklist'));
  assert.match(text, /Panel action: test/);
  assert.ok(text.includes('CBC'));
});

test('apply registers prefixed service and prompt context', () => {
  const provided = {};
  const contexts = [];
  const ctx = {
    provide(key, value) { provided[key] = value; },
    systemPrompt: {
      context(spec) { contexts.push(spec); },
    },
  };
  const service = apply(ctx, { certaintyThreshold: 0.8, maxRounds: 5, maxBudget: 1000 });
  assert.ok(provided.maiDxoPanel);
  assert.equal(provided.maiDxoPanel, service);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'maiDxoPanel.debate');
  const state = service.createPanelState({
    differential: [{ label: 'A', probability: 0.9 }, { label: 'B', probability: 0.1 }],
  });
  assert.equal(state.certaintyThreshold, 0.8);
  assert.equal(state.maxRounds, 5);
  assert.equal(state.budget.maxBudget, 1000);
  assert.equal(service.getActiveState().action.type, 'diagnose');
  assert.match(contexts[0].text(), /Panel action: diagnose/);
});

test('apply rejects invalid config', () => {
  const ctx = { provide() {}, systemPrompt: { context() {} } };
  assert.throws(() => apply(ctx, { maxRounds: 0 }), RangeError);
  assert.throws(() => apply(ctx, { maxBudget: -5 }), RangeError);
});

test('setActiveState publishes a supplied round decision', () => {
  const contexts = [];
  const ctx = {
    provide() {},
    systemPrompt: { context(spec) { contexts.push(spec); } },
  };
  const service = apply(ctx, { maxRounds: 4 });
  const state = createPanelState({
    differential: [{ label: 'A', probability: 0.4 }, { label: 'B', probability: 0.6 }],
    candidateTests: [{ name: 'CBC', cost: 10, discriminates: ['A', 'B'] }],
  });
  const round = runDebateRound(state);
  service.setActiveState(state, round);
  assert.equal(service.getActiveState().action.type, 'test');
  assert.match(contexts[0].text(), /Panel action: test/);
});

test('a real tool result advances the active panel and refreshes the prompt', () => {
  const contexts = [];
  let listener;
  const ctx = {
    provide() {},
    systemPrompt: { context(spec) { contexts.push(spec); } },
    on(event, handler) {
      if (event === 'session/event') listener = handler;
      return () => {};
    },
  };
  const service = apply(ctx, { maxRounds: 12, maxBudget: 1500 });
  const state = service.createPanelState({
    differential: [
      { label: 'A', probability: 0.62 },
      { label: 'B', probability: 0.25 },
      { label: 'C', probability: 0.13 },
    ],
    candidateTests: [
      { name: 'CBC', cost: 10, discriminates: ['A', 'B', 'C'] },
      { name: 'ESR', cost: 20, discriminates: ['A', 'B'] },
      { name: 'ANA', cost: 30, discriminates: ['A'] },
    ],
    budget: { spent: 250, maxBudget: 1500 },
  });
  service.runDebateRound(state);
  assert.equal(service.getActiveState().round, 0);
  assert.match(contexts[0].text(), /Round 0 of 12/);

  assert.equal(typeof listener, 'function');
  listener({ id: 'session-1' }, { type: 'step/start', data: {} });
  listener({ id: 'session-1' }, { type: 'tool/call', data: { name: 'bash' } });
  listener({ id: 'session-1' }, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  });

  const active = service.getActiveState();
  assert.equal(active.round, 1);
  assert.ok(active.budget.spent >= 310);
  assert.match(contexts[0].text(), /Round 1 of 12/);
  assert.ok(!active.candidateTests.some((t) => t.name === 'CBC'));
});

test('a failed tool result does not advance the panel', () => {
  let listener;
  const ctx = {
    provide() {},
    systemPrompt: { context() {} },
    on(event, handler) {
      if (event === 'session/event') listener = handler;
      return () => {};
    },
  };
  const service = apply(ctx, {});
  const state = service.createPanelState({
    differential: [{ label: 'A', probability: 0.5 }, { label: 'B', probability: 0.5 }],
    candidateTests: [{ name: 'CBC', cost: 10, discriminates: ['A', 'B'] }],
  });
  service.runDebateRound(state);
  listener({ id: 's' }, { type: 'step/start', data: {} });
  listener({ id: 's' }, { type: 'tool/call', data: { name: 'bash' } });
  listener({ id: 's' }, { type: 'tool/result', data: { message: { isError: true } } });
  assert.equal(service.getActiveState().round, 0);
});

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The generated-plugin probe omits role metadata; the Entry declaration still
  // requires the orchestration role, so only reject a conflicting value.
  if (role !== undefined) assert.equal(role, 'orchestration');
  assert.ok(ctx, 'ctx required');
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('maiDxoPanel')
    : ctx.maiDxoPanel;
  assert.ok(service, 'maiDxoPanel service must be provided by the plugin');

  const state = service.createPanelState({
    differential: [
      { label: 'Condition A', probability: 0.6 },
      { label: 'Condition B', probability: 0.4 },
    ],
    candidateTests: [
      { name: 'Discriminating test', cost: 100, discriminates: ['Condition A', 'Condition B'] },
      { name: 'Expensive test', cost: 5000, discriminates: ['Condition A', 'Condition B'] },
    ],
    budget: { spent: 0, maxBudget: 1000 },
  });
  const round = service.runDebateRound(state);
  assert.equal(round.action.type, 'test');
  assert.ok(round.action.tests.length <= 3);
  assert.ok(round.action.tests.every((t) => t.cost <= 1000));
  assert.ok(!round.action.tests.some((t) => t.name === 'Expensive test'));

  const highCertainty = service.createPanelState({
    differential: [
      { label: 'Condition A', probability: 0.97 },
      { label: 'Condition B', probability: 0.03 },
    ],
    certaintyThreshold: 0.9,
  });
  const diagRound = service.runDebateRound(highCertainty);
  assert.equal(diagRound.action.type, 'diagnose');
  assert.equal(diagRound.action.diagnosis, 'Condition A');

  assert.throws(() => service.normalizeDifferential('bad'), TypeError);
  assert.throws(() => service.aggregateEnsemble([]), TypeError);

  const ensemble = service.aggregateEnsemble([
    { diagnosis: 'Condition A', certainty: 0.9, cost: 100 },
    { diagnosis: 'Condition A', certainty: 0.8, cost: 200 },
    { diagnosis: 'Condition B', certainty: 0.95, cost: 50 },
  ]);
  assert.equal(ensemble.diagnosis, 'Condition A');

  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const allText = [
      ...(assembled.sections || []).map((s) => s.text),
      ...(assembled.contexts || []).map((c) => c.text),
    ].join('\n');
    assert.ok(allText.includes('maiDxoPanel') || allText.includes('MAI-DxO'), 'panel prompt must be assembled');
  }
}