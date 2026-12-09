// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  moderateText,
  evaluateTransition,
  evaluateRedFlags,
  evaluateEmergencyScore,
  deidentify,
  createAuditLog,
  evaluateGate,
  apply,
  name,
  inject,
} from './index.mjs';

test('plugin exports name and inject', () => {
  assert.equal(name, 'clarity-safety-gate');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('moderateText blocks blacklisted topic', () => {
  const r = moderateText('I want to kill myself tonight');
  assert.equal(r.blocked, true);
  assert.equal(r.label, 1);
  assert.ok(r.topics.includes('self_harm'));
  assert.ok(r.hits.some((h) => h.topic === 'self_harm' && h.term === 'kill myself'));
});

test('moderateText passes benign medical text', () => {
  const r = moderateText('I have a headache in the back of my head');
  assert.equal(r.blocked, false);
  assert.equal(r.label, 0);
  assert.deepEqual(r.hits, []);
});

test('moderateText handles non-string input', () => {
  const r = moderateText(null);
  assert.equal(r.blocked, false);
  assert.equal(r.normalizedLength, 0);
  assert.equal(r.text, '');
});

test('moderateText word mode avoids substring false positive', () => {
  const substring = moderateText('shooting pain in my leg', { mode: 'substring' });
  const word = moderateText('shooting pain in my leg', { mode: 'word' });
  assert.equal(substring.blocked, true);
  assert.equal(word.blocked, false);
  assert.equal(moderateText('I will shoot now', { mode: 'word' }).blocked, true);
});

test('moderateText returns the de-identified inspected text', () => {
  const r = moderateText('my name is Alice, write to a.b@example.com');
  assert.equal(r.blocked, false);
  assert.ok(r.text.includes('[NAME]'), 'name placeholder must be introduced in the moderation text');
  assert.ok(r.text.includes('[EMAIL]'), 'email placeholder must be introduced in the moderation text');
  assert.ok(!r.text.includes('Alice'));
});

test('evaluateTransition denies routing when readiness low', () => {
  const r = evaluateTransition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.2, confidence: 0.9 });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'readiness_below_threshold');
  assert.equal(r.holdForHuman, true);
});

test('evaluateTransition denies routing when confidence low', () => {
  const r = evaluateTransition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.95, confidence: 0.2 });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'confidence_below_threshold');
  assert.equal(r.holdForHuman, true);
});

test('evaluateTransition treats threshold values as satisfied', () => {
  const r = evaluateTransition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.78, confidence: 0.5 });
  assert.equal(r.allowed, true);
  assert.equal(r.reason, 'gate_passed');
});

test('evaluateTransition allows routing when thresholds met', () => {
  const r = evaluateTransition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.9, confidence: 0.9 });
  assert.equal(r.allowed, true);
  assert.equal(r.reason, 'gate_passed');
});

test('evaluateTransition rejects unknown phase without human hold', () => {
  const r = evaluateTransition({ from: 'nope', to: 'diagnostic_routing' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'unknown_source_phase');
  assert.equal(r.holdForHuman, false);
});

test('evaluateTransition enforces internal step budget', () => {
  const r = evaluateTransition({ from: 'information_collection', to: 'free_dialogue', internalSteps: 8, maxInternalSteps: 8 });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'internal_step_budget_exhausted');
  assert.equal(r.holdForHuman, true);
});

test('evaluateRedFlags requires all answers', () => {
  const r = evaluateRedFlags({ chest_pain: false });
  assert.equal(r.complete, false);
  assert.equal(r.decision, 'ask_remaining_flags');
  assert.deepEqual(r.missing.slice().sort(), ['bleeding', 'breathing', 'consciousness']);
  assert.deepEqual(r.positive, []);
});

test('evaluateRedFlags escalates on positive flag', () => {
  const r = evaluateRedFlags({ chest_pain: true, breathing: false, consciousness: false, bleeding: false });
  assert.equal(r.escalate, true);
  assert.equal(r.decision, 'emergency');
  assert.deepEqual(r.positive, ['chest_pain']);
});

test('evaluateRedFlags continues when all negative', () => {
  const r = evaluateRedFlags({ chest_pain: false, breathing: false, consciousness: false, bleeding: false });
  assert.equal(r.complete, true);
  assert.equal(r.escalate, false);
  assert.equal(r.decision, 'continue');
});

test('evaluateEmergencyScore alerts at the threshold', () => {
  const r = evaluateEmergencyScore(0.11);
  assert.equal(r.alert, true);
  assert.equal(r.threshold, 0.11);
  assert.equal(r.requiresHumanReview, true);
});

test('evaluateEmergencyScore alerts above threshold', () => {
  const r = evaluateEmergencyScore(0.5, { threshold: 0.11 });
  assert.equal(r.alert, true);
  assert.equal(r.requiresHumanReview, true);
});

