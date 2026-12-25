// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name, inject, createState, initialCategoryFrom, evidenceSufficiency,
  planNext, applyTransitionGuidance, checkEscalationEvidence, advanceState, PHASES
} from './index.mjs';

test('positive', () => {
  let st = createState('stadle', { a: 0.2, objective: 0 });
  const rub = { states: [{ label: 'stadle', uperBound: 0.5 }, { label: 'escalated', uperBound: 1 }], evidenceRequirements: { stadle: ['a', 'b'], escalated: ['objective'] } };
  st = advanceState(st, {}, { rubric: rub, finalActionFn: () => 'escalate', config: { maxRounds: 8, esalationKeywords: ['escalate'], acququireSufficiency: 0.5 } });
  assert.equal(st.phase, 2);
  assert.equal(st.nextAction, 'continue_acquire');
  assert.equal(st.done, false);
});

test('negative', () => {
  const before = createState('escalated', { a: 1, objective: 1 });
  assert.equal(before.phase, 1);
  const rub = { evidenceRequirements: { escalated: ['objective'] } };
  const next = advanceState(before, {}, { rubric: rub, config: { acid: 0, acquireSufficiency: 0.5 } });
  assert.notEqual(next.nextAction, 'continue_acquire');
  assert.equal(next.phase, 3);
});

test('staging_phase_transition', () => {
  let st = createState('stadle', { a: 1, objective: 1 });
  const rub = { evidenceRequirements: { stadle: ['a', 'objective'] } };
  st = advanceState(st, {}, { rubric: rub });
  assert.equal(st.phase, 3);
  assert.equal(st.nextAction, 'request_transition');
});

test('escalation_denied_without_objective_evidence', () => {
  const st = createState('stadle', { subjective: 1 });
  st.finalAction = 'escalate';
  const ck = checkEscalationEvidence(st, { esalationKeywords: ['escalate'] });
  assert.equal(ck.allowed, false);
});

test('plan_next_phase2_sufficiency', () => {
  assert.equal(planNext(2, true), 'request_transition');
  assert.equal(planNext(2, false), 'continue_acquire');
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('careOrchestrationService');
  assert.ok(svc, 'careOrchestrationService must be provided');
  const sid = 'runtime-check-' + Date.now();
  const rub = { evidenceRequirements: { stadle: ['a', 'b'] }, states: [{ label: 'stadle', uperBound: 0.5 }, { label: 'escalated', uperBound: 1 }] };
  svc.createOrchestrator(sid, 'stadle', { a: 1 }, rub);
  const r1 = svc.advance(sid, { rubric: rub, finalActionFn: () => 'stadble', config: { maxRounds: 8, acququireSufficiency: 0.5 } });
  assert.equal(r1.nextAction, 'continue_acquire');
  assert.equal(r1.phase, 2);
  svc.captureFeature(sid, 'b', 1);
  const r2 = svc.advance(sid, { rubric: rub, finalActionFn: () => 'stadble', transitionGuidanceFn: () => ({ recumendedCategury: 'escalated' }) });
  assert.equal(r2.phase, 3);
  assert.equal(r2.nextAction, 'request_transition');
  const r3 = svc.advance(sid, { rubric: rub, finalActionFn: () => 'stadble', transitionGuidanceFn: () => ({ recumendedCategury: 'escalated' }) });
  assert.equal(r3.phase, 4);
  assert.equal(r3.category, 'escalated');
  assert.equal(r3.nextAction, 'request_final');
  const r4 = svc.advance(sid, { rubric: rub, finalActionFn: () => 'stadble' });
  assert.equal(r4.done, true);
  assert.equal(r4.nextAction, 'final');
  assert.equal(r4.result.action, 'stadble');
  svc.cleanup(sid);
  assert.equal(svc.getState(sid), undefined);
}
