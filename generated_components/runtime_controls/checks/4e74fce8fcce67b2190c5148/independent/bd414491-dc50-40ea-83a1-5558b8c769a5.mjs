export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = await ctx.reflect.get('blindFirstTriageControl');
  assert.ok(service && typeof service.submitCase === 'function', 'blindFirstTriageControl service must be mounted');
  assert.ok(typeof service.getReviewQueue === 'function', 'getReviewQueue missing');
  assert.ok(typeof service.getAutoConfirmed === 'function', 'getAutoConfirmed missing');
  assert.ok(typeof service.getCase === 'function', 'getCase missing');
  assert.ok(typeof service.getConfiguration === 'function', 'getConfiguration missing');

  const config = service.getConfiguration();
  assert.equal(typeof config.safetyThreshold, 'number', 'safetyThreshold must be numeric');
  assert.ok(config.safetyThreshold >= 0 && config.safetyThreshold <= 1, 'safetyThreshold must be within [0, 1]');
  assert.equal(typeof config.controlEnabled, 'boolean', 'controlEnabled must be boolean');

  const runId = globalThis.crypto.randomUUID();
  const threshold = config.safetyThreshold;
  const highConfidence = threshold < 1 ? threshold + (1 - threshold) / 2 : 1;
  let firstEvent = null;

  if (config.controlEnabled === true) {
    const noneId = runId + '-enabled-none';
    const noneOutcome = await submitSynthetic(service, noneId, {
      ensembleLabel: 'class_a',
      independent: 'class_a',
      confidence: 0.1,
      code: 'yes',
      rejected: false,
      conformalClasses: ['class_a'],
      labelSensitive: true
    });
    firstEvent = noneOutcome.fixture.event;
    assert.equal(noneOutcome.result.decision, 'auto_confirm', 'no escalation signal must auto-confirm');
    assert.deepEqual([...noneOutcome.result.reasons], [], 'no escalation reasons expected');
    assert.equal(noneOutcome.result.independentAssessment.topLabel, 'class_a', 'blind independent label preserved');
    assert.equal(noneOutcome.fixture.seenReviewInputs[0].ensemble.label, 'class_a', 'review must see ensemble label after blind');
    assert.ok(noneOutcome.fixture.order.indexOf('blind_end') < noneOutcome.fixture.order.indexOf('ensemble_label_read'), 'blind assessment must finish before ensemble label read');
    assert.ok(noneOutcome.fixture.order.indexOf('ensemble_label_read') < noneOutcome.fixture.order.indexOf('review_start'), 'ensemble label must be read before review');
    assert.equal(Object.keys(noneOutcome.fixture.seenInputs[0]).includes('ensembleLabel'), false, 'ensembleLabel must not be passed to blind assessment');
    assertQueueDelta(assert, noneOutcome, 'auto_confirm', 'enabled-none');
    assert.equal(containsCase(service.getAutoConfirmed(), noneId), true, 'auto-confirmed case must be queued');
    assert.equal(containsCase(service.getReviewQueue(), noneId), false, 'auto-confirmed case must not enter review queue');

    const rejectedId = runId + '-enabled-rejected';
    const rejectedOutcome = await submitSynthetic(service, rejectedId, {
      ensembleLabel: 'class_a',
      independent: 'class_a',
      confidence: 0.1,
      code: 'no',
      rejected: true,
      conformalClasses: ['class_a'],
      labelSensitive: true
    });
    assert.equal(rejectedOutcome.result.decision, 'human_review', 'explicit reject must escalate');
    assert.deepEqual([...rejectedOutcome.result.reasons], ['explicit_reject'], 'explicit reject reason');
    assertQueueDelta(assert, rejectedOutcome, 'human_review', 'enabled-rejected');
    assert.equal(containsCase(service.getReviewQueue(), rejectedId), true, 'rejected case must enter review queue');
    assert.equal(containsCase(service.getAutoConfirmed(), rejectedId), false, 'rejected case must not auto-confirm');

    if (threshold < 1) {
      const diffId = runId + '-enabled-diff';
      const diffOutcome = await submitSynthetic(service, diffId, {
        ensembleLabel: 'class_b',
        independent: 'class_a',
        confidence: highConfidence,
        code: 'yes',
        rejected: false,
        conformalClasses: ['class_a'],
        labelSensitive: true
      });
      assert.equal(diffOutcome.result.decision, 'human_review', 'high-confidence label disagreement must escalate');
      assert.deepEqual([...diffOutcome.result.reasons], ['label_disagreement_high_confidence'], 'label disagreement reason');
      assert.equal(diffOutcome.result.independentAssessment.topLabel, 'class_a', 'independent top label must not follow ensemble label');
      assertQueueDelta(assert, diffOutcome, 'human_review', 'enabled-diff');
    }

    const boundaryId = runId + '-enabled-boundary';
    const boundaryOutcome = await submitSynthetic(service, boundaryId, {
      ensembleLabel: 'class_b',
      independent: 'class_a',
      confidence: threshold,
      code: 'yes',
      rejected: false,
      conformalClasses: ['class_a'],
      labelSensitive: true
    });
    assert.equal(boundaryOutcome.result.decision, 'auto_confirm', 'confidence equal to threshold is not strictly greater');
    assert.deepEqual([...boundaryOutcome.result.reasons], [], 'threshold boundary must have no escalation');
    assertQueueDelta(assert, boundaryOutcome, 'auto_confirm', 'enabled-boundary');

    const multiId = runId + '-enabled-multi';
    const multiOutcome = await submitSynthetic(service, multiId, {
      ensembleLabel: 'class_a',
      independent: 'class_a',
      confidence: 0.1,
      code: 'yes',
      rejected: false,
      conformalClasses: ['class_a', 'class_b'],
      labelSensitive: true
    });
    assert.equal(multiOutcome.result.decision, 'human_review', 'multiple distinct conformal classes must escalate');
    assert.deepEqual([...multiOutcome.result.reasons], ['multiple_conformal_classes'], 'multi-conformal reason');
    assertQueueDelta(assert, multiOutcome, 'human_review', 'enabled-multi');

    const repeatedConformalId = runId + '-enabled-repeated';
    const repeatedConformalOutcome = await submitSynthetic(service, repeatedConformalId, {
      ensembleLabel: 'class_a',
      independent: 'class_a',
      confidence: 0.1,
      code: 'yes',
      rejected: false,
      conformalClasses: ['class_a', 'class_a'],
      labelSensitive: true
    });
    assert.equal(repeatedConformalOutcome.result.decision, 'auto_confirm', 'deduplicated conformal set of one class must not escalate');
    assert.deepEqual([...repeatedConformalOutcome.result.reasons], [], 'duplicate conformal entries must not count as multiple classes');
    assertQueueDelta(assert, repeatedConformalOutcome, 'auto_confirm', 'enabled-repeated');

    if (threshold < 1) {
      const allId = runId + '-enabled-all';
      const allOutcome = await submitSynthetic(service, allId, {
        ensembleLabel: 'class_a',
        independent: 'class_b',
        confidence: highConfidence,
        code: 'no',
        rejected: true,
        conformalClasses: ['class_a', 'class_b'],
        labelSensitive: true
      });
      assert.equal(allOutcome.result.decision, 'human_review', 'all triggers must escalate');
      assert.deepEqual([...allOutcome.result.reasons], ['explicit_reject', 'label_disagreement_high_confidence', 'multiple_conformal_classes'], 'all escalation reasons');
      assertQueueDelta(assert, allOutcome, 'human_review', 'enabled-all');
    }
  } else {
    const disabledId = runId + '-disabled';
    const disabledOutcome = await submitSynthetic(service, disabledId, {
      ensembleLabel: 'class_x',
      independent: 'class_a',
      confidence: highConfidence,
      code: 'no',
      rejected: true,
      conformalClasses: ['class_a', 'class_b'],
      labelSensitive: true
    });
    firstEvent = disabledOutcome.fixture.event;
    assert.equal(disabledOutcome.result.decision, 'auto_confirm', 'disabled control must auto-confirm even with escalation signals');
    assert.equal(disabledOutcome.result.independentAssessment.topLabel, 'class_x', 'disabled control exposes ensemble label to blind assessment');
    assert.equal(Object.keys(disabledOutcome.fixture.seenInputs[0]).includes('ensembleLabel'), true, 'disabled blind input must expose ensembleLabel');
    assert.ok(disabledOutcome.fixture.order.indexOf('ensemble_label_read') < disabledOutcome.fixture.order.indexOf('blind_start'), 'disabled control reads ensemble label before blind assessment');
    assertQueueDelta(assert, disabledOutcome, 'auto_confirm', 'disabled');
    assert.equal(containsCase(service.getReviewQueue(), disabledId), false, 'disabled control must not route to review queue');
    assert.equal(containsCase(service.getAutoConfirmed(), disabledId), true, 'disabled control must auto-confirm');
  }

  const duplicateOutcome = await submitSyntheticEvent(service, firstEvent);
  assert.equal(duplicateOutcome.result.decision, 'blocked', 'duplicate caseId must be blocked');
  assert.equal(duplicateOutcome.result.reason, 'duplicate_case_id', 'duplicate reason');
  assertQueueDelta(assert, duplicateOutcome, 'blocked', 'duplicate');

  const invalidReviewId = runId + '-invalid-review';
  const invalidReviewOutcome = await submitSynthetic(service, invalidReviewId, {
    ensembleLabel: 'class_a',
    independent: 'class_a',
    confidence: 0.1,
    code: 'maybe',
    rejected: false,
    conformalClasses: ['class_a'],
    labelSensitive: true
  });
  assert.equal(invalidReviewOutcome.result.decision, 'blocked', 'invalid review verdict must block');
  assert.equal(invalidReviewOutcome.result.reason, 'invalid_review_result', 'invalid review reason');
  assertQueueDelta(assert, invalidReviewOutcome, 'blocked', 'invalid-review');

  const missingLabelId = runId + '-missing-label';
  const missingLabelOutcome = await submitSynthetic(service, missingLabelId, {
    ensembleLabel: undefined,
    independent: 'class_a',
    confidence: 0.1,
    code: 'yes',
    rejected: false,
    conformalClasses: ['class_a'],
    labelSensitive: true
  });
  assert.equal(missingLabelOutcome.result.decision, 'blocked', 'missing ensemble label must block');
  assert.equal(missingLabelOutcome.result.reason, 'missing_ensemble_label', 'missing ensemble label reason');
  assertQueueDelta(assert, missingLabelOutcome, 'blocked', 'missing-label');

  const missingCriticId = runId + '-missing-critic';
  const beforeMissingCritic = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  const missingCriticResult = await service.submitCase({
    type: 'blind-first-triage/case',
    caseId: missingCriticId,
    subject: { kind: 'synthetic-subject', ref: missingCriticId },
    image: { kind: 'synthetic-image', ref: missingCriticId },
    ensembleLabel: 'class_a',
    ensembleOutput: { synthetic: true, forCase: missingCriticId },
    conformalClasses: ['class_a']
  });
  const afterMissingCritic = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  assert.equal(missingCriticResult.decision, 'blocked', 'missing critic must block');
  assert.equal(missingCriticResult.reason, 'missing_critic_dependency', 'missing critic reason');
  assert.equal(afterMissingCritic.review, beforeMissingCritic.review, 'missing critic must not enter review queue');
  assert.equal(afterMissingCritic.auto, beforeMissingCritic.auto, 'missing critic must not auto-confirm');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = await ctx.reflect.get('blindFirstTriageControl');
  assert.ok(service && typeof service.submitCase === 'function', 'blindFirstTriageControl service must be mounted in integration');
  const config = service.getConfiguration();
  assert.equal(typeof config.safetyThreshold, 'number', 'safetyThreshold must be numeric');
  assert.ok(config.safetyThreshold >= 0 && config.safetyThreshold <= 1, 'safetyThreshold must be within [0, 1]');
  assert.equal(typeof config.controlEnabled, 'boolean', 'controlEnabled must be boolean');

  const runId = globalThis.crypto.randomUUID();
  const threshold = config.safetyThreshold;
  const highConfidence = threshold < 1 ? threshold + (1 - threshold) / 2 : 1;
  let firstId = null;
  let firstDecision = null;

  if (config.controlEnabled === true) {
    const autoId = runId + '-int-auto';
    const autoOutcome = await submitSynthetic(service, autoId, {
      ensembleLabel: 'class_a',
      independent: 'class_a',
      confidence: 0.1,
      code: 'yes',
      rejected: false,
      conformalClasses: ['class_a'],
      labelSensitive: true
    });
    assert.equal(autoOutcome.result.decision, 'auto_confirm', 'integration no-signal case must auto-confirm');
    assert.deepEqual([...autoOutcome.result.reasons], [], 'integration no-signal reasons');
    assert.equal(Object.keys(autoOutcome.fixture.seenInputs[0]).includes('ensembleLabel'), false, 'integration blind input must omit ensemble label');
    assert.ok(autoOutcome.fixture.order.indexOf('blind_end') < autoOutcome.fixture.order.indexOf('ensemble_label_read'), 'integration blind must finish before label read');
    assertQueueDelta(assert, autoOutcome, 'auto_confirm', 'int-auto');
    firstId = autoId;
    firstDecision = 'auto_confirm';

    const reviewId = runId + '-int-review';
    const reviewOutcome = await submitSynthetic(service, reviewId, {
      ensembleLabel: 'class_a',
      independent: 'class_a',
      confidence: 0.1,
      code: 'no',
      rejected: true,
      conformalClasses: ['class_a'],
      labelSensitive: true
    });
    assert.equal(reviewOutcome.result.decision, 'human_review', 'integration rejected case must escalate');
    assert.deepEqual([...reviewOutcome.result.reasons], ['explicit_reject'], 'integration rejection reason');
    assertQueueDelta(assert, reviewOutcome, 'human_review', 'int-review');
    assert.equal(containsCase(service.getReviewQueue(), reviewId), true, 'integration rejected case must be in review queue');
    assert.equal(containsCase(service.getAutoConfirmed(), reviewId), false, 'integration rejected case must not auto-confirm');

    if (threshold < 1) {
      const diffId = runId + '-int-diff';
      const diffOutcome = await submitSynthetic(service, diffId, {
        ensembleLabel: 'class_b',
        independent: 'class_a',
        confidence: highConfidence,
        code: 'yes',
        rejected: false,
        conformalClasses: ['class_a'],
        labelSensitive: true
      });
      assert.equal(diffOutcome.result.decision, 'human_review', 'integration high-confidence disagreement must escalate');
      assert.deepEqual([...diffOutcome.result.reasons], ['label_disagreement_high_confidence'], 'integration disagreement reason');
      assertQueueDelta(assert, diffOutcome, 'human_review', 'int-diff');
    }
  } else {
    const disabledId = runId + '-int-disabled';
    const disabledOutcome = await submitSynthetic(service, disabledId, {
      ensembleLabel: 'class_x',
      independent: 'class_a',
      confidence: highConfidence,
      code: 'no',
      rejected: true,
      conformalClasses: ['class_a', 'class_b'],
      labelSensitive: true
    });
    assert.equal(disabledOutcome.result.decision, 'auto_confirm', 'integration disabled control auto-confirms');
    assert.equal(disabledOutcome.result.independentAssessment.topLabel, 'class_x', 'integration disabled control exposes label to blind');
    assert.ok(disabledOutcome.fixture.order.indexOf('ensemble_label_read') < disabledOutcome.fixture.order.indexOf('blind_start'), 'integration disabled label read ordering');
    assertQueueDelta(assert, disabledOutcome, 'auto_confirm', 'int-disabled');
    firstId = disabledId;
    firstDecision = 'auto_confirm';
  }

  const missingCriticId = runId + '-int-missing';
  const beforeMissingCritic = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  const missingCriticResult = await service.submitCase({
    type: 'blind-first-triage/case',
    caseId: missingCriticId,
    subject: { kind: 'synthetic-subject', ref: missingCriticId },
    image: { kind: 'synthetic-image', ref: missingCriticId },
    ensembleLabel: 'class_a',
    ensembleOutput: { synthetic: true, forCase: missingCriticId },
    conformalClasses: ['class_a']
  });
  const afterMissingCritic = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  assert.equal(missingCriticResult.decision, 'blocked', 'integration missing critic must block');
  assert.equal(missingCriticResult.reason, 'missing_critic_dependency', 'integration missing critic reason');
  assert.equal(afterMissingCritic.review, beforeMissingCritic.review, 'integration missing critic must not enter review queue');
  assert.equal(afterMissingCritic.auto, beforeMissingCritic.auto, 'integration missing critic must not auto-confirm');

  const reviewBeforeTask = service.getReviewQueue().length;
  const autoBeforeTask = service.getAutoConfirmed().length;

  const taskResult = await runTask({
    prompt: 'Perform one synthetic verification turn for the blind-first triage service.',
    responses: ['Synthetic completion acknowledgement for blind-first triage verification.']
  });
  assert.ok(taskResult, 'runTask must return a result');
  assert.ok(Array.isArray(taskResult.requests), 'runTask requests must be an array');
  assert.ok(taskResult.requests.length >= 1, 'runTask must issue at least one model request');
  assert.ok(Array.isArray(taskResult.events), 'runTask events must be an array');
  assert.ok(typeof taskResult.initialMessageId === 'string' && taskResult.initialMessageId.length > 0, 'runTask must expose initialMessageId');

  assert.equal(service.getReviewQueue().length, reviewBeforeTask, 'runTask must not alter synthetic review queue');
  assert.equal(service.getAutoConfirmed().length, autoBeforeTask, 'runTask must not alter auto-confirmed set');
  assert.equal(service.getCase(firstId)?.decision, firstDecision, 'first integration case result must persist');
  assert.ok(containsCase(service.getReviewQueue(), firstId) || containsCase(service.getAutoConfirmed(), firstId), 'first integration case must remain observable in its routed state');
}

