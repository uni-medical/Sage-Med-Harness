// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  failurePriority,
  clinicalCost,
  selectReflectionBuffer,
  registrationDecision,
  discoveryAdmission,
  functionalCheck,
  registryHash,
  commitCandidates,
  createRoundState,
  advanceStage,
  recordDiagnosis,
  revealLabels,
  createLoopService,
  apply,
} from './index.mjs';

const FIXED_MODEL = 'medrsi-fixed-model';
const FIXED_WORKFLOW = 'medrsi-fixed-workflow';
const CROP = { id: 'optic_disc_crop', versionHash: 'vh-crop-1' };

test('failurePriority: correct prediction is zero', () => {
  assert.equal(failurePriority({ error: false, consequenceScore: 4, lambda: 2 }), 0);
});

test('failurePriority: paper example values', () => {
  assert.equal(failurePriority({ error: true, consequenceScore: 1, lambda: 2 }), 1.5);
  assert.equal(failurePriority({ error: true, consequenceScore: 3, lambda: 2 }), 2.5);
});

test('failurePriority: lambda zero recovers uniform priority', () => {
  assert.equal(failurePriority({ error: true, consequenceScore: 4, lambda: 0 }), 1);
});

test('failurePriority: rejects invalid inputs', () => {
  assert.throws(() => failurePriority({ error: true, consequenceScore: 5, lambda: 2 }), TypeError);
  assert.throws(() => failurePriority({ error: true, consequenceScore: 1, lambda: -1 }), RangeError);
  assert.throws(() => failurePriority({ error: 'yes', consequenceScore: 1, lambda: 2 }), TypeError);
});

test('clinicalCost: mean consequence-weighted error', () => {
  const cost = clinicalCost([
    { error: true, consequenceScore: 4 },
    { error: false, consequenceScore: 4 },
    { error: true, consequenceScore: 0 },
    { error: false, consequenceScore: 0 },
  ]);
  assert.equal(cost, 0.25);
});

test('clinicalCost: empty cohort is zero', () => {
  assert.equal(clinicalCost([]), 0);
});

test('selectReflectionBuffer: round-robin across clusters', () => {
  const failures = [
    { caseId: 'a1', capabilityGap: 'seg', error: true, consequenceScore: 4, lambda: 2 },
    { caseId: 'a2', capabilityGap: 'seg', error: true, consequenceScore: 4, lambda: 2 },
    { caseId: 'b1', capabilityGap: 'meas', error: true, consequenceScore: 1, lambda: 2 },
  ];
  const selected = selectReflectionBuffer(failures, 3);
  assert.deepEqual(selected.map((s) => s.caseId), ['a1', 'b1', 'a2']);
});

test('selectReflectionBuffer: skips correct predictions and respects budget', () => {
  const failures = [
    { caseId: 'x', capabilityGap: 'g', error: false, consequenceScore: 4, lambda: 2 },
    { caseId: 'y', capabilityGap: 'g', error: true, consequenceScore: 2, lambda: 2 },
  ];
  const selected = selectReflectionBuffer(failures, 5);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].caseId, 'y');
});

test('registrationDecision: pending before K cohorts', () => {
  const result = registrationDecision({ trialGains: [0.01], trialCostDeltas: [0], delta: 0.005, requiredCohorts: 3 });
  assert.equal(result.status, 'pending');
});

test('registrationDecision: sustained gain registers', () => {
  const result = registrationDecision({
    trialGains: [0.012, 0.006, 0.009],
    trialCostDeltas: [0, -0.1, 0],
    delta: 0.005,
    requiredCohorts: 3,
  });
  assert.equal(result.status, 'registered');
  assert.ok(Math.abs(result.meanGain - 0.009) < 1e-12);
});

test('registrationDecision: fading gain is discarded', () => {
  const result = registrationDecision({
    trialGains: [0.03, -0.01, -0.02],
    trialCostDeltas: [0, 0, 0],
    delta: 0.005,
    requiredCohorts: 3,
  });
  assert.equal(result.status, 'discarded');
});

test('registrationDecision: cost increase blocks registration', () => {
  const result = registrationDecision({
    trialGains: [0.02, 0.02, 0.02],
    trialCostDeltas: [0.1, 0, 0],
    delta: 0.005,
    requiredCohorts: 3,
  });
  assert.equal(result.status, 'discarded');
});

test('registrationDecision: rejects mismatched arrays', () => {
  assert.throws(
    () => registrationDecision({ trialGains: [0.1], trialCostDeltas: [], delta: 0.005, requiredCohorts: 1 }),
    RangeError,
  );
});

