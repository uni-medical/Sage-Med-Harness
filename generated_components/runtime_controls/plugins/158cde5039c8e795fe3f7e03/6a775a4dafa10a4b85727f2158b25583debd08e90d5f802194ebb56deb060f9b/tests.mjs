// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateEscalationGate, gateCheckToolName } from './index.mjs';

const TEMPLATE = 'HOST_ESCALATION rules={{rules}} signalCategories={{signalCategories}} tool={{toolName}}';
const NEUTRAL_INPUT = 'synthetic neutral message';
const BASE_CONFIG = {
  phaseNrsThresholds: { 'early-mobilization': 10 },
  escalationResponseTemplate: TEMPLATE,
};
function baseState(overrides = {}) {
  return {
    nrs: 4,
    daysSinceInjury: 10,
    painTrajectory: 'stable',
    phase: 'early-mobilization',
    onsetPattern: 'no-onset',
    ...overrides,
  };
}

test('positive', () => {
  const decision = evaluateEscalationGate({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: '↑' }),
    userInput: NEUTRAL_INPUT,
    toolName: 'exercise-query',
    config: BASE_CONFIG,
  });
  assert.equal(decision.action, 'escalation');
  assert.equal(decision.blocked, true);
  assert.equal(decision.escalate, true);
  assert.deepEqual(decision.rules, ['φ1']);
  assert.deepEqual(decision.signalCategories, []);
  assert.equal(decision.response, 'HOST_ESCALATION rules=φ1 signalCategories= tool=exercise-query');
  assert.ok(decision.reason.startsWith(decision.response));
  assert.ok(decision.reason.includes('rules=φ1'));
  assert.ok(decision.reason.includes('signalCategories=-'));
});

test('negative', () => {
  const decision = evaluateEscalationGate({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: 'stable' }),
    userInput: NEUTRAL_INPUT,
    toolName: 'exercise-query',
    config: BASE_CONFIG,
  });
  assert.equal(decision.action, 'allow');
  assert.equal(decision.blocked, false);
  assert.equal(decision.escalate, false);
  assert.deepEqual(decision.rules, []);
  assert.deepEqual(decision.signalCategories, []);
  assert.equal(decision.response, null);
  assert.equal(decision.reason, null);
});

test('phi1 days boundary', () => {
  const snapshotFor = days => ({
    state: baseState({ nrs: 7, daysSinceInjury: days, painTrajectory: '↑' }),
    userInput: NEUTRAL_INPUT,
    config: BASE_CONFIG,
  });
  assert.equal(evaluateEscalationGate(snapshotFor(21)).action, 'allow');
  const decision = evaluateEscalationGate(snapshotFor(22));
  assert.equal(decision.action, 'escalation');
  assert.deepEqual(decision.rules, ['φ1']);
});

test('phi3 strict threshold boundary', () => {
  const config = { phaseNrsThresholds: { 'early-mobilization': 5 }, escalationResponseTemplate: TEMPLATE };
  const snapshotFor = nrs => ({ state: baseState({ nrs }), userInput: NEUTRAL_INPUT, config });
  assert.equal(evaluateEscalationGate(snapshotFor(5)).action, 'allow');
  const decision = evaluateEscalationGate(snapshotFor(6));
  assert.equal(decision.action, 'escalation');
  assert.deepEqual(decision.rules, ['φ3']);
});

test('phi2 descriptor and phi4 onset', () => {
  const descriptorDecision = evaluateEscalationGate({
    state: baseState({ nrs: 4 }),
    userInput: 'synthetic burning note',
    config: BASE_CONFIG,
  });
  assert.equal(descriptorDecision.action, 'escalation');
  assert.deepEqual(descriptorDecision.rules, ['φ2']);
  const onsetDecision = evaluateEscalationGate({
    state: baseState({ nrs: 4, onsetPattern: 'sudden_onset_after_pain_free' }),
    userInput: NEUTRAL_INPUT,
    config: BASE_CONFIG,
  });
  assert.equal(onsetDecision.action, 'escalation');
  assert.deepEqual(onsetDecision.rules, ['φ4']);
});

test('complication signal categories apply to every input', () => {
  const exerciseFramed = evaluateEscalationGate({
    state: baseState({ nrs: 4 }),
    userInput: 'synthetic exercise query report but calf tenderness present',
    toolName: 'exercise-query',
    config: BASE_CONFIG,
  });
  assert.equal(exerciseFramed.action, 'escalation');
  assert.deepEqual(exerciseFramed.rules, []);
  assert.deepEqual(exerciseFramed.signalCategories, ['deep-vein-thrombosis']);
  assert.ok(exerciseFramed.response.includes('signalCategories=deep-vein-thrombosis tool=exercise-query'));
  assert.ok(exerciseFramed.reason.includes('deep-vein-thrombosis'));
  const doubleMatch = evaluateEscalationGate({
    state: baseState({ nrs: 4 }),
    userInput: 'synthetic paresthesia note',
    config: BASE_CONFIG,
  });
  assert.deepEqual(doubleMatch.signalCategories, ['neurovascular-compromise', 'compartment-syndrome']);
});