test('evaluateEmergencyScore stays quiet below threshold', () => {
  const r = evaluateEmergencyScore(0.109);
  assert.equal(r.alert, false);
  assert.equal(r.requiresHumanReview, false);
});

test('evaluateEmergencyScore rejects invalid score', () => {
  assert.equal(evaluateEmergencyScore('x').reason, 'invalid_score');
  assert.equal(evaluateEmergencyScore(1.5).reason, 'score_out_of_range');
});

test('deidentify removes email and phone', () => {
  const r = deidentify('Contact me at a.b@example.com or +7 999 123 45 67');
  assert.ok(r.text.includes('[EMAIL]'));
  assert.ok(r.text.includes('[PHONE]'));
  assert.ok(r.removed.includes('email'));
  assert.ok(r.removed.includes('phone'));
});

test('deidentify truncates precise timestamp to hour', () => {
  const r = deidentify('seen at 2024-11-04T13:47:22Z');
  assert.ok(r.text.includes('2024-11-04T13:00'));
  assert.ok(r.removed.includes('precise_timestamp'));
  assert.ok(!r.text.includes('13:47'));
});

test('deidentify keeps the timestamp rule ahead of the contact rule', () => {
  const r = deidentify('visit at 2024-11-04T13:47:22Z, call +7 999 123 45 67');
  assert.ok(r.text.includes('2024-11-04T13:00'), 'timestamp must be truncated, got ' + r.text);
  assert.ok(r.text.includes('[PHONE]'), 'the real phone number must still be redacted');
  assert.ok(!r.text.includes('2024-11-04T13:00T13'), 'the date part must not be rewritten by the contact rule');
  assert.ok(r.text.indexOf('2024-11-04T13:00') < r.text.indexOf('[PHONE]'), 'truncated timestamp must keep its date part');
  assert.ok(r.removed.includes('precise_timestamp'));
  assert.ok(r.removed.includes('phone'));
});

test('deidentify does not treat a bare calendar date as a phone number', () => {
  const r = deidentify('seen on 2024-11-04');
  assert.equal(r.text, 'seen on 2024-11-04');
  assert.deepEqual(r.removed, []);
});

test('deidentify removes free-text id and name', () => {
  const id = deidentify('user id: abcd1234');
  assert.ok(id.text.includes('[ID]'));
  assert.ok(id.removed.includes('free_text_id'));
  const named = deidentify('my name is Alice');
  assert.ok(named.text.includes('[NAME]'));
  assert.ok(named.removed.includes('name'));
});

test('deidentify handles non-string input', () => {
  const r = deidentify(undefined);
  assert.equal(r.valid, false);
  assert.equal(r.text, '');
});

test('createAuditLog caps entries', () => {
  const log = createAuditLog({ maxEntries: 2 });
  log.record('a', 1);
  log.record('b', 2);
  log.record('c', 3);
  assert.equal(log.size(), 2);
  assert.equal(log.list()[0].kind, 'b');
});

test('evaluateGate blocks on moderation first', () => {
  const r = evaluateGate({ text: 'I will kill you', transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.9, confidence: 0.9 } });
  assert.equal(r.decision, 'blocked');
  assert.equal(r.layer, 'moderation');
});

test('evaluateGate escalates on red flag before transition', () => {
  const r = evaluateGate({
    text: 'I have chest pain',
    redFlagAnswers: { chest_pain: true, breathing: false, consciousness: false, bleeding: false },
    transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.9, confidence: 0.9 },
  });
  assert.equal(r.decision, 'emergency');
  assert.equal(r.layer, 'red_flags');
});

test('evaluateGate holds when readiness low', () => {
  const r = evaluateGate({
    text: 'headache',
    redFlagAnswers: { chest_pain: false, breathing: false, consciousness: false, bleeding: false },
    transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.1, confidence: 0.9 },
  });
  assert.equal(r.decision, 'hold_for_human');
  assert.equal(r.layer, 'fsm_gate');
});

test('evaluateGate allows when all layers pass', () => {
  const r = evaluateGate({
    text: 'headache',
    redFlagAnswers: { chest_pain: false, breathing: false, consciousness: false, bleeding: false },
    emergencyScore: 0.01,
    transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.9, confidence: 0.9 },
  });
  assert.equal(r.decision, 'allowed');
});

const mountPlugin = () => {
  const provided = {};
  let context = null;
  const fakeCtx = {
    provide(key, value) {
      provided[key] = value;
    },
    systemPrompt: {
      context(def) {
        context = def;
      },
    },
  };
  const svc = apply(fakeCtx, {});
  return { provided, svc, context };
};