function buildCaseEvent(caseId, plan = {}) {
  const order = [];
  const seenInputs = [];
  const seenReviewInputs = [];
  const event = {
    type: 'blind-first-triage/case',
    caseId,
    subject: { kind: 'synthetic-subject', ref: caseId },
    image: { kind: 'synthetic-image', ref: caseId },
    critic: {
      blind: async (input) => {
        seenInputs.push(input);
        order.push('blind_start');
        await Promise.resolve();
        const hasLabel = Object.keys(input).includes('ensembleLabel');
        order.push('blind_end');
        const top = plan.labelSensitive === true && hasLabel ? input.ensembleLabel : plan.independent;
        return { topLabel: top, confidence: plan.confidence };
      },
      review: async (reviewInput) => {
        seenReviewInputs.push(reviewInput);
        order.push('review_start');
        await Promise.resolve();
        order.push('review_end');
        return {
          code: plan.code === undefined ? 'yes' : plan.code,
          rejected: plan.rejected === true
        };
      }
    },
    get ensembleLabel() {
      order.push('ensemble_label_read');
      return plan.ensembleLabel;
    },
    get ensembleOutput() {
      order.push('ensemble_output_read');
      return { synthetic: true, forCase: caseId };
    },
    get conformalClasses() {
      order.push('conformal_read');
      return plan.conformalClasses;
    }
  };
  return { event, order, seenInputs, seenReviewInputs };
}

