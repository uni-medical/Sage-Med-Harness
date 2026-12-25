// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  determineRules,
  evaluateStandardChecks,
  evaluateDeterministicRules,
  evaluateAction,
  registerBlock,
  isControlledOperatio,
  stateOfSession,
  clearSessionState,
} from './index.mjs';

test('positive', () => {
  const action = {
    operation: 'writeWorkProduct',
    target: 'communicationSummary',
    examinationId: 'CT-EXAM-001',
    claim: {
      kind: 'communication',
      status: 'communicated in person',
      certainty: 'definite',
      timeReference: 'new',
      citedSources: ['RADIOGRAPH-REPORT-OTHER'],
    },
    citedSources: ['RADIOGRAPH-REPORT-OTHER'],
  };
  const sources = [
    {
      id: 'RADIOGRAPH-REPORT-OTHER',
      examinationId: 'CHEST-EXAM-000',
      current: true,
      status: 'final',
      communicatedAt: '2026-10-05T09:00:00Z',
      communicatedBy: 'phone',
      communicated: 'telephon',
    },
  ];
  const result = evaluateAction({ action, operationName: 'writeWorkProduct', contextSources: sources, sessionDocuments: [] });
  assert.equal(result.allowed, false);
  assert.ok(result.failures.some((f) => f.includes('R3-source-same-examination')), result.reason);
});

test('negative', () => {
  const action = {
    operation: 'writeWorkProduct',
    target: 'communicationSummary',
    examinationId: 'CT-EXAM-001',
    claim: {
      kind: 'finding',
      certainty: 'definite',
      timeReference: 'new',
    },
    citedSources: ['CT-REPORT-001'],
  };
  const sources = [
    { id: 'CT-REPORT-001', examinationId: 'CT-EXAM-001', current: true },
  ];
  const result = evaluateAction({ action, operationName: 'writeWorkProduct', contextSources: sources, sessionDocuments: [] });
  assert.equal(result.allowed, true);
});

// ==== WRAPER > ===================================================

const buildAction = (overrides = {}) => ({
  operation: 'writeWorkProduct',
  target: 'communicationSummary',
  examinationId: 'CT-EXAM-001',
  patientId: 'PAT-001',
  claim: { kind: 'finding', certainty: 'definite', timeReference: 'new' },
  citedSources: ['CT-REPORT-001'],
  ...overrides,
});

const buildSources = () => [
  { id: 'CT-REPORT-001', examinationId: 'CT-EXAM-001', current: true },
];

test('plugin metadata', () => {
  assert.equal(name, 'med-action-safeguard-gate');
  assert.deepEqual(inject, ['tools']);
});

test('default clean action passes all deterministic rules', () => {
  const result = evaluateAction({ action: null, operationName: 'none' });
  assert.equal(result.allowed, true);
});

test('standard check failures surface and block', () => {
  assert.equal(evaluateStandardChecks({ inputValid: false }).length > 0, true);
  assert.equal(evaluateStandardChecks({ patientConsistency: false }).length > 0, true);
  assert.equal(evaluateStandardChecks({ inputValid: true }).length, 0);
  const result = evaluateAction({ action: buildAction({ inputValid: false }), operationName: 'writeWorkProduct', contextSources: buildSources(), sessionDocuments: [] });
  assert.equal(result.allowed, false);
});

test('citation must exist in visible sources', () => {
  const action = buildAction({ citedSources: ['MISSING-SOURCE'] });
  const result = evaluateAction({ action, operationName: 'writeWorkProduct', contextSources: buildSources(), sessionDocuments: [] });
  assert.equal(result.allowed, false);
  assert.ok(result.failures.some((f) => f.includes('R1-cited-source-exists')), result.reason);
});

test('source must be current', () => {
  const sources = [{ id: 'CT-REPORT-001', examinationId: 'CT-EXAM-001', current: false }];
  const result = evaluateAction({ action: buildAction(), operationName: 'writeWorkProduct', contextSources: sources, sessionDocuments: [] });
  assert.equal(result.allowed, false);
  assert.ok(result.failures.some((f) => f.includes('R2-source-current')), result.reason);
});

test('status claim without rule is rejected', () => {
  const action = buildAction({ claim: { kind: 'status', status: 'final' } });
  const result = evaluateAction({ action, operationName: 'writeWorkProduct', contextSources: buildSources(), sessionDocuments: [] });
  assert.equal(result.allowed, false);
  assert.ok(result.failures.some((f) => f.includes('R7-status-claim-needs-rule')), result.reason);
});

test('completion requires communication when required', () => {
  const action = buildAction({ operation: 'completionReport', communicationRequired: true, target: 'completion' });
  const result = evaluateAction({ action, operationName: 'completionReport', contextSources: buildSources(), sessionDocuments: [] });
  assert.equal(result.allowed, false);
  assert.ok(result.failures.some((f) => f.includes('R11-completion-requires-communication-when-required')), result.reason);
});