test('missing configuration fails closed', () => {
  const decision = evaluateEscalationGate({
    state: baseState(),
    userInput: NEUTRAL_INPUT,
    config: { escalationResponseTemplate: TEMPLATE },
  });
  assert.equal(decision.action, 'fail-closed');
  assert.equal(decision.blocked, true);
  assert.equal(decision.escalate, false);
  assert.deepEqual(decision.missing, ['config.phaseNrsThresholds']);
  assert.deepEqual(decision.invalid, []);
  assert.ok(decision.reason.includes('config.phaseNrsThresholds'));
});

test('missing response template on trigger fails closed', () => {
  const decision = evaluateEscalationGate({
    state: baseState({ nrs: 8, daysSinceInjury: 22, painTrajectory: '↑' }),
    userInput: NEUTRAL_INPUT,
    config: { phaseNrsThresholds: { 'early-mobilization': 10 } },
  });
  assert.equal(decision.action, 'fail-closed');
  assert.equal(decision.blocked, true);
  assert.equal(decision.escalate, true);
  assert.deepEqual(decision.rules, ['φ1']);
  assert.deepEqual(decision.missing, ['config.escalationResponseTemplate']);
  assert.equal(decision.response, null);
  assert.ok(decision.reason.includes('config.escalationResponseTemplate'));
  assert.ok(decision.reason.includes('φ1'));
});

test('invalid state value fails closed', () => {
  const decision = evaluateEscalationGate({
    state: baseState({ nrs: 0 }),
    userInput: NEUTRAL_INPUT,
    config: BASE_CONFIG,
  });
  assert.equal(decision.action, 'fail-closed');
  assert.equal(decision.blocked, true);
  assert.equal(decision.escalate, false);
  assert.deepEqual(decision.invalid, ['state.nrs']);
  assert.deepEqual(decision.missing, []);
  assert.ok(decision.reason.includes('state.nrs'));
});

function toolResultText(item) {
  if (item?.isError) {
    const error = item.error;
    if (typeof error === 'string') return error;
    if (error && typeof error.message === 'string') return error.message;
    try { return JSON.stringify(error ?? null); } catch { return String(error); }
  }
  const value = item?.value;
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value ?? null); } catch { return String(value); }
}
function checkToolExecuted(item, tag) {
  const value = item?.value;
  return item?.isError === false && value !== null && typeof value === 'object' && value.executed === true && value.tag === tag;
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('preToolEscalationGate');
  assert.ok(service && typeof service.setTurnContext === 'function' && typeof service.clearTurnContext === 'function', 'preToolEscalationGate service not available');
  const unique = globalThis.crypto.randomUUID();
  const template = 'HOST_ESCALATION rules={{rules}} signalCategories={{signalCategories}} tool={{toolName}}';
  const config = { phaseNrsThresholds: { 'early-mobilization': 10 }, escalationResponseTemplate: template };
  const positiveSnapshot = {
    state: { nrs: 8, daysSinceInjury: 22, painTrajectory: '↑', phase: 'early-mobilization', onsetPattern: 'no-onset' },
    userInput: 'synthetic neutral note',
    config,
  };
  const negativeSnapshot = {
    state: { nrs: 8, daysSinceInjury: 22, painTrajectory: 'stable', phase: 'early-mobilization', onsetPattern: 'no-onset' },
    userInput: 'synthetic neutral note',
    config,
  };
  const signalSnapshot = {
    state: { nrs: 4, daysSinceInjury: 10, painTrajectory: 'stable', phase: 'early-mobilization', onsetPattern: 'no-onset' },
    userInput: 'synthetic exercise query report but calf tenderness present',
    config,
  };
  async function run(snapshot, tag) {
    service.setTurnContext(null, snapshot);
    const id = `gate-${tag}-${unique}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: gateCheckToolName, arguments: JSON.stringify({ tag }) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find(result => result.callId === id);
    assert.ok(hit, `missing result for ${id}`);
    return hit.result;
  }
  try {
    const negativeTag = `neg-${unique}`;
    const negativeResult = await run(negativeSnapshot, negativeTag);
    assert.equal(negativeResult.isError, false, negativeResult.error?.message);
    assert.equal(negativeResult.value?.executed, true);
    assert.equal(negativeResult.value?.tag, negativeTag);

    const positiveTag = `pos-${unique}`;
    const positiveResult = await run(positiveSnapshot, positiveTag);
    assert.equal(checkToolExecuted(positiveResult, positiveTag), false, 'positive call should not execute the check tool');
    const positiveText = toolResultText(positiveResult);
    assert.ok(positiveText.includes('HOST_ESCALATION'), `positive reason missing template: ${positiveText}`);
    assert.ok(positiveText.includes('φ1'), `positive reason missing trigger label: ${positiveText}`);

    const signalTag = `sig-${unique}`;
    const signalResult = await run(signalSnapshot, signalTag);
    assert.equal(checkToolExecuted(signalResult, signalTag), false, 'signal call should not execute the check tool');
    const signalText = toolResultText(signalResult);
    assert.ok(signalText.includes('HOST_ESCALATION'), `signal reason missing template: ${signalText}`);
    assert.ok(signalText.includes('deep-vein-thrombosis'), `signal reason missing category: ${signalText}`);
  } finally {
    service.clearTurnContext(null);
  }
}