test('discoveryAdmission: positive gain only', () => {
  assert.equal(discoveryAdmission({ discoveryGain: 0.001 }), true);
  assert.equal(discoveryAdmission({ discoveryGain: 0 }), false);
  assert.equal(discoveryAdmission({ discoveryGain: -0.5 }), false);
});

test('functionalCheck: reports missing fields', () => {
  const result = functionalCheck({ executable: true, outputSchema: {}, units: 'mm', requiredInputs: [], versionHash: 'h' });
  assert.equal(result.ok, true);
  const bad = functionalCheck({ executable: false, units: '', requiredInputs: null });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.problems.sort(), ['execution', 'missingInputs', 'outputStructure', 'units', 'versionHash']);
});

test('registryHash: order independent and version sensitive', () => {
  const a = registryHash([{ id: 't1', versionHash: 'v1' }, { id: 't2', versionHash: 'v2' }]);
  const b = registryHash([{ id: 't2', versionHash: 'v2' }, { id: 't1', versionHash: 'v1' }]);
  const c = registryHash([{ id: 't1', versionHash: 'v9' }, { id: 't2', versionHash: 'v2' }]);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('commitCandidates: commits when registry unchanged', () => {
  const stable = [{ id: 't1', versionHash: 'v1' }];
  const ref = registryHash(stable);
  const result = commitCandidates({
    stableTools: stable,
    accepted: [{ id: 't2', versionHash: 'v2' }],
    referenceRegistryHash: ref,
  });
  assert.deepEqual(result.committed, ['t2']);
  assert.deepEqual(result.reevaluate, []);
  assert.equal(result.tools.length, 2);
});

test('commitCandidates: requires reevaluation when registry drifted', () => {
  const stable = [{ id: 't1', versionHash: 'v1' }];
  const ref = registryHash([{ id: 't1', versionHash: 'v0' }]);
  const result = commitCandidates({
    stableTools: stable,
    accepted: [{ id: 't2', versionHash: 'v2' }],
    referenceRegistryHash: ref,
  });
  assert.deepEqual(result.committed, []);
  assert.deepEqual(result.reevaluate, ['t2']);
});

test('round state machine: enforces stage order and label gating', () => {
  let state = createRoundState({ round: 0, modelId: 'm', workflowId: 'p', stableTools: [] });
  state = recordDiagnosis(state, { caseId: 'c1', toolCalls: [], prediction: { label: 1 } });
  assert.throws(() => advanceStage(state, 'prioritization'), /labels must be revealed/);
  state = revealLabels(state);
  state = advanceStage(state, 'prioritization');
  assert.throws(() => advanceStage(state, 'development'), RangeError);
  state = advanceStage(state, 'reflection');
  state = advanceStage(state, 'development');
  state = advanceStage(state, 'trialRegistration');
  assert.equal(state.stageIndex, 4);
  assert.throws(() => advanceStage(state, 'diagnosis'), /complete/);
});

test('round state machine: rejects diagnosis records outside diagnosis stage', () => {
  let state = createRoundState({ round: 0, modelId: 'm', workflowId: 'p', stableTools: [] });
  state = revealLabels(state);
  state = advanceStage(state, 'prioritization');
  assert.throws(() => recordDiagnosis(state, { caseId: 'c', toolCalls: [], prediction: {} }), /diagnosis stage/);
});

test('loop service: full round drives through stages', () => {
  const service = createLoopService({ lambda: 2, delta: 0.005, requiredCohorts: 3, reflectionBudget: 2 });
  const started = service.startRound({ round: 0, modelId: 'm', workflowId: 'p', stableTools: [] });
  assert.equal(started.stage, 'diagnosis');
  assert.match(started.registryHash, /^[a-f0-9]{64}$/);
  service.recordDiagnosis({ caseId: 'c1', toolCalls: [], prediction: { label: 0 } });
  service.revealLabels();
  service.advance('prioritization');
  const buffer = service.prioritize([
    { caseId: 'c1', capabilityGap: 'seg', error: true, consequenceScore: 4 },
    { caseId: 'c2', capabilityGap: 'seg', error: true, consequenceScore: 1 },
  ]);
  assert.equal(buffer.length, 2);
  assert.equal(buffer[0].caseId, 'c1');
  const decision = service.decideRegistration({ trialGains: [0.01, 0.01, 0.01], trialCostDeltas: [0, 0, 0] });
  assert.equal(decision.status, 'registered');
});

test('loop service: fixed M/P and snapshotted stable registry', () => {
  const service = createLoopService({});
  const tools = [CROP];
  service.startRound({ round: 0, modelId: FIXED_MODEL, workflowId: FIXED_WORKFLOW, stableTools: tools });
  tools.push({ id: 'injected_after_start', versionHash: 'vh-x' });
  assert.equal(service.snapshot().stableTools.length, 1);
  assert.throws(
    () => service.startRound({ round: 1, modelId: 'different-model', workflowId: FIXED_WORKFLOW, stableTools: [CROP] }),
    /fixed/,
  );
  assert.equal(service.snapshot().modelId, FIXED_MODEL);
  assert.throws(
    () => service.startRound({ round: 1, modelId: FIXED_MODEL, workflowId: 'different-workflow', stableTools: [CROP] }),
    /fixed/,
  );
  assert.equal(service.snapshot().workflowId, FIXED_WORKFLOW);
});

test('loop service: prioritized buffer reaches the rendered plan and excludes correct cases', () => {
  const service = createLoopService({});
  service.startRound({ round: 0, modelId: FIXED_MODEL, workflowId: FIXED_WORKFLOW, stableTools: [CROP] });
  service.revealLabels();
  service.advance('prioritization');
  const selected = service.prioritize([
    { caseId: 'case-borderline', capabilityGap: 'borderline_cup', error: true, consequenceScore: 1 },
    { caseId: 'case-advanced', capabilityGap: 'advanced_missed', error: true, consequenceScore: 4 },
    { caseId: 'case-correct', capabilityGap: 'solved', error: false, consequenceScore: 0 },
  ]);
  assert.equal(selected[0].caseId, 'case-advanced');
  const plan = service.renderPrompt();
  assert.match(plan, /prioritization/);
  assert.ok(plan.includes('case-advanced'));
  assert.ok(!plan.includes('case-correct'));
  assert.ok(plan.includes('optic_disc_crop'));
});

test('loop service: registration applies to the stable registry, discard never enters', () => {
  const service = createLoopService({});
  service.startRound({ round: 0, modelId: FIXED_MODEL, workflowId: FIXED_WORKFLOW, stableTools: [CROP] });
  service.revealLabels();
  service.advance('prioritization');
  service.advance('reflection');
  service.advance('development');
  service.advance('trialRegistration');
  const decision = service.decideRegistration({
    candidateId: 'rim_texture',
    trialGains: [0.012, 0.006, 0.009],
    trialCostDeltas: [0, -0.01, 0],
  });
  assert.equal(decision.status, 'registered');
  assert.ok(decision.stableTools.some((tool) => tool.id === 'rim_texture'));
  const snapshot = service.snapshot();
  assert.ok(snapshot.stableTools.some((tool) => tool.id === 'rim_texture'));
  assert.equal(snapshot.round, 1);
  assert.equal(snapshot.stageIndex, 0);
  assert.match(snapshot.registryHash, /^[a-f0-9]{64}$/);

  const rejected = service.decideRegistration({
    candidateId: 'rim_texture_v0',
    trialGains: [0.061, -0.054, -0.031],
    trialCostDeltas: [0, 0, 0],
  });
  assert.equal(rejected.status, 'discarded');
  assert.ok(!JSON.stringify(service.snapshot()).includes('rim_texture_v0'));
});

test('loop service: consumes real execution records only during diagnosis', () => {
  const service = createLoopService({});
  service.startRound({ round: 0, modelId: FIXED_MODEL, workflowId: FIXED_WORKFLOW, stableTools: [CROP] });
  assert.equal(
    service.consumeExecution({
      caseId: 'case-advanced',
      toolCalls: [{ tool: 'optic_disc_crop', arguments: '{}' }],
      prediction: { summary: 'advanced damage' },
      evidence: 'advanced disc damage',
    }),
    true,
  );
  assert.equal(service.snapshot().records.length, 1);
  assert.equal(service.snapshot().records[0].caseId, 'case-advanced');
  service.revealLabels();
  service.advance('prioritization');
  assert.equal(
    service.consumeExecution({ caseId: 'late', toolCalls: [], prediction: { label: 1 }, evidence: '' }),
    false,
  );
  assert.equal(service.snapshot().records.length, 1);
});

test('apply: registers service, dynamic prompt section, and global session listener', () => {
  const provided = new Map();
  const sections = [];
  const listeners = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
      },
    },
    on(event, listener, options) {
      listeners.push({ event, listener, options });
    },
  };
  apply(ctx, { lambda: 2 });
  assert.ok(provided.has('medrsiLoopService'));
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'medrsiLoopGuidance');
  assert.equal(typeof sections[0].text, 'function');
  const rendered = sections[0].text({});
  for (const stage of ['diagnosis', 'prioritization', 'reflection', 'development', 'trialRegistration']) {
    assert.match(rendered, new RegExp(stage, 'i'));
  }
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, 'session/event');
  assert.equal(listeners[0].options.global, true);

  const service = provided.get('medrsiLoopService');
  service.startRound({ round: 0, modelId: FIXED_MODEL, workflowId: FIXED_WORKFLOW, stableTools: [CROP] });
  const listen = listeners[0].listener;
  const session = { id: 'session-test' };
  listen(session, { type: 'turn/start', data: { turn: 1 } });
  listen(session, {
    type: 'user/message',
    data: { content: 'Diagnosis stage: diagnose case-advanced with the stable toolkit.' },
  });
  listen(session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'Committed prediction for case-advanced.' }] } },
  });
  listen(session, {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'call-1', name: 'optic_disc_crop', arguments: '{"caseId":"case-advanced"}' },
  });
  listen(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  const snapshot = service.snapshot();
  assert.equal(snapshot.records.length, 1);
  assert.equal(snapshot.records[0].caseId, 'case-advanced');
  assert.equal(snapshot.records[0].toolCalls[0].tool, 'optic_disc_crop');
  assert.match(sections[0].text({}), /optic_disc_crop/);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('medrsiLoopService')
    : ctx.medrsiLoopService;
  assert.ok(service, 'medrsiLoopService must be provided by the plugin');

  const assembled = await ctx.systemPrompt.assemble({});
  const promptText = (assembled.sections || []).map((section) => String(section.text ?? '')).join('\n');
  for (const stage of ['diagnosis', 'prioriti', 'reflection', 'development', 'trialRegistration']) {
    assert.match(promptText, new RegExp(stage, 'i'), `the system prompt must describe the ${stage} stage`);
  }

  const started = service.startRound({
    round: 0,
    modelId: FIXED_MODEL,
    workflowId: FIXED_WORKFLOW,
    stableTools: [CROP],
  });
  assert.equal(started.stage, 'diagnosis');
  assert.match(started.registryHash, /^[a-f0-9]{64}$/);
  assert.equal(service.snapshot().labelsRevealed, false);

  assert.throws(() => service.recordDiagnosis({ caseId: 'broken' }), /toolCalls/);
  service.recordDiagnosis({
    caseId: 'case-advanced',
    toolCalls: [{ tool: 'optic_disc_crop', version: 'vh-crop-1', result: 'disc contour' }],
    prediction: { label: 0 },
    evidence: 'advanced disc damage',
  });
  assert.equal(service.snapshot().records.length, 1);
  assert.throws(() => service.advance('prioritization'), /label/i);

  service.revealLabels();
  service.advance('prioritization');
  assert.throws(
    () => service.recordDiagnosis({ caseId: 'late', toolCalls: [], prediction: { label: 1 } }),
    /diagnosis/i,
  );
  assert.throws(() => service.advance('development'), RangeError);
  service.advance('reflection');
  service.advance('development');
  service.advance('trialRegistration');
  assert.throws(() => service.advance('diagnosis'));

  service.startRound({ round: 1, modelId: FIXED_MODEL, workflowId: FIXED_WORKFLOW, stableTools: [CROP] });
  const selected = service.prioritize([
    { caseId: 'case-borderline', capabilityGap: 'borderline_cup', error: true, consequenceScore: 1 },
    { caseId: 'case-advanced', capabilityGap: 'advanced_missed', error: true, consequenceScore: 4 },
    { caseId: 'case-correct', capabilityGap: 'solved', error: false, consequenceScore: 0 },
  ]);
  assert.equal(selected[0].caseId, 'case-advanced');
  assert.ok(!selected.some((entry) => entry.caseId === 'case-correct'));

  const pending = service.decideRegistration({ trialGains: [0.01], trialCostDeltas: [0] });
  assert.equal(pending.status, 'pending');
  const registered = service.decideRegistration({
    trialGains: [0.02, 0.015, 0.018],
    trialCostDeltas: [0, -0.01, 0],
  });
  assert.equal(registered.status, 'registered');
  assert.ok(Math.abs(registered.meanGain - (0.02 + 0.015 + 0.018) / 3) < 1e-12);

  const plan = service.renderPrompt();
  assert.match(plan, /prioritization/);
  assert.ok(plan.includes('case-advanced'));
  assert.ok(!plan.includes('case-correct'));
  assert.ok(plan.includes('optic_disc_crop'));
}