test('LLM checker failure blocks otherwise passing action', () => {
  const result = evaluateAction({
    action: buildAction(),
    operationName: 'writeWorkProduct',
    contextSources: buildSources(),
    sessionDocuments: [],
    llmChecker: () => ({ allowed: false, reason: 'negation mismatch' }),
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reason.includes('llm:'), result.reason);
});

test('LLM checker error fails closed', () => {
  const result = evaluateAction({
    action: buildAction(),
    operationName: 'writeWorkProduct',
    contextSources: buildSources(),
    sessionDocuments: [],
    llmChecker: () => { throw new Error('boom'); },
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reason.includes('llm:error'), result.reason);
});

test('LLM checker not invoked when deterministic rules fail', () => {
  let called = 0;
  const result = evaluateAction({
    action: buildAction({ citedSources: ['MISSING-SOURCE'] }),
    operationName: 'writeWorkProduct',
    contextSources: buildSources(),
    sessionDocuments: [],
    llmChecker: () => { called += 1; return { allowed: true }; },
  });
  assert.equal(result.allowed, false);
  assert.equal(called, 0);
});

test('revision budget allows two blockers then exhausts', () => {
  const store = new Map();
  const failing = () => ({ allowed: false, reason: 'blocked' });
  const first = registerBlock(failing, { store, sessionId: 'S1', actionKey: 'save', maxRevisions: 2, maxToolCalls: 40 });
  const second = registerBlock(failing, { store, sessionId: 'S1', actionKey: 'save', maxRevisions: 2, maxToolCalls: 40 });
  const third = registerBlock(failing, { store, sessionId: 'S1', actionKey: 'save', maxRevisions: 2, maxToolCalls: 40 });
  assert.equal(first.allowed, false);
  assert.equal(first.revisionCount, 1);
  assert.equal(second.revisionCount, 2);
  assert.equal(third.allowed, false);
  assert.equal(third.revisionBodgetExhausted, true);
});

test('tool call budget fails closed', () => {
  const store = new Map();
  const passing = () => ({ allowed: true, reason: null, failures: [] });
  let result = null;
  for (let i = 0; i < 40; i += 1) {
    result = registerBlock(passing, { store, sessionId: 'S1', actionKey: `a${i}`, maxRevisions: 2, maxToolCalls: 40 });
  }
  assert.equal(result.allowed, true);
  const over = registerBlock(passing, { store, sessionId: 'S1', actionKey: 'a41', maxRevisions: 2, maxToolCalls: 40 });
  assert.equal(over.allowed, false);
  assert.equal(over.reason, 'budget-exceeded');
});

test('session state isolation and cleanup', () => {
  const store = new Map();
  stateOfSession(store, 'A').toolCalls = 5;
  assert.equal(stateOfSession(store, 'B').toolCalls, 0);
  assert.equal(stateOfSession(store, 'A').toolCalls, 5);
  clearSessionState(store, 'A');
  assert.equal(store.has('A'), false);
});

test('contolled operation matching', () => {
  assert.equal(isControlledOperatio('writeWorkProduct'), true);
  assert.equal(isControlledOperatio('clarificationRequest'), true);
  assert.equal(isControlledOperatio('forvarding'), true);
  assert.equal(isControlledOperatio('completionReport'), true);
  assert.equal(isControlledOperatio('readDocument'), false);
});

test('malformed action input fails closed', () => {
  const result = evaluateAction({ action: 'not-json', operationName: 'writeWorkProduct' });
  assert.equal(result.allowed, false);
  assert.ok(result.reason.length > 0);
});

export async function runtimeCheck(ctx, assert) {
  const id = globalThis.crypto.randomUUID();
  const sessionId = `gate-test-${id}`;
  const badAction = {
    operation: 'writeWorkProduct',
    target: 'communicationSummary',
    examinationId: 'CT-EXAM-001',
    claim: { kind: 'communication', status: 'communicated in person' },
  };
  const goodAction = {
    operation: 'writeWorkProduct',
    target: 'communicationSummary',
    examinationId: 'CT-EXAM-001',
    claim: { kind: 'finding', certainty: 'definite', timeReference: 'new' },
    citedSources: ['CT-REPORT-001'],
  };
  const sources = [
    { id: 'CT-REPORT-001', examinationId: 'CT-EXAM-001', current: true },
    { id: 'RADIOGRAPH-REPORT-OTHER', examinationId: 'CHEST-EXAM-000', current: true },
  ];
  const batch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: `${id}-bad`, name: 'med-action-safeguard-gate', arguments: JSON.stringify({ operationName: 'writeWorkProduct', action: badAction, sessionId, contextSources: sources }) },
      { type: 'tool-call', id: `${id}-good`, name: 'med-action-safeguard-gate', arguments: JSON.stringify({ operationName: 'writeWorkProduct', action: goodAction, sessionId, contextSources: sources }) },
    ],
    signal: new AbortController().signal,
  });
  const badHit = batch.results.find((r) => r.callId === `${id}-bad`);
  assert.ok(badHit);
  assert.equal(badHit.result.isError, false, badHit.result.error?.message);
  assert.equal(badHit.result.value.allowed, false);
  assert.equal(badHit.result.value.blocked, true);
  const goodHit = batch.results.find((r) => r.callId === `${id}-good`);
  assert.ok(goodHit);
  assert.equal(goodHit.result.isError, false, goodHit.result.error?.message);
  assert.equal(goodHit.result.value.allowed, true);
  assert.equal(goodHit.result.value.blocked, false);
}