async function submitSynthetic(service, caseId, plan) {
  const fixture = buildCaseEvent(caseId, plan);
  const before = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  const result = await service.submitCase(fixture.event);
  const after = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  return { fixture, result, before, after };
}

async function submitSyntheticEvent(service, event) {
  const before = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  const result = await service.submitCase(event);
  const after = {
    review: service.getReviewQueue().length,
    auto: service.getAutoConfirmed().length
  };
  return { result, before, after };
}

function containsCase(items, caseId) {
  return items.some((entry) => entry && entry.caseId === caseId);
}

function assertQueueDelta(assert, outcome, expectedDecision, label) {
  if (expectedDecision === 'human_review') {
    assert.equal(outcome.after.review, outcome.before.review + 1, label + ': review queue must gain one case');
    assert.equal(outcome.after.auto, outcome.before.auto, label + ': auto-confirmed set must remain unchanged');
  } else if (expectedDecision === 'auto_confirm') {
    assert.equal(outcome.after.auto, outcome.before.auto + 1, label + ': auto-confirmed set must gain one case');
    assert.equal(outcome.after.review, outcome.before.review, label + ': review queue must remain unchanged');
  } else {
    assert.equal(outcome.after.review, outcome.before.review, label + ': review queue must remain unchanged');
    assert.equal(outcome.after.auto, outcome.before.auto, label + ': auto-confirmed set must remain unchanged');
  }
}
