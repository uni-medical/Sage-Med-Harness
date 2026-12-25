// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gateDecision,
  parseDecisionJson,
  resolveFallback,
  checkBudget,
  validActions,
  fallbackActions
} from './index.mjs';

const baseState = {
  yt: { sections: [] },
  Ft: null,
  At: null,
  rhoF: false,
  rhoA: false,
  Ct: [],
  nt: 1,
  rt: 0,
  bt: 10
};

function stateWith(overrides = {}) {
  return { ...baseState, ...overrides };
}

const budgetPolicy = {
  maxToolCalls: 8,
  maxRevisionRounds: 2,
  minRemainingBudget: 1
};

const branchRules = [
  { when: { Ct: { op: 'nonEmpty' } }, fallback: 'select-best-candidate' },
  { when: { rhoF: { op: 'eq', value: false } }, fallback: 'continue-validation' },
  { when: { yt: { op: 'exists' } }, fallback: 'finalize-current-report' }
];

test('action-space-and-fallbacks', () => {
  assert.deepEqual([...validActions], ['uf', 'ua', 'ur', 'us', 'ufinal']);
  assert.deepEqual([...fallbackActions], [
    'continue-validation',
    'select-best-candidate',
    'finalize-current-report'
  ]);
});

test('positive', () => {
  const allowed = gateDecision({
    enabled: true,
    decision: { action: 'uf', reasoning: 're-check findings', certainty: 0.8 },
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(allowed.gate, 'allowed');
  assert.equal(allowed.allowDecision, true);
  assert.equal(allowed.fallback, null);
  assert.equal(allowed.reason, null);

  const malformed = gateDecision({
    enabled: true,
    decision: '{not valid json',
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(malformed.gate, 'fallback');
  assert.equal(malformed.allowDecision, false);
  assert.equal(malformed.reason, 'malformed-json');
  assert.equal(malformed.fallback, 'continue-validation');
  assert.deepEqual(malformed.configGaps, []);

  const invalidAction = gateDecision({
    enabled: true,
    decision: { action: 'u_removed', reasoning: 'unknown', certainty: 0.4 },
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(invalidAction.gate, 'fallback');
  assert.equal(invalidAction.allowDecision, false);
  assert.equal(invalidAction.reason, 'invalid-action');
  assert.equal(invalidAction.fallback, 'continue-validation');

  const budgetViolated = gateDecision({
    enabled: true,
    decision: { action: 'ua', reasoning: 'anatomy pass', certainty: 0.7 },
    state: stateWith({ nt: 8 }),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(budgetViolated.gate, 'fallback');
  assert.equal(budgetViolated.allowDecision, false);
  assert.equal(budgetViolated.reason, 'budget-violation');
  assert.equal(budgetViolated.fallback, 'continue-validation');

  const selectedByState = gateDecision({
    enabled: true,
    decision: '{broken',
    state: stateWith({ Ct: [{ id: 'candidate-1' }] }),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(selectedByState.gate, 'fallback');
  assert.equal(selectedByState.allowDecision, false);
  assert.equal(selectedByState.fallback, 'select-best-candidate');
});

test('negative', () => {
  const legal = gateDecision({
    enabled: true,
    decision: { action: 'ufinal', reasoning: 'finalize', certainty: 0.9 },
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(legal.gate, 'allowed');
  assert.equal(legal.allowDecision, true);
  assert.equal(legal.fallback, null);

  const disabledMalformed = gateDecision({
    enabled: false,
    decision: '{not valid json',
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(disabledMalformed.gate, 'disabled');
  assert.equal(disabledMalformed.allowDecision, true);
  assert.equal(disabledMalformed.fallback, null);

  const disabledBadAction = gateDecision({
    enabled: false,
    decision: { action: 'u_unknown', reasoning: 'x', certainty: 0.1 },
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(disabledBadAction.gate, 'disabled');
  assert.equal(disabledBadAction.allowDecision, true);
  assert.equal(disabledBadAction.fallback, null);

  const disabledBudgetViolation = gateDecision({
    enabled: false,
    decision: { action: 'uf', reasoning: 'x', certainty: 0.5 },
    state: stateWith({ nt: 8 }),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(disabledBudgetViolation.gate, 'disabled');
  assert.equal(disabledBudgetViolation.allowDecision, true);
  assert.equal(disabledBudgetViolation.fallback, null);
});

test('parse-decision-json', () => {
  const fromObject = parseDecisionJson({ action: 'us', reasoning: 'select', certainty: 0.6 });
  assert.equal(fromObject.ok, true);
  assert.equal(fromObject.action, 'us');

  const fromString = parseDecisionJson('{"action":"ur","reasoning":"revise","certainty":0.4}');
  assert.equal(fromString.ok, true);
  assert.equal(fromString.action, 'ur');

  const malformed = parseDecisionJson('{bad');
  assert.equal(malformed.ok, false);
  assert.equal(malformed.malformed, true);
  assert.equal(malformed.reason, 'malformed-json');

  const arrayShape = parseDecisionJson('[1,2]');
  assert.equal(arrayShape.ok, false);
  assert.equal(arrayShape.malformed, true);

  const invalidName = parseDecisionJson({ action: 'xx' });
  assert.equal(invalidName.ok, false);
  assert.equal(invalidName.invalidAction, true);
  assert.equal(invalidName.reason, 'invalid-action');
  assert.equal(invalidName.action, 'xx');

  const missingAction = parseDecisionJson({ notAction: true });
  assert.equal(missingAction.ok, false);
  assert.equal(missingAction.reason, 'invalid-action');
  assert.equal(missingAction.action, null);
});

test('budget-policy', () => {
  const below = checkBudget(stateWith({ nt: 7 }), 'uf', { maxToolCalls: 8 });
  assert.equal(below.ok, true);
  assert.equal(below.violation, false);
  assert.deepEqual(below.violations, []);

  const atLimit = checkBudget(stateWith({ nt: 8 }), 'uf', { maxToolCalls: 8 });
  assert.equal(atLimit.ok, true);
  assert.equal(atLimit.violation, true);
  assert.deepEqual(atLimit.violations, ['maxToolCalls']);

  const nonRevision = checkBudget(stateWith({ rt: 2 }), 'uf', { maxRevisionRounds: 2 });
  assert.equal(nonRevision.violation, false);

  const revisionAtLimit = checkBudget(stateWith({ rt: 2 }), 'ur', { maxRevisionRounds: 2 });
  assert.equal(revisionAtLimit.violation, true);
  assert.deepEqual(revisionAtLimit.violations, ['maxRevisionRounds']);

  const lowRemaining = checkBudget(stateWith({ bt: 0 }), 'uf', { minRemainingBudget: 1 });
  assert.equal(lowRemaining.violation, true);
  assert.deepEqual(lowRemaining.violations, ['minRemainingBudget']);

  const exactRemaining = checkBudget(stateWith({ bt: 1 }), 'uf', { minRemainingBudget: 1 });
  assert.equal(exactRemaining.violation, false);

  const costViolated = checkBudget(stateWith({ bt: 4 }), 'uf', { actionCosts: { uf: 5 } });
  assert.equal(costViolated.violation, true);
  assert.deepEqual(costViolated.violations, ['actionCosts']);

  const affordable = checkBudget(stateWith({ bt: 5 }), 'uf', { actionCosts: { uf: 5 } });
  assert.equal(affordable.violation, false);

  const costlessAction = checkBudget(stateWith({ bt: 0 }), 'ua', { actionCosts: { uf: 5 } });
  assert.equal(costlessAction.violation, false);

  const missingPolicy = checkBudget(stateWith(), 'uf', undefined);
  assert.equal(missingPolicy.ok, false);
  assert.equal(missingPolicy.gap, 'budgetPolicy');

  const invalidLimit = checkBudget(stateWith(), 'uf', { maxToolCalls: -1 });
  assert.equal(invalidLimit.ok, false);
  assert.equal(invalidLimit.gap, 'budgetPolicy.maxToolCalls');

  const missingStateField = checkBudget({ rt: 0, bt: 10 }, 'uf', { maxToolCalls: 8 });
  assert.equal(missingStateField.ok, false);
  assert.equal(missingStateField.gap, 'state.nt');
});

test('fallback-rules', () => {
  const selectedBest = resolveFallback(stateWith({ Ct: [{ id: 'c1' }] }), { fallbackRules: branchRules });
  assert.equal(selectedBest.ok, true);
  assert.equal(selectedBest.fallback, 'select-best-candidate');

  const continued = resolveFallback(stateWith(), { fallbackRules: branchRules });
  assert.equal(continued.fallback, 'continue-validation');

  const finalized = resolveFallback(stateWith({ rhoF: true }), { fallbackRules: branchRules });
  assert.equal(finalized.fallback, 'finalize-current-report');

  const explicit = resolveFallback(stateWith(), { fallback: 'finalize-current-report' });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.fallback, 'finalize-current-report');

  const noConfig = resolveFallback(stateWith(), {});
  assert.equal(noConfig.ok, false);
  assert.equal(noConfig.gap, 'fallbackRules/fallback');

  const noMatch = resolveFallback(stateWith({ rhoF: true, yt: null, Ct: [] }), {
    fallbackRules: [
      { when: { Ct: { op: 'nonEmpty' } }, fallback: 'select-best-candidate' },
      { when: { yt: { op: 'exists' } }, fallback: 'finalize-current-report' }
    ]
  });
  assert.equal(noMatch.ok, false);
  assert.equal(noMatch.gap, 'fallbackRules.no-match');

  const invalidBranch = resolveFallback(stateWith(), { fallback: 'keep-looping' });
  assert.equal(invalidBranch.ok, false);
  assert.equal(invalidBranch.gap, 'fallback');
});

test('config-gaps-fail-closed', () => {
  const missingBudgerForValid = gateDecision({
    enabled: true,
    decision: { action: 'uf' },
    state: stateWith(),
    fallback: 'select-best-candidate'
  });
  assert.equal(missingBudgerForValid.gate, 'blocked');
  assert.equal(missingBudgerForValid.allowDecision, false);
  assert.equal(missingBudgerForValid.reason, 'budget-policy-gap');
  assert.deepEqual(missingBudgerForValid.configGaps, ['budgetPolicy']);

  const missingFallback = gateDecision({
    enabled: true,
    decision: { action: 'bad-action' },
    state: stateWith(),
    budgetPolicy
  });
  assert.equal(missingFallback.gate, 'blocked');
  assert.equal(missingFallback.allowDecision, false);
  assert.equal(missingFallback.fallback, null);
  assert.deepEqual(missingFallback.configGaps, ['fallbackRules/fallback']);

  const invalidActionNoBudget = gateDecision({
    enabled: true,
    decision: '{malformed',
    state: stateWith(),
    fallback: 'finalize-current-report'
  });
  assert.equal(invalidActionNoBudget.gate, 'fallback');
  assert.equal(invalidActionNoBudget.allowDecision, false);
  assert.equal(invalidActionNoBudget.fallback, 'finalize-current-report');

  const malformedNoFallback = gateDecision({
    enabled: true,
    decision: '{malformed',
    state: stateWith()
  });
  assert.equal(malformedNoFallback.gate, 'blocked');
  assert.deepEqual(malformedNoFallback.configGaps, ['fallbackRules/fallback']);
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'invalid-decision-fallback-gate';
  const budgetPolicy = {
    maxToolCalls: 8,
    maxRevisionRounds: 2,
    minRemainingBudget: 1
  };
  const branchRules = [
    { when: { Ct: { op: 'nonEmpty' } }, fallback: 'select-best-candidate' },
    { when: { rhoF: { op: 'eq', value: false } }, fallback: 'continue-validation' },
    { when: { yt: { op: 'exists' } }, fallback: 'finalize-current-report' }
  ];
  const baseState = {
    yt: { sections: [] },
    Ft: null,
    At: null,
    rhoF: false,
    rhoA: false,
    Ct: [],
    nt: 1,
    rt: 0,
    bt: 10
  };
  const stateWith = (overrides = {}) => Object.assign({}, baseState, overrides);

  const callGate = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'gate tool result should be present');
    const item = hit.result;
    assert.ok(item, 'gate tool result item should be present');
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const allowed = await callGate({
    decision: { action: 'ua', reasoning: 'anatomy pass', certainty: 0.9 },
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(allowed.gate, 'allowed');
  assert.equal(allowed.allowDecision, true);
  assert.equal(allowed.fallback, null);

  const invalidAction = await callGate({
    decision: { action: 'u_unknown', reasoning: 'bad action', certainty: 0.2 },
    state: stateWith({ Ct: [{ id: 'candidate-1' }] }),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(invalidAction.gate, 'fallback');
  assert.equal(invalidAction.allowDecision, false);
  assert.equal(invalidAction.reason, 'invalid-action');
  assert.equal(invalidAction.fallback, 'select-best-candidate');

  const malformed = await callGate({
    decision: '{not-a-json-decision',
    state: stateWith(),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(malformed.gate, 'fallback');
  assert.equal(malformed.allowDecision, false);
  assert.equal(malformed.reason, 'malformed-json');
  assert.equal(malformed.fallback, 'continue-validation');

  const budgetViolation = await callGate({
    decision: { action: 'uf', reasoning: 'findings pass', certainty: 0.7 },
    state: stateWith({ nt: 8 }),
    fallbackRules: branchRules,
    budgetPolicy
  });
  assert.equal(budgetViolation.gate, 'fallback');
  assert.equal(budgetViolation.allowDecision, false);
  assert.equal(budgetViolation.reason, 'budget-violation');
  assert.equal(budgetViolation.fallback, 'continue-validation');
}