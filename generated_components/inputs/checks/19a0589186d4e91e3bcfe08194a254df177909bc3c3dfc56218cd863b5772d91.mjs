export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const SERVICE_NAME = 'earlyStopOnSuccessController';
  const TRANSITION_EVENT = 'earlyStopOnSuccess/training-transition';
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, SERVICE_NAME + ' service must be mounted');

  const requiredMethods = ['startTrial', 'reportValidation', 'reportTrialResult', 'queueNextRun', 'setEnabled', 'isEnabled', 'getVariantState'];
  for (const methodName of requiredMethods) {
    assert.equal(typeof service[methodName], 'function', methodName + ' must be a function');
  }

  const tag = globalThis.crypto.randomUUID();
  const events = [];
  const off = ctx.on(TRANSITION_EVENT, (payload) => { events.push(payload); }, { global: true });
  const originalEnabled = service.isEnabled();
  const transitionsFor = (variantId) => events.filter((item) => item && item.variantId === variantId);

  try {
    let out = service.setEnabled(true);
    assert.equal(out.accepted, true, out.reason);

    const runA = 'run-success-' + tag;
    out = service.queueNextRun(runA);
    assert.equal(out.accepted, true, out.reason);

    const vSuccess = 'variant-success-' + tag;
    const sSuccess1 = 'session-success-1-' + tag;
    out = service.startTrial({ variantId: vSuccess, trialSessionId: sSuccess1 });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'next');
    assert.equal(out.trialNumber, 1);
    assert.equal(out.remaining, 1);

    out = service.reportTrialResult({ variantId: vSuccess, trialSessionId: sSuccess1, success: true });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'cancel');
    assert.equal(out.status, 'stopped');
    assert.equal(out.remaining, 0);
    assert.ok(out.transition);
    assert.equal(out.transition.type, 'training-transition');
    assert.equal(out.transition.variantId, vSuccess);
    assert.equal(out.transition.trialSessionId, sSuccess1);
    assert.equal(out.transition.reason, 'early-stop-on-success');
    assert.equal(out.transition.nextRunId, runA);

    await Promise.resolve();
    let variantEvents = transitionsFor(vSuccess);
    assert.equal(variantEvents.length, 1);
    assert.equal(variantEvents[0].nextRunId, runA);
    assert.equal(variantEvents[0].reason, 'early-stop-on-success');

    out = service.startTrial({ variantId: vSuccess, trialSessionId: 'session-success-2-' + tag });
    assert.equal(out.accepted, false);
    assert.equal(out.schedule, 'cancel');
    let variantState = service.getVariantState(vSuccess);
    assert.ok(variantState);
    assert.equal(variantState.used, 1);
    assert.equal(variantState.status, 'stopped');

    const vFail = 'variant-fail-' + tag;
    const sFail1 = 'session-fail-1-' + tag;
    out = service.startTrial({ variantId: vFail, trialSessionId: sFail1 });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'next');
    out = service.reportTrialResult({ variantId: vFail, trialSessionId: sFail1, success: false });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'next');
    assert.equal(out.reason, 'trial-failed-next-trial');
    assert.equal(out.status, 'active');
    assert.equal(out.remaining, 1);
    assert.equal(out.transition, null);
    await Promise.resolve();
    assert.equal(transitionsFor(vFail).length, 0);

    const sFail2 = 'session-fail-2-' + tag;
    out = service.startTrial({ variantId: vFail, trialSessionId: sFail2 });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.trialNumber, 2);
    assert.equal(out.remaining, 0);
    out = service.reportTrialResult({ variantId: vFail, trialSessionId: sFail2, success: false });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'cancel');
    assert.equal(out.status, 'exhausted');
    assert.equal(out.remaining, 0);
    out = service.startTrial({ variantId: vFail, trialSessionId: 'session-fail-3-' + tag });
    assert.equal(out.accepted, false);
    assert.equal(out.schedule, 'cancel');
    variantState = service.getVariantState(vFail);
    assert.ok(variantState);
    assert.equal(variantState.used, 2);
    assert.equal(variantState.status, 'exhausted');

    out = service.setEnabled(false);
    assert.equal(out.accepted, true, out.reason);
    assert.equal(service.isEnabled(), false);

    const heldRun = 'run-held-' + tag;
    out = service.queueNextRun(heldRun);
    assert.equal(out.accepted, true, out.reason);

    const vDisabled = 'variant-disabled-' + tag;
    const sDis1 = 'session-disabled-1-' + tag;
    out = service.startTrial({ variantId: vDisabled, trialSessionId: sDis1 });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'next');
    out = service.reportTrialResult({ variantId: vDisabled, trialSessionId: sDis1, success: true });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'next');
    assert.equal(out.reason, 'success-but-disabled');
    assert.equal(out.status, 'active');
    assert.equal(out.remaining, 1);
    assert.equal(out.transition, null);
    await Promise.resolve();
    assert.equal(transitionsFor(vDisabled).length, 0);

    const sDis2 = 'session-disabled-2-' + tag;
    out = service.startTrial({ variantId: vDisabled, trialSessionId: sDis2 });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.trialNumber, 2);
    out = service.reportTrialResult({ variantId: vDisabled, trialSessionId: sDis2, success: false });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'cancel');
    assert.equal(out.status, 'exhausted');
    out = service.startTrial({ variantId: vDisabled, trialSessionId: 'session-disabled-3-' + tag });
    assert.equal(out.accepted, false);
    assert.equal(out.schedule, 'cancel');

    out = service.setEnabled(true);
    assert.equal(out.accepted, true, out.reason);
    const vCleanup = 'variant-cleanup-' + tag;
    const sCleanup = 'session-cleanup-' + tag;
    out = service.startTrial({ variantId: vCleanup, trialSessionId: sCleanup });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'next');
    out = service.reportTrialResult({ variantId: vCleanup, trialSessionId: sCleanup, success: true });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'cancel');
    assert.ok(out.transition);
    assert.equal(out.transition.nextRunId, heldRun);

    out = service.startTrial({ variantId: '', trialSessionId: 'session-invalid-' + tag });
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'invalid-variant-id');
    out = service.startTrial({ variantId: 'variant-invalid-' + tag, trialSessionId: '' });
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'invalid-trial-session-id');
    out = service.reportValidation({ variantId: vSuccess, trialSessionId: sSuccess1, success: 'yes' });
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'invalid-validation-outcome');
    out = service.setEnabled('yes');
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'invalid-early-stop-enabled');
    out = service.queueNextRun('');
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'invalid-run-id');
    out = service.reportValidation({ variantId: 'unknown-' + tag, trialSessionId: 'unknown-session-' + tag, success: true });
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'unknown-variant');

    const vActive = 'variant-active-' + tag;
    const sShared = 'session-shared-' + tag;
    out = service.startTrial({ variantId: vActive, trialSessionId: sShared });
    assert.equal(out.accepted, true, out.reason);
    out = service.startTrial({ variantId: 'variant-other-' + tag, trialSessionId: sShared });
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'trial-session-already-active');
    assert.equal(out.schedule, 'cancel');
    out = service.reportTrialResult({ variantId: vActive, trialSessionId: sShared, success: false });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'next');
    const sShared2 = sShared + '-2';
    out = service.startTrial({ variantId: vActive, trialSessionId: sShared2 });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.trialNumber, 2);
    out = service.reportTrialResult({ variantId: vActive, trialSessionId: sShared2, success: false });
    assert.equal(out.accepted, true, out.reason);
    assert.equal(out.schedule, 'cancel');
    assert.equal(out.status, 'exhausted');
  } finally {
    service.setEnabled(originalEnabled);
    if (typeof off === 'function') off();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const SERVICE_NAME = 'earlyStopOnSuccessController';
  const TRANSITION_EVENT = 'earlyStopOnSuccess/training-transition';
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, SERVICE_NAME + ' service must be mounted');
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const tag = globalThis.crypto.randomUUID();
  const events = [];
  const off = ctx.on(TRANSITION_EVENT, (payload) => { events.push(payload); }, { global: true });
  const originalEnabled = service.isEnabled();
  const transitionsFor = (variantId) => events.filter((item) => item && item.variantId === variantId);

  try {
    let out = service.setEnabled(true);
    assert.equal(out.accepted, true, out.reason);

    const nextRun = 'next-run-' + tag;
    out = service.queueNextRun(nextRun);
    assert.equal(out.accepted, true, out.reason);

    const vSuccess = 'int-success-' + tag;
    let startedSuccess = null;
    let validationSuccess = null;
    let usedSession = null;
    const runSuccess = await runTask({
      prompt: 'Synthetic training trial: complete the harmless turn and finish.',
      responses: ['Synthetic training trial completed.'],
      before: (agent) => {
        usedSession = agent && agent.id;
        assert.ok(typeof usedSession === 'string' && usedSession.length > 0, 'agent id must be available');
        startedSuccess = service.startTrial({ variantId: vSuccess, trialSessionId: usedSession });
      },
      after: (agent) => {
        validationSuccess = service.reportValidation({ variantId: vSuccess, trialSessionId: agent.id, success: true });
      }
    });
    assert.ok(runSuccess && Array.isArray(runSuccess.requests));
    assert.ok(runSuccess.requests.length >= 1);
    assert.ok(startedSuccess);
    assert.equal(startedSuccess.accepted, true, startedSuccess.reason);
    assert.equal(startedSuccess.schedule, 'next');
    assert.equal(startedSuccess.trialNumber, 1);
    assert.ok(validationSuccess);
    assert.equal(validationSuccess.accepted, true, validationSuccess.reason);
    assert.equal(validationSuccess.schedule, 'cancel');
    assert.equal(validationSuccess.status, 'stopped');
    assert.equal(validationSuccess.remaining, 0);
    assert.ok(validationSuccess.transition);
    assert.equal(validationSuccess.transition.type, 'training-transition');
    assert.equal(validationSuccess.transition.variantId, vSuccess);
    assert.equal(validationSuccess.transition.trialSessionId, usedSession);
    assert.equal(validationSuccess.transition.reason, 'early-stop-on-success');
    assert.equal(validationSuccess.transition.nextRunId, nextRun);
    await Promise.resolve();
    let variantEvents = transitionsFor(vSuccess);
    assert.equal(variantEvents.length, 1);
    assert.equal(variantEvents[0].nextRunId, nextRun);
    let retry = service.startTrial({ variantId: vSuccess, trialSessionId: 'retry-' + tag });
    assert.equal(retry.accepted, false);
    assert.equal(retry.schedule, 'cancel');
    let variantState = service.getVariantState(vSuccess);
    assert.ok(variantState);
    assert.equal(variantState.used, 1);
    assert.equal(variantState.status, 'stopped');

    const vFail = 'int-fail-' + tag;
    let startedFail1 = null;
    let validationFail1 = null;
    await runTask({
      prompt: 'Synthetic training trial for a failed validation, attempt one.',
      responses: ['Synthetic failed-validation trial one completed.'],
      before: (agent) => {
        startedFail1 = service.startTrial({ variantId: vFail, trialSessionId: agent.id });
      },
      after: (agent) => {
        validationFail1 = service.reportValidation({ variantId: vFail, trialSessionId: agent.id, success: false });
      }
    });
    assert.ok(startedFail1);
    assert.equal(startedFail1.accepted, true, startedFail1.reason);
    assert.equal(startedFail1.trialNumber, 1);
    assert.ok(validationFail1);
    assert.equal(validationFail1.accepted, true, validationFail1.reason);
    assert.equal(validationFail1.schedule, 'next');
    assert.equal(validationFail1.reason, 'trial-failed-next-trial');
    assert.equal(validationFail1.status, 'active');
    assert.equal(validationFail1.remaining, 1);
    assert.equal(validationFail1.transition, null);
    await Promise.resolve();
    assert.equal(transitionsFor(vFail).length, 0);

    let startedFail2 = null;
    let validationFail2 = null;
    await runTask({
      prompt: 'Synthetic training trial for a failed validation, attempt two.',
      responses: ['Synthetic failed-validation trial two completed.'],
      before: (agent) => {
        startedFail2 = service.startTrial({ variantId: vFail, trialSessionId: agent.id });
      },
      after: (agent) => {
        validationFail2 = service.reportValidation({ variantId: vFail, trialSessionId: agent.id, success: false });
      }
    });
    assert.ok(startedFail2);
    assert.equal(startedFail2.accepted, true, startedFail2.reason);
    assert.equal(startedFail2.trialNumber, 2);
    assert.ok(validationFail2);
    assert.equal(validationFail2.accepted, true, validationFail2.reason);
    assert.equal(validationFail2.schedule, 'cancel');
    assert.equal(validationFail2.reason, 'trial-limit-reached');
    assert.equal(validationFail2.status, 'exhausted');
    assert.equal(validationFail2.remaining, 0);
    assert.equal(validationFail2.transition, null);
    const thirdFail = service.startTrial({ variantId: vFail, trialSessionId: 'third-fail-' + tag });
    assert.equal(thirdFail.accepted, false);
    assert.equal(thirdFail.schedule, 'cancel');

    out = service.setEnabled(false);
    assert.equal(out.accepted, true, out.reason);
    const heldRun = 'held-run-' + tag;
    out = service.queueNextRun(heldRun);
    assert.equal(out.accepted, true, out.reason);

    const vDisabled = 'int-disabled-' + tag;
    let startedDis1 = null;
    let validationDis1 = null;
    await runTask({
      prompt: 'Synthetic disabled-control trial one.',
      responses: ['Synthetic disabled trial one completed.'],
      before: (agent) => {
        startedDis1 = service.startTrial({ variantId: vDisabled, trialSessionId: agent.id });
      },
      after: (agent) => {
        validationDis1 = service.reportValidation({ variantId: vDisabled, trialSessionId: agent.id, success: true });
      }
    });
    assert.ok(startedDis1);
    assert.equal(startedDis1.accepted, true, startedDis1.reason);
    assert.ok(validationDis1);
    assert.equal(validationDis1.accepted, true, validationDis1.reason);
    assert.equal(validationDis1.schedule, 'next');
    assert.equal(validationDis1.reason, 'success-but-disabled');
    assert.equal(validationDis1.status, 'active');
    assert.equal(validationDis1.remaining, 1);
    assert.equal(validationDis1.transition, null);
    await Promise.resolve();
    assert.equal(transitionsFor(vDisabled).length, 0);

    let startedDis2 = null;
    let validationDis2 = null;
    await runTask({
      prompt: 'Synthetic disabled-control trial two.',
      responses: ['Synthetic disabled trial two completed.'],
      before: (agent) => {
        startedDis2 = service.startTrial({ variantId: vDisabled, trialSessionId: agent.id });
      },
      after: (agent) => {
        validationDis2 = service.reportValidation({ variantId: vDisabled, trialSessionId: agent.id, success: false });
      }
    });
    assert.ok(startedDis2);
    assert.equal(startedDis2.accepted, true, startedDis2.reason);
    assert.equal(startedDis2.trialNumber, 2);
    assert.ok(validationDis2);
    assert.equal(validationDis2.accepted, true, validationDis2.reason);
    assert.equal(validationDis2.schedule, 'cancel');
    assert.equal(validationDis2.status, 'exhausted');
    assert.equal(validationDis2.transition, null);

    out = service.setEnabled(true);
    assert.equal(out.accepted, true, out.reason);
    const vCleanup = 'int-cleanup-' + tag;
    let startedCleanup = null;
    let validationCleanup = null;
    await runTask({
      prompt: 'Synthetic enabled-control cleanup trial.',
      responses: ['Synthetic cleanup trial completed.'],
      before: (agent) => {
        startedCleanup = service.startTrial({ variantId: vCleanup, trialSessionId: agent.id });
      },
      after: (agent) => {
        validationCleanup = service.reportValidation({ variantId: vCleanup, trialSessionId: agent.id, success: true });
      }
    });
    assert.ok(startedCleanup);
    assert.equal(startedCleanup.accepted, true, startedCleanup.reason);
    assert.ok(validationCleanup);
    assert.equal(validationCleanup.accepted, true, validationCleanup.reason);
    assert.equal(validationCleanup.schedule, 'cancel');
    assert.ok(validationCleanup.transition);
    assert.equal(validationCleanup.transition.nextRunId, heldRun);
    await Promise.resolve();
    assert.equal(transitionsFor(vCleanup).length, 1);

    const invalid = service.startTrial({ variantId: '', trialSessionId: 'invalid-' + tag });
    assert.equal(invalid.accepted, false);
    assert.equal(invalid.reason, 'invalid-variant-id');
  } finally {
    service.setEnabled(originalEnabled);
    if (typeof off === 'function') off();
  }
}
