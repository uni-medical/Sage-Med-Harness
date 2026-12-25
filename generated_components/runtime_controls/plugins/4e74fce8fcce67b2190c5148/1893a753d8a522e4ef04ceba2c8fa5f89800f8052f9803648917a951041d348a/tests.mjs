// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTriageOptions, evaluateEscalation, createTriageController } from './index.mjs';

function makeCase({ id, ensembleLabel = 'class_a', independent = 'class_a', confidence = 0.9, code = 'yes', rejected = false, conformal = ['class_a'], labelSensitive = false }) {
  const order = [];
  const seenInputs = [];
  const event = {
    type: 'blind-first-triage/case',
    caseId: id,
    subject: { kind: 'synthetic-subject' },
    image: { kind: 'synthetic-image' },
    conformalClasses: conformal,
    critic: {
      blind: async (input) => {
        seenInputs.push(input);
        order.push('blind_start');
        await Promise.resolve();
        const hasLabel = Object.keys(input).includes('ensembleLabel');
        const top = labelSensitive && hasLabel ? input.ensembleLabel : independent;
        order.push('blind_end');
        return { topLabel: top, confidence };
      },
      review: async () => {
        order.push('review');
        return { code, rejected };
      }
    },
    get ensembleLabel() {
      order.push('ensemble_label_read');
      return ensembleLabel;
    },
    get ensembleOutput() {
      return { synthetic: true, forCase: id };
    }
  };
  return { event, order, seenInputs };
}

test('positive', async () => {
  const controller = createTriageController({ safetyThreshold: 0.6 });
  const fixture = makeCase({ id: 'unit-positive-1', ensembleLabel: 'class_b', independent: 'class_a', confidence: 0.8, code: 'yes', rejected: false, conformal: ['class_a'], labelSensitive: true });
  const result = await controller.submitCase(fixture.event);
  assert.equal(result.decision, 'human_review');
  assert.equal(result.independentAssessment.topLabel, 'class_a');
  assert.deepEqual([...result.reasons], ['label_disagreement_high_confidence']);
  assert.ok(fixture.order.indexOf('blind_end') < fixture.order.indexOf('ensemble_label_read'), 'blind assessment must finish before ensemble label is read');
  assert.equal(Object.keys(fixture.seenInputs[0]).includes('ensembleLabel'), false, 'blind input must not contain ensemble label');
  assert.equal(controller.getReviewQueue().filter((item) => item.caseId === 'unit-positive-1').length, 1);
  assert.equal(controller.getAutoConfirmed().filter((item) => item.caseId === 'unit-positive-1').length, 0);
});

test('negative', async () => {
  const controller = createTriageController({ safetyThreshold: 0.6, controlEnabled: false });
  const fixture = makeCase({ id: 'unit-negative-1', ensembleLabel: 'class_x', independent: 'class_a', confidence: 0.9, code: 'no', rejected: true, conformal: ['class_a', 'class_b'], labelSensitive: true });
  const result = await controller.submitCase(fixture.event);
  assert.equal(result.decision, 'auto_confirm');
  assert.equal(result.independentAssessment.topLabel, 'class_x');
  assert.ok(fixture.order.indexOf('ensemble_label_read') < fixture.order.indexOf('blind_start'), 'disabled control must expose ensemble label before blind assessment');
  assert.equal(Object.keys(fixture.seenInputs[0]).includes('ensembleLabel'), true);
  assert.equal(controller.getReviewQueue().filter((item) => item.caseId === 'unit-negative-1').length, 0);
  assert.equal(controller.getAutoConfirmed().filter((item) => item.caseId === 'unit-negative-1').length, 1);
});