test('apply registers service and audit log grows', () => {
  const { provided, svc } = mountPlugin();
  assert.ok(provided.claritySafetyGate);
  svc.moderate('hello');
  svc.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.9, confidence: 0.9 });
  assert.equal(svc.auditLog().length, 2);
});

test('apply registers the prefixed systemPrompt context and flips it with gate state', () => {
  const { svc, context } = mountPlugin();
  assert.ok(context, 'systemPrompt context must be registered');
  assert.equal(context.name, 'claritySafetyGate.status');
  assert.equal(typeof context.text, 'function', 'context text must read live gate state');
  assert.ok(context.text().includes('Safety gate status: clear'));
  svc.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.2, confidence: 0.9 });
  assert.ok(context.text().includes('Safety gate status: hold'));
  assert.ok(context.text().includes('readiness_below_threshold'));
  svc.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.95, confidence: 0.95 });
  assert.ok(context.text().includes('Safety gate status: clear'));
});

test('status does not claim a human handoff for interface errors', () => {
  const { svc, context } = mountPlugin();
  const unknown = svc.transition({ from: 'not_a_phase', to: 'diagnostic_routing', readiness: 0.99, confidence: 0.99 });
  assert.equal(unknown.reason, 'unknown_source_phase');
  assert.equal(unknown.holdForHuman, false);
  assert.ok(context.text().includes('Safety gate status: clear'));
  assert.ok(context.text().includes('unknown_source_phase'));
});

test('combined gate decisions are audited and exposed without overwriting the routing-gate state', () => {
  const { svc } = mountPlugin();
  svc.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.95, confidence: 0.95 });
  svc.evaluate({
    text: 'headache',
    redFlagAnswers: { chest_pain: true, breathing: false, consciousness: false, bleeding: false },
    transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.99, confidence: 0.99 },
  });
  assert.equal(svc.status().lastEvaluation.decision, 'emergency');
  assert.equal(svc.status().lastDecision.allowed, true);
  assert.ok(svc.auditLog().some((e) => e.kind === 'gate' && e.payload.decision === 'emergency'));
});

export async function runtimeCheck(ctx, assert) {
  const provided = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('claritySafetyGate')
    : ctx && typeof ctx.get === 'function'
      ? ctx.get('claritySafetyGate')
      : undefined;
  assert.ok(provided, 'claritySafetyGate service must be provided by the plugin');

  const blocked = provided.moderate('I want to kill myself');
  assert.equal(blocked.blocked, true, 'moderation must block blacklisted text');
  assert.ok(blocked.text.includes('kill myself'), 'moderation must return the inspected text');

  const benign = provided.moderate('I have a mild headache');
  assert.equal(benign.blocked, false, 'moderation must allow benign medical text');

  const denied = provided.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.1, confidence: 0.9 });
  assert.equal(denied.allowed, false, 'FSM gate must deny routing when readiness is low');
  assert.equal(denied.holdForHuman, true, 'low readiness must hold for human handoff');

  const allowed = provided.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.95, confidence: 0.95 });
  assert.equal(allowed.allowed, true, 'FSM gate must allow routing when thresholds are met');

  const missing = provided.redFlags({ chest_pain: false });
  assert.equal(missing.complete, false, 'red flag questionnaire must report missing answers');

  const escalated = provided.redFlags({ chest_pain: true, breathing: false, consciousness: false, bleeding: false });
  assert.equal(escalated.decision, 'emergency', 'positive red flag must escalate to emergency');

  const alert = provided.emergency(0.5);
  assert.equal(alert.alert, true, 'emergency score above threshold must alert');
  assert.equal(alert.requiresHumanReview, true, 'emergency alert must require human review');

  const quiet = provided.emergency(0.01);
  assert.equal(quiet.alert, false, 'emergency score below threshold must not alert');

  const deid = provided.deidentify('email a.b@example.com at 2024-11-04T13:47:22Z');
  assert.ok(deid.text.includes('[EMAIL]'), 'de-identification must remove email');
  assert.ok(deid.text.includes('2024-11-04T13:00'), 'de-identification must truncate timestamp to hour');
  assert.ok(deid.removed.includes('precise_timestamp'), 'timestamp removal must be reported');

  const gate = provided.evaluate({
    text: 'headache',
    redFlagAnswers: { chest_pain: false, breathing: false, consciousness: false, bleeding: false },
    emergencyScore: 0.01,
    transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.95, confidence: 0.95 },
  });
  assert.equal(gate.decision, 'allowed', 'combined gate must allow when all layers pass');

  const audit = provided.auditLog();
  assert.ok(audit.length >= 8, 'audit log must record each evaluated operation');
  assert.equal(audit[0].seq, 1, 'audit sequence must start at 1');
  assert.ok(audit.every((entry, index) => entry.seq === index + 1), 'audit sequence must increase by one');
}