test('escalation conditions individually and threshold boundary', async () => {
  const controller = createTriageController({ safetyThreshold: 0.6 });
  const cases = [
    { id: 'rejected-only', options: { ensembleLabel: 'class_a', independent: 'class_a', confidence: 0.1, code: 'no', rejected: true, conformal: ['class_a'] }, decision: 'human_review', reasons: ['explicit_reject'] },
    { id: 'different-label-only', options: { ensembleLabel: 'class_b', independent: 'class_a', confidence: 0.7, code: 'yes', rejected: false, conformal: ['class_a'] }, decision: 'human_review', reasons: ['label_disagreement_high_confidence'] },
    { id: 'threshold-boundary', options: { ensembleLabel: 'class_b', independent: 'class_a', confidence: 0.6, code: 'yes', rejected: false, conformal: ['class_a'] }, decision: 'auto_confirm', reasons: [] },
    { id: 'multi-conformal', options: { ensembleLabel: 'class_a', independent: 'class_a', confidence: 0.1, code: 'yes', rejected: false, conformal: ['class_a', 'class_b'] }, decision: 'human_review', reasons: ['multiple_conformal_classes'] },
    { id: 'repeated-class', options: { ensembleLabel: 'class_a', independent: 'class_a', confidence: 0.1, code: 'yes', rejected: false, conformal: ['class_a', 'class_a'] }, decision: 'auto_confirm', reasons: [] },
    { id: 'none', options: { ensembleLabel: 'class_a', independent: 'class_a', confidence: 0.1, code: 'yes', rejected: false, conformal: ['class_a'] }, decision: 'auto_confirm', reasons: [] },
    { id: 'all-three', options: { ensembleLabel: 'class_a', independent: 'class_b', confidence: 0.9, code: 'no', rejected: true, conformal: ['class_a', 'class_b'] }, decision: 'human_review', reasons: ['explicit_reject', 'label_disagreement_high_confidence', 'multiple_conformal_classes'] }
  ];
  for (const item of cases) {
    const fixture = makeCase({ id: item.id, ...item.options });
    const result = await controller.submitCase(fixture.event);
    assert.equal(result.decision, item.decision, item.id);
    assert.deepEqual([...result.reasons], item.reasons, item.id);
  }
});

test('config defaults, explicit overrides, and invalid values', () => {
  const defaults = resolveTriageOptions();
  assert.equal(defaults.safetyThreshold, 0.6);
  assert.equal(defaults.controlEnabled, true);
  const custom = resolveTriageOptions({ safetyThreshold: 0.75, controlEnabled: false });
  assert.equal(custom.safetyThreshold, 0.75);
  assert.equal(custom.controlEnabled, false);
  assert.throws(() => resolveTriageOptions({ safetyThreshold: -0.1 }), /safetyThreshold/);
  assert.throws(() => resolveTriageOptions({ controlEnabled: 'yes' }), /controlEnabled/);
});

test('evaluateEscalation direct boundaries and invalid types', () => {
  const base = {
    independentAssessment: { topLabel: 'class_a', confidence: 0.61 },
    ensembleLabel: 'class_b',
    conformalClasses: ['class_a', 'class_b'],
    review: { rejected: true },
    safetyThreshold: 0.6
  };
  assert.deepEqual([...evaluateEscalation(base)], ['explicit_reject', 'label_disagreement_high_confidence', 'multiple_conformal_classes']);
  assert.deepEqual([...evaluateEscalation({ ...base, independentAssessment: { topLabel: 'class_a', confidence: 0.6 }, conformalClasses: ['class_a'], review: { rejected: false } })], []);
  assert.throws(() => evaluateEscalation({ ...base, conformalClasses: 'class_a' }), /conformalClasses/);
  assert.throws(() => evaluateEscalation({ ...base, safetyThreshold: 2 }), /safetyThreshold/);
});

test('missing or invalid dependencies block without auto-confirmation', async () => {
  const controller = createTriageController();
  const noCritic = { caseId: 'unit-missing-1', subject: { synthetic: true }, image: { synthetic: true }, ensembleLabel: 'class_a', ensembleOutput: { synthetic: true }, conformalClasses: ['class_a'] };
  const r1 = await controller.submitCase(noCritic);
  assert.equal(r1.decision, 'blocked');
  assert.equal(r1.reason, 'missing_critic_dependency');
  assert.equal(controller.getAutoConfirmed().length, 0);
  const invalidAssessment = makeCase({ id: 'unit-invalid-assessment' });
  invalidAssessment.event.critic.blind = async () => ({ topLabel: 'class_a', confidence: 1.5 });
  const r2 = await controller.submitCase(invalidAssessment.event);
  assert.equal(r2.decision, 'blocked');
  assert.equal(r2.reason, 'invalid_independent_assessment');
  assert.equal(controller.getAutoConfirmed().length, 0);
  const invalidReview = makeCase({ id: 'unit-invalid-review' });
  invalidReview.event.critic.review = async () => ({ code: 'maybe', rejected: false });
  const r3 = await controller.submitCase(invalidReview.event);
  assert.equal(r3.decision, 'blocked');
  assert.equal(r3.reason, 'invalid_review_result');
  assert.equal(controller.getAutoConfirmed().length, 0);
  const valid = makeCase({ id: 'unit-valid' });
  const r4 = await controller.submitCase(valid.event);
  assert.equal(r4.decision, 'auto_confirm');
  const r5 = await controller.submitCase(valid.event);
  assert.equal(r5.decision, 'blocked');
  assert.equal(r5.reason, 'duplicate_case_id');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect?.get?.('blindFirstTriageControl') ?? ctx.blindFirstTriageControl;
  assert.ok(service, 'blindFirstTriageControl service is not mounted');
  const cfg = service.getConfiguration();
  assert.equal(typeof cfg.safetyThreshold, 'number', 'safetyThreshold must be numeric');
  assert.ok(cfg.safetyThreshold >= 0 && cfg.safetyThreshold <= 1, 'safetyThreshold must be in [0, 1]');
  assert.equal(cfg.controlEnabled, true, 'blind-first control must be enabled for runtime check');
  const queueHas = (items, id) => items.some((item) => item && item.caseId === id);
  const run = async (plan) => {
    const caseId = globalThis.crypto.randomUUID();
    const order = [];
    const seenInputs = [];
    const event = {
      type: 'blind-first-triage/case',
      caseId,
      subject: { kind: 'synthetic-subject', ref: caseId },
      image: { kind: 'synthetic-image', ref: caseId },
      conformalClasses: plan.conformalClasses,
      critic: {
        blind: async (input) => {
          seenInputs.push(input);
          order.push('blind_start');
          await Promise.resolve();
          order.push('blind_end');
          return { topLabel: plan.independentLabel, confidence: plan.confidence };
        },
        review: async () => {
          order.push('review');
          return { code: plan.code, rejected: plan.rejected };
        }
      },
      get ensembleLabel() {
        order.push('ensemble_label_read');
        return plan.ensembleLabel;
      },
      get ensembleOutput() {
        return { synthetic: true, forCase: caseId };
      }
    };
    const result = await service.submitCase(event);
    return { result, order, seenInputs, caseId };
  };

  const rejectedOnly = await run({ ensembleLabel: 'class_a', independentLabel: 'class_a', confidence: 0.1, code: 'no', rejected: true, conformalClasses: ['class_a'] });
  assert.equal(rejectedOnly.result.decision, 'human_review');
  assert.deepEqual([...rejectedOnly.result.reasons], ['explicit_reject']);
  assert.ok(rejectedOnly.order.indexOf('blind_end') < rejectedOnly.order.indexOf('ensemble_label_read'), 'ensemble label was read before blind assessment finished');
  assert.equal(Object.keys(rejectedOnly.seenInputs[0]).includes('ensembleLabel'), false, 'ensemble label leaked into blind assessment input');
  assert.ok(queueHas(service.getReviewQueue(), rejectedOnly.caseId), 'rejected case must enter synthetic human review queue');
  assert.equal(queueHas(service.getAutoConfirmed(), rejectedOnly.caseId), false, 'rejected case must not be auto-confirmed');

  const multiConformal = await run({ ensembleLabel: 'class_a', independentLabel: 'class_a', confidence: 0.1, code: 'yes', rejected: false, conformalClasses: ['class_a', 'class_b'] });
  assert.equal(multiConformal.result.decision, 'human_review');
  assert.deepEqual([...multiConformal.result.reasons], ['multiple_conformal_classes']);
  assert.ok(queueHas(service.getReviewQueue(), multiConformal.caseId), 'multi-class conformal case must enter synthetic human review queue');

  if (cfg.safetyThreshold < 1) {
    const differentLabel = await run({ ensembleLabel: 'class_b', independentLabel: 'class_a', confidence: 1, code: 'yes', rejected: false, conformalClasses: ['class_a'] });
    assert.equal(differentLabel.result.decision, 'human_review');
    assert.deepEqual([...differentLabel.result.reasons], ['label_disagreement_high_confidence']);
    assert.ok(queueHas(service.getReviewQueue(), differentLabel.caseId), 'high-confidence disagreement case must enter synthetic human review queue');
  }

  const none = await run({ ensembleLabel: 'class_a', independentLabel: 'class_a', confidence: 0.1, code: 'yes', rejected: false, conformalClasses: ['class_a'] });
  assert.equal(none.result.decision, 'auto_confirm');
  assert.deepEqual([...none.result.reasons], []);
  assert.equal(queueHas(service.getReviewQueue(), none.caseId), false, 'auto-confirmed case must not enter review queue');
  assert.ok(queueHas(service.getAutoConfirmed(), none.caseId), 'non-escalated case must be auto-confirmed');
}
