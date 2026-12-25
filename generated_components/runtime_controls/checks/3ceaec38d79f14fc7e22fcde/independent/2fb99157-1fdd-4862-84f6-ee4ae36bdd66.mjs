const TOOL_NAME = 'state-change-gated-urgency-review';

function makeAction(id, send, detRuleSatisfied) {
  return { id, urgency: 'low', send: send === true, detRuleSatisfied: detRuleSatisfied === true };
}

async function executeSingleTool(ctx, assert, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'missing result for callId ' + callId);
  return hit.result;
}

function readToolValue(item, assert, label) {
  assert.ok(item, 'tool result is required for ' + label);
  assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : ('tool execution failed: ' + label));
  assert.ok(item.value && typeof item.value === 'object', 'tool must return an object value for ' + label);
  return item.value;
}

function unwrapToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_err) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_err) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_err) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_err) { return raw; }
  }
  return raw;
}

function findIntegrationToolCalls(result, assert) {
  assert.ok(result && Array.isArray(result.events), 'runTask must return an events array');
  return result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
}

function readIntegrationToolPayload(result, callEvent, assert) {
  assert.ok(callEvent && callEvent.data && typeof callEvent.data.callId === 'string' && callEvent.data.callId.length > 0, 'tool call must expose callId');
  const found = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callEvent.data.callId);
  assert.ok(found, 'missing tool result for toolCallId ' + callEvent.data.callId);
  const message = found.data.message;
  assert.notEqual(message.isError, true);
  return unwrapToolContent(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') assert.fail('unexpected role: ' + role);

  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'tools.execute service method is required');
  assert.ok(typeof ctx.tools.definitions === 'function', 'tools.definitions service method is required');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((definition) => definition && definition.name === TOOL_NAME), 'tool must be registered: ' + TOOL_NAME);

  const suffix = String(globalThis.crypto.randomUUID());
  const T0 = 1700000000000;
  const syntheticTemplate = 'Synthetic reviewer prompt template ' + suffix;

  const call = async (label, args) => {
    const callId = 'rt-call-' + suffix + '-' + label;
    return await executeSingleTool(ctx, assert, callId, args);
  };

  // Positive path: first normal window primes tracking, second high-HR window triggers a review.
  const streamNormal = 'rt-normal-' + suffix;
  const actionNormalId = 'rt-action-normal-' + suffix;
  const actionNormal = makeAction(actionNormalId, false, false);
  const normalItem1 = await call('normal-1', {
    phase: 'window',
    streamId: streamNormal,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionNormal,
    reviewEnabled: true
  });
  const normal1 = readToolValue(normalItem1, assert, 'normal-1');
  assert.equal(normal1.phase, 'window');
  assert.equal(normal1.streamId, streamNormal);
  assert.equal(normal1.timestamp, T0);
  assert.equal(normal1.reviewEnabled, true);
  assert.equal(normal1.gateDecision.triggered, false);
  assert.equal(normal1.gateDecision.hrRange.current, 'normal'); // 70 is inside [50, 100]
  assert.equal(normal1.gateDecision.af.current, false);
  assert.equal(normal1.gateDecision.af.durationSec, 0);
  assert.equal(normal1.review, null);
  assert.equal(normal1.action.urgency, 'low');
  assert.equal(normal1.action.send, false);
  assert.equal(normal1.records.review.length, 0);
  assert.equal(normal1.records.action.length, 0);
  assert.equal(normal1.windowLabels.timestamp, T0);
  assert.equal(normal1.windowLabels.hrBpm, 70);
  assert.equal(normal1.windowLabels.af, false);
  assert.equal(normal1.windowLabels.hrRange, 'normal');
  assert.equal(normal1.trackingState.currentHrRange, 'normal');
  assert.equal(normal1.trackingState.currentAf, false);
  assert.equal(normal1.trackingState.lastReviewAt, null);

  const T1 = T0 + 10000;
  const normalItem2 = await call('normal-2', {
    phase: 'window',
    streamId: streamNormal,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionNormal,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  });
  const normal2 = readToolValue(normalItem2, assert, 'normal-2');
  assert.equal(normal2.gateDecision.triggered, true);
  assert.deepEqual(normal2.gateDecision.reasons, ['hr-range-change']); // normal -> high at second window
  assert.equal(normal2.gateDecision.hrRange.previous, 'normal');
  assert.equal(normal2.gateDecision.hrRange.current, 'high'); // 120 > 100
  assert.equal(normal2.gateDecision.hrRange.changed, true);
  assert.equal(normal2.review.status, 'pending');
  assert.ok(typeof normal2.review.reviewId === 'string' && normal2.review.reviewId.length > 0, 'triggered review must have an id');
  assert.equal(normal2.review.missingConfig.length, 0);
  assert.equal(normal2.review.request.reviewPromptTemplate, syntheticTemplate);
  assert.equal(normal2.review.request.timestamp, T1);
  assert.equal(normal2.review.request.currentWindow.timestamp, T1);
  assert.equal(normal2.review.request.currentWindow.hrBpm, 120);
  assert.equal(normal2.review.request.pastFiveMinutes.windows.length, 2);
  assert.equal(normal2.review.request.pastFiveMinutes.windows[0].timestamp, T0);
  assert.equal(normal2.review.request.pastFiveMinutes.windows[1].timestamp, T1);
  assert.equal(normal2.review.request.pendingAction.id, actionNormalId);
  assert.equal(normal2.action.urgency, 'low');
  assert.equal(normal2.action.send, false);
  assert.equal(normal2.records.review.length, 1);
  assert.equal(normal2.records.review[0].status, 'pending');
  assert.equal(normal2.records.review[0].timestamp, T1);
  assert.equal(normal2.records.action.length, 1);
  assert.equal(normal2.records.action[0].timestamp, T1);
  assert.equal(normal2.records.action[0].actionId, actionNormalId);
  assert.equal(normal2.trackingState.lastReviewAt, T1);
  assert.equal(normal2.trackingState.lastReviewId, normal2.review.reviewId);
  assert.equal(normal2.trackingState.pendingReviewIds.length, 1);
  assert.equal(normal2.windowLabels.af, false);

  const normalReviewId = normal2.review.reviewId;
  const normalItem3 = await call('normal-3', {
    phase: 'review',
    streamId: streamNormal,
    reviewId: normalReviewId,
    reviewResult: { urgency: 'high', reason: 'synthetic rationale' },
    deliveryMap: { low: false, high: true }
  });
  const normal3 = readToolValue(normalItem3, assert, 'normal-3');
  assert.equal(normal3.phase, 'review');
  assert.equal(normal3.timestamp, T1);
  assert.equal(normal3.review.status, 'applied');
  assert.equal(normal3.review.reviewId, normalReviewId);
  assert.equal(normal3.review.urgency, 'high');
  assert.equal(normal3.review.send, true);
  assert.equal(normal3.review.deliverySource, 'deliveryMap');
  assert.equal(normal3.action.urgency, 'high');
  assert.equal(normal3.action.send, true);
  assert.equal(normal3.action.detRuleSatisfied, false);
  assert.equal(normal3.action.urgencyReviewId, normalReviewId);
  assert.equal(normal3.windowLabels.af, false);
  assert.equal(normal3.windowLabels.hrBpm, 120);
  assert.equal(normal3.windowLabels.timestamp, T1);
  assert.equal(normal3.records.review.length, 1);
  assert.equal(normal3.records.review[0].status, 'applied');
  assert.equal(normal3.records.review[0].timestamp, T1);
  assert.equal(normal3.records.review[0].urgency, 'high');
  assert.equal(normal3.records.review[0].send, true);
  assert.equal(normal3.records.action.length, 1);
  assert.equal(normal3.records.action[0].status, 'applied');
  assert.equal(normal3.records.action[0].timestamp, T1);
  assert.equal(normal3.records.action[0].urgency, 'high');
  assert.equal(normal3.records.action[0].send, true);
  assert.equal(normal3.trackingState.pendingReviewIds.length, 0);
  assert.equal(normal3.trackingState.lastReviewAt, T1);

  // Negative control: persistent high HR without a state change or due period must not trigger.
  const streamPersist = 'rt-persist-' + suffix;
  const actionPersist = makeAction('rt-action-persist-' + suffix, false, false);
  const persit1 = readToolValue(await call('persist-1', {
    phase: 'window',
    streamId: streamPersist,
    window: { timestamp: T0, hrBpm: 120, af: false },
    pendingAction: actionPersist,
    reviewEnabled: true
  }), assert, 'persist-1');
  assert.equal(persit1.gateDecision.hrRange.current, 'high');
  assert.equal(persit1.gateDecision.triggered, false);
  assert.equal(persit1.review, null);
  assert.equal(persit1.records.review.length, 0);
  assert.equal(persit1.records.action.length, 0);

  const persit2 = readToolValue(await call('persist-2', {
    phase: 'window',
    streamId: streamPersist,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionPersist,
    reviewEnabled: true
  }), assert, 'persist-2');
  assert.equal(persit2.gateDecision.hrRange.current, 'high');
  assert.equal(persit2.gateDecision.hrRange.changed, false);
  assert.equal(persit2.gateDecision.candidateReasons.length, 0);
  assert.equal(persit2.gateDecision.tachy.highSecInWindow, 20); // 2 high windows * 10s
  assert.equal(persit2.gateDecision.tachy.thresholdMet, false);
  assert.equal(persit2.gateDecision.triggered, false);
  assert.equal(persit2.review, null);
  assert.equal(persit2.records.review.length, 0);
  assert.equal(persit2.records.action.length, 0);
  assert.equal(persit2.action.urgency, 'low');
  assert.equal(persit2.action.send, false);

  // reviewEnabled=false updates tracking only and emits baseline actions without review records.
  const streamDisabled = 'rt-disabled-' + suffix;
  const actionDisabled = makeAction('rt-action-disabled-' + suffix, false, false);
  readToolValue(await call('disabled-1', {
    phase: 'window',
    streamId: streamDisabled,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionDisabled,
    reviewEnabled: true
  }), assert, 'disabled-1');
  const disabled2 = readToolValue(await call('disabled-2', {
    phase: 'window',
    streamId: streamDisabled,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionDisabled,
    reviewEnabled: false
  }), assert, 'disabled-2');
  assert.equal(disabled2.gateDecision.enabled, false);
  assert.equal(disabled2.gateDecision.hrRange.changed, true);
  assert.equal(disabled2.gateDecision.triggered, false);
  assert.equal(disabled2.review, null);
  assert.equal(disabled2.records.review.length, 0);
  assert.equal(disabled2.records.action.length, 0);
  assert.equal(disabled2.action.urgency, 'low');
  assert.equal(disabled2.action.send, false);
  assert.equal(disabled2.trackingState.currentHrRange, 'high');
  assert.equal(disabled2.windowLabels.hrRange, 'high');

  // Heart-rate boundary checks: exactly 50 and exactly 100 are normal; 101 is high.
  const streamBound100 = 'rt-bound100-' + suffix;
  const actionBound100 = makeAction('rt-action-bound100-' + suffix, false, false);
  readToolValue(await call('bound100-1', {
    phase: 'window',
    streamId: streamBound100,
    window: { timestamp: T0, hrBpm: 100, af: false },
    pendingAction: actionBound100,
    reviewEnabled: true
  }), assert, 'bound100-1');
  readToolValue(await call('bound100-2', {
    phase: 'window',
    streamId: streamBound100,
    window: { timestamp: T1, hrBpm: 100, af: false },
    pendingAction: actionBound100,
    reviewEnabled: true
  }), assert, 'bound100-2');
  const bound100Third = readToolValue(await call('bound100-3', {
    phase: 'window',
    streamId: streamBound100,
    window: { timestamp: T0 + 20000, hrBpm: 101, af: false },
    pendingAction: actionBound100,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'bound100-3');
  assert.equal(bound100Third.gateDecision.hrRange.previous, 'normal');
  assert.equal(bound100Third.gateDecision.hrRange.current, 'high');
  assert.equal(bound100Third.gateDecision.hrRange.changed, true);
  assert.equal(bound100Third.gateDecision.triggered, true);
  assert.deepEqual(bound100Third.gateDecision.reasons, ['hr-range-change']);

  const streamBound50 = 'rt-bound50-' + suffix;
  const actionBound50 = makeAction('rt-action-bound50-' + suffix, false, false);
  const bound50First = readToolValue(await call('bound50-1', {
    phase: 'window',
    streamId: streamBound50,
    window: { timestamp: T0, hrBpm: 49, af: false },
    pendingAction: actionBound50,
    reviewEnabled: true
  }), assert, 'bound50-1');
  assert.equal(bound50First.gateDecision.hrRange.current, 'low');
  const bound50Second = readToolValue(await call('bound50-2', {
    phase: 'window',
    streamId: streamBound50,
    window: { timestamp: T1, hrBpm: 50, af: false },
    pendingAction: actionBound50,
    reviewEnabled: true
  }), assert, 'bound50-2');
  assert.equal(bound50Second.gateDecision.hrRange.previous, 'low');
  assert.equal(bound50Second.gateDecision.hrRange.current, 'normal');
  assert.equal(bound50Second.gateDecision.hrRange.changed, true);
  assert.equal(bound50Second.gateDecision.candidateReasons.length, 0);
  assert.equal(bound50Second.gateDecision.triggered, false);
  assert.equal(bound50Second.review, null);

  // AF binary transition triggers even before the 30-second AF duration threshold.
  const streamAfTransition = 'rt-af-trans-' + suffix;
  const actionAfTransition = makeAction('rt-action-af-trans-' + suffix, false, false);
  readToolValue(await call('af-trans-1', {
    phase: 'window',
    streamId: streamAfTransition,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionAfTransition,
    reviewEnabled: true
  }), assert, 'af-trans-1');
  const afTransition = readToolValue(await call('af-trans-2', {
    phase: 'window',
    streamId: streamAfTransition,
    window: { timestamp: T1, hrBpm: 70, af: true },
    pendingAction: actionAfTransition,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'af-trans-2');
  assert.equal(afTransition.gateDecision.af.previous, false);
  assert.equal(afTransition.gateDecision.af.current, true);
  assert.equal(afTransition.gateDecision.af.transition, true);
  assert.equal(afTransition.gateDecision.af.durationSec, 10);
  assert.equal(afTransition.gateDecision.af.thresholdMet, false);
  assert.equal(afTransition.gateDecision.triggered, true);
  assert.deepEqual(afTransition.gateDecision.reasons, ['af-transition']);
  assert.equal(afTransition.windowLabels.af, true);
  assert.equal(afTransition.trackingState.currentAf, true);
  assert.equal(afTransition.trackingState.afDurationSec, 10);

  // AF duration threshold at three 10-second windows, then 200-second periodic re-review.
  const streamAfPeriodic = 'rt-af-periodic-' + suffix;
  const actionAfPeriodic = makeAction('rt-action-af-periodic-' + suffix, false, false);
  const afEvent = (timestamp) => ({ timestamp, hrBpm: 70, af: true });
  const afDur1 = readToolValue(await call('af-dur-1', {
    phase: 'window',
    streamId: streamAfPeriodic,
    window: afEvent(T0),
    pendingAction: actionAfPeriodic,
    reviewEnabled: true
  }), assert, 'af-dur-1');
  assert.equal(afDur1.gateDecision.triggered, false);
  assert.equal(afDur1.gateDecision.af.durationSec, 10);
  const afDur2 = readToolValue(await call('af-dur-2', {
    phase: 'window',
    streamId: streamAfPeriodic,
    window: afEvent(T1),
    pendingAction: actionAfPeriodic,
    reviewEnabled: true
  }), assert, 'af-dur-2');
  assert.equal(afDur2.gateDecision.triggered, false);
  assert.equal(afDur2.gateDecision.af.durationSec, 20);
  const afDur3 = readToolValue(await call('af-dur-3', {
    phase: 'window',
    streamId: streamAfPeriodic,
    window: afEvent(T0 + 20000),
    pendingAction: actionAfPeriodic,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'af-dur-3');
  assert.equal(afDur3.gateDecision.triggered, true);
  assert.deepEqual(afDur3.gateDecision.reasons, ['af-duration-threshold']);
  assert.equal(afDur3.gateDecision.af.durationSec, 30); // 3 AF windows * 10s
  assert.equal(afDur3.gateDecision.af.thresholdMet, true);
  assert.equal(afDur3.trackingState.afDurationSec, 30);
  assert.equal(afDur3.trackingState.lastReviewAt, T0 + 20000);
  const afNear = readToolValue(await call('af-dur-near', {
    phase: 'window',
    streamId: streamAfPeriodic,
    window: afEvent(T0 + 219999),
    pendingAction: actionAfPeriodic,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'af-dur-near');
  assert.equal(afNear.gateDecision.periodDue, false); // 199999 ms < 200000 ms
  assert.equal(afNear.gateDecision.triggered, false);
  const afDue = readToolValue(await call('af-dur-due', {
    phase: 'window',
    streamId: streamAfPeriodic,
    window: afEvent(T0 + 220000),
    pendingAction: actionAfPeriodic,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'af-dur-due');
  assert.equal(afDue.gateDecision.periodDue, true); // exactly 200000 ms since last review at T0+20000
  assert.equal(afDue.gateDecision.triggered, true);
  assert.deepEqual(afDue.gateDecision.reasons, ['periodic-re-review']);
  assert.equal(afDue.records.review.length, 2);
  assert.equal(afDue.records.action.length, 2);
  assert.equal(afDue.trackingState.lastReviewAt, T0 + 220000);

  // Tachycardia cumulative threshold: 15 high windows * 10s = 150s in the 5-minute window.
  const streamTachy = 'rt-tachy-' + suffix;
  const actionTachy = makeAction('rt-action-tachy-' + suffix, false, false);
  readToolValue(await call('tachy-0', {
    phase: 'window',
    streamId: streamTachy,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionTachy,
    reviewEnabled: true
  }), assert, 'tachy-0');
  let tachyLast = null;
  for (let index = 1; index <= 15; index += 1) {
    const timestamp = T0 + index * 10000;
    tachyLast = readToolValue(await call('tachy-' + index, {
      phase: 'window',
      streamId: streamTachy,
      window: { timestamp, hrBpm: 120, af: false },
      pendingAction: actionTachy,
      reviewEnabled: true,
      reviewPromptTemplate: syntheticTemplate
    }), assert, 'tachy-' + index);
    if (index === 1) {
      assert.equal(tachyLast.gateDecision.triggered, true);
      assert.deepEqual(tachyLast.gateDecision.reasons, ['hr-range-change']);
      assert.equal(tachyLast.gateDecision.tachy.highSecInWindow, 10);
      assert.equal(tachyLast.gateDecision.tachy.thresholdMet, false);
    } else if (index < 15) {
      assert.equal(tachyLast.gateDecision.triggered, false);
      assert.equal(tachyLast.gateDecision.tachy.highSecInWindow, index * 10); // index high windows * 10s
      assert.equal(tachyLast.gateDecision.tachy.thresholdMet, false);
    } else {
      assert.equal(tachyLast.gateDecision.tachy.highSecInWindow, 150); // 15 * 10s
      assert.equal(tachyLast.gateDecision.tachy.thresholdMet, true);
      assert.equal(tachyLast.gateDecision.triggered, true);
      assert.deepEqual(tachyLast.gateDecision.reasons, ['tachy-cumulative-threshold']);
    }
  }
  assert.ok(tachyLast, 'tachycardia loop must produce a final window result');

  // Missing prompt template is reported, not fabricated.
  const streamMissingTemplate = 'rt-missing-template-' + suffix;
  const actionMissingTemplate = makeAction('rt-action-missing-template-' + suffix, false, false);
  readToolValue(await call('missing-template-1', {
    phase: 'window',
    streamId: streamMissingTemplate,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionMissingTemplate,
    reviewEnabled: true
  }), assert, 'missing-template-1');
  const missingTemplate = readToolValue(await call('missing-template-2', {
    phase: 'window',
    streamId: streamMissingTemplate,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionMissingTemplate,
    reviewEnabled: true
  }), assert, 'missing-template-2');
  assert.equal(missingTemplate.gateDecision.triggered, true);
  assert.equal(missingTemplate.review.request.reviewPromptTemplate, null);
  assert.ok(missingTemplate.review.missingConfig.includes('reviewPromptTemplate'), 'review must report missing prompt template');
  assert.ok(missingTemplate.review.request.missingConfig.includes('reviewPromptTemplate'), 'request must report missing prompt template');
  assert.equal(missingTemplate.records.review.length, 1);
  assert.equal(missingTemplate.records.review[0].reviewPromptTemplateProvided, false);

  // Missing deliveryMap blocks resolution and leaves the pending review intact.
  const streamMissingMap = 'rt-missing-map-' + suffix;
  const actionMissingMap = makeAction('rt-action-missing-map-' + suffix, false, false);
  readToolValue(await call('missing-map-1', {
    phase: 'window',
    streamId: streamMissingMap,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionMissingMap,
    reviewEnabled: true
  }), assert, 'missing-map-1');
  const missingMapTrigger = readToolValue(await call('missing-map-2', {
    phase: 'window',
    streamId: streamMissingMap,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionMissingMap,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'missing-map-2');
  const missingMapReviewId = missingMapTrigger.review.reviewId;
  const missingMapBlocked = readToolValue(await call('missing-map-3', {
    phase: 'review',
    streamId: streamMissingMap,
    reviewId: missingMapReviewId,
    reviewResult: { urgency: 'high', reason: 'mapping absent' }
  }), assert, 'missing-map-3');
  assert.equal(missingMapBlocked.phase, 'review');
  assert.equal(missingMapBlocked.timestamp, T1);
  assert.equal(missingMapBlocked.review.status, 'blocked');
  assert.deepEqual(missingMapBlocked.review.missingConfig, ['deliveryMap']);
  assert.equal(missingMapBlocked.action.urgency, 'low');
  assert.equal(missingMapBlocked.action.send, false);
  assert.equal(missingMapBlocked.records.review[0].status, 'blocked');
  assert.deepEqual(missingMapBlocked.records.review[0].missingConfig, ['deliveryMap']);
  assert.equal(missingMapBlocked.trackingState.pendingReviewIds.length, 1);
  assert.equal(missingMapBlocked.trackingState.lastReviewAt, T1);

  const missingMapApplied = readToolValue(await call('missing-map-4', {
    phase: 'review',
    streamId: streamMissingMap,
    reviewId: missingMapReviewId,
    reviewResult: { urgency: 'high', reason: 'mapping supplied' },
    deliveryMap: { low: false, high: true }
  }), assert, 'missing-map-4');
  assert.equal(missingMapApplied.review.status, 'applied');
  assert.equal(missingMapApplied.action.urgency, 'high');
  assert.equal(missingMapApplied.action.send, true);
  assert.equal(missingMapApplied.records.review[0].status, 'applied');
  assert.equal(missingMapApplied.records.action[0].status, 'applied');
  assert.equal(missingMapApplied.records.action[0].timestamp, T1);
  assert.equal(missingMapApplied.trackingState.pendingReviewIds.length, 0);

  // Missing urgency key in an explicit map is reported, not defaulted.
  const streamMissingKey = 'rt-missing-key-' + suffix;
  const actionMissingKey = makeAction('rt-action-missing-key-' + suffix, false, false);
  readToolValue(await call('missing-key-1', {
    phase: 'window',
    streamId: streamMissingKey,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionMissingKey,
    reviewEnabled: true
  }), assert, 'missing-key-1');
  const missingKeyTrigger = readToolValue(await call('missing-key-2', {
    phase: 'window',
    streamId: streamMissingKey,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionMissingKey,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'missing-key-2');
  const missingKeyBlocked = readToolValue(await call('missing-key-3', {
    phase: 'review',
    streamId: streamMissingKey,
    reviewId: missingKeyTrigger.review.reviewId,
    reviewResult: { urgency: 'high', reason: 'urgency key absent' },
    deliveryMap: { low: false }
  }), assert, 'missing-key-3');
  assert.equal(missingKeyBlocked.review.status, 'blocked');
  assert.deepEqual(missingKeyBlocked.review.missingConfig, ['deliveryMap[high]']);
  assert.equal(missingKeyBlocked.action.urgency, 'low');
  assert.equal(missingKeyBlocked.action.send, false);
  assert.equal(missingKeyBlocked.trackingState.pendingReviewIds.length, 1);

  // Deterministic-rule actions are never removed, even if the map would suppress otherwise.
  const streamDeterministic = 'rt-deterministic-' + suffix;
  const actionDetId = 'rt-action-deterministic-' + suffix;
  const actionDet = makeAction(actionDetId, true, true);
  readToolValue(await call('det-1', {
    phase: 'window',
    streamId: streamDeterministic,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionDet,
    reviewEnabled: true
  }), assert, 'det-1');
  const detTrigger = readToolValue(await call('det-2', {
    phase: 'window',
    streamId: streamDeterministic,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionDet,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'det-2');
  const detResolved = readToolValue(await call('det-3', {
    phase: 'review',
    streamId: streamDeterministic,
    reviewId: detTrigger.review.reviewId,
    reviewResult: { urgency: 'high', reason: 'synthetic deterministic check' },
    deliveryMap: { low: false, high: false }
  }), assert, 'det-3');
  assert.equal(detResolved.review.status, 'applied');
  assert.equal(detResolved.review.send, true);
  assert.equal(detResolved.action.urgency, 'high');
  assert.equal(detResolved.action.send, true);
  assert.equal(detResolved.action.detRuleSatisfied, true);
  assert.equal(detResolved.records.action[0].send, true);
  assert.equal(detResolved.windowLabels.af, false);

  // Non-deterministic action can be suppressed by the explicit deliveryMap.
  const streamSuppress = 'rt-suppress-' + suffix;
  const actionSuppress = makeAction('rt-action-suppress-' + suffix, false, false);
  readToolValue(await call('suppress-1', {
    phase: 'window',
    streamId: streamSuppress,
    window: { timestamp: T0, hrBpm: 70, af: false },
    pendingAction: actionSuppress,
    reviewEnabled: true
  }), assert, 'suppress-1');
  const suppressTrigger = readToolValue(await call('suppress-2', {
    phase: 'window',
    streamId: streamSuppress,
    window: { timestamp: T1, hrBpm: 120, af: false },
    pendingAction: actionSuppress,
    reviewEnabled: true,
    reviewPromptTemplate: syntheticTemplate
  }), assert, 'suppress-2');
  const suppressResolved = readToolValue(await call('suppress-3', {
    phase: 'review',
    streamId: streamSuppress,
    reviewId: suppressTrigger.review.reviewId,
    reviewResult: { urgency: 'high', reason: 'delivery suppressed by map' },
    deliveryMap: { low: false, high: false }
  }), assert, 'suppress-3');
  assert.equal(suppressResolved.review.status, 'applied');
  assert.equal(suppressResolved.action.urgency, 'high');
  assert.equal(suppressResolved.action.send, false);
  assert.equal(suppressResolved.review.send, false);
  assert.equal(suppressResolved.windowLabels.af, false);

  // Invalid window input is rejected at the tool boundary and does not masquerade as a value.
  const invalidItem = await call('invalid-window', {
    phase: 'window',
    streamId: 'rt-invalid-' + suffix,
    window: { timestamp: T0, af: false },
    pendingAction: makeAction('rt-action-invalid-' + suffix, false, false)
  });
  assert.equal(invalidItem.isError, true, 'invalid window must be rejected with isError=true');
  assert.ok(invalidItem.error, 'invalid window must report an error');

  // Unknown review id is a business-level rejection without throwing.
  const unknownItem = await call('unknown-review', {
    phase: 'review',
    streamId: 'rt-unknown-stream-' + suffix,
    reviewId: 'rt-unknown-review-' + suffix,
    reviewResult: { urgency: 'high' },
    deliveryMap: { low: false, high: true }
  });
  const unknownValue = readToolValue(unknownItem, assert, 'unknown-review');
  assert.equal(unknownValue.phase, 'review');
  assert.equal(unknownValue.review.status, 'blocked');
  assert.equal(unknownValue.review.error, 'unknown-review-id');
  assert.equal(unknownValue.action, null);
  assert.equal(unknownValue.windowLabels, null);
  assert.equal(unknownValue.trackingState.reviewRecordCount, 0);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') assert.fail('unexpected role: ' + role);
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'tools.execute service method is required');

  const suffix = String(globalThis.crypto.randomUUID());
  const T0 = 1700000100000;
  const syntheticTemplate = 'Integration reviewer prompt template ' + suffix;

  // Positive real-agent round: two sequential window calls in the same session and stream.
  const streamPositive = 'it-positive-' + suffix;
  const positiveActionId = 'it-action-positive-' + suffix;
  const positiveAction = makeAction(positiveActionId, false, false);
  const positiveResponses = [
    {
      tool: TOOL_NAME,
      arguments: {
        phase: 'window',
        streamId: streamPositive,
        window: { timestamp: T0, hrBpm: 70, af: false },
        pendingAction: positiveAction,
        reviewEnabled: true,
        reviewPromptTemplate: syntheticTemplate
      }
    },
    {
      tool: TOOL_NAME,
      arguments: {
        phase: 'window',
        streamId: streamPositive,
        window: { timestamp: T0 + 10000, hrBpm: 120, af: false },
        pendingAction: positiveAction,
        reviewEnabled: true,
        reviewPromptTemplate: syntheticTemplate
      }
    },
    'Completed synthetic positive stream.'
  ];
  const positiveResult = await runTask({
    prompt: 'Run the synthetic two-window monitoring stream ' + suffix + ' through the state-change-gated-urgency-review tool and report completion.',
    responses: positiveResponses
  });
  assert.ok(positiveResult && Array.isArray(positiveResult.requests), 'runTask must return requests');
  assert.ok(positiveResult.requests.length >= 3, 'two tool calls plus final turn require at least three requests');
  const positiveCalls = findIntegrationToolCalls(positiveResult, assert);
  assert.ok(positiveCalls.length >= 2, 'two tool calls must be emitted in the positive round');
  const positivePayload1 = readIntegrationToolPayload(positiveResult, positiveCalls[0], assert);
  const positivePayload2 = readIntegrationToolPayload(positiveResult, positiveCalls[1], assert);

  assert.equal(positivePayload1.phase, 'window');
  assert.equal(positivePayload1.streamId, streamPositive);
  assert.equal(positivePayload1.timestamp, T0);
  assert.equal(positivePayload1.gateDecision.triggered, false);
  assert.equal(positivePayload1.review, null);
  assert.equal(positivePayload1.records.review.length, 0);
  assert.equal(positivePayload1.action.urgency, 'low');
  assert.equal(positivePayload1.action.send, false);
  assert.equal(positivePayload1.windowLabels.hrRange, 'normal');
  assert.equal(positivePayload1.trackingState.currentHrRange, 'normal');

  assert.equal(positivePayload2.phase, 'window');
  assert.equal(positivePayload2.streamId, streamPositive);
  assert.equal(positivePayload2.timestamp, T0 + 10000);
  assert.equal(positivePayload2.gateDecision.triggered, true);
  assert.deepEqual(positivePayload2.gateDecision.reasons, ['hr-range-change']);
  assert.equal(positivePayload2.gateDecision.hrRange.previous, 'normal');
  assert.equal(positivePayload2.gateDecision.hrRange.current, 'high');
  assert.equal(positivePayload2.review.status, 'pending');
  assert.ok(typeof positivePayload2.review.reviewId === 'string' && positivePayload2.review.reviewId.length > 0, 'triggered integration review must have an id');
  assert.equal(positivePayload2.review.request.reviewPromptTemplate, syntheticTemplate);
  assert.equal(positivePayload2.review.request.currentWindow.timestamp, T0 + 10000);
  assert.equal(positivePayload2.review.request.pastFiveMinutes.windows.length, 2);
  assert.equal(positivePayload2.review.request.pendingAction.id, positiveActionId);
  assert.equal(positivePayload2.records.review.length, 1);
  assert.equal(positivePayload2.records.review[0].timestamp, T0 + 10000);
  assert.equal(positivePayload2.records.action.length, 1);
  assert.equal(positivePayload2.records.action[0].timestamp, T0 + 10000);
  assert.equal(positivePayload2.action.urgency, 'low');
  assert.equal(positivePayload2.action.send, false);
  assert.equal(positivePayload2.windowLabels.af, false);
  assert.equal(positivePayload2.trackingState.currentHrRange, 'high');
  assert.equal(positivePayload2.trackingState.lastReviewAt, T0 + 10000);

  // Negative control in a real round: review disabled on the state-change window emits baseline behavior only.
  const streamDisabled = 'it-disabled-' + suffix;
  const disabledAction = makeAction('it-action-disabled-' + suffix, false, false);
  const disabledResponses = [
    {
      tool: TOOL_NAME,
      arguments: {
        phase: 'window',
        streamId: streamDisabled,
        window: { timestamp: T0, hrBpm: 70, af: false },
        pendingAction: disabledAction,
        reviewEnabled: true
      }
    },
    {
      tool: TOOL_NAME,
      arguments: {
        phase: 'window',
        streamId: streamDisabled,
        window: { timestamp: T0 + 10000, hrBpm: 120, af: false },
        pendingAction: disabledAction,
        reviewEnabled: false
      }
    },
    'Completed synthetic disabled-review stream.'
  ];
  const disabledResult = await runTask({
    prompt: 'Run the synthetic disabled-review control stream ' + suffix + ' through the state-change-gated-urgency-review tool and report completion.',
    responses: disabledResponses
  });
  assert.ok(disabledResult && Array.isArray(disabledResult.requests), 'runTask must return requests');
  assert.ok(disabledResult.requests.length >= 3, 'two tool calls plus final turn require at least three requests');
  const disabledCalls = findIntegrationToolCalls(disabledResult, assert);
  assert.ok(disabledCalls.length >= 2, 'two tool calls must be emitted in the disabled control round');
  const disabledPayload1 = readIntegrationToolPayload(disabledResult, disabledCalls[0], assert);
  const disabledPayload2 = readIntegrationToolPayload(disabledResult, disabledCalls[1], assert);

  assert.equal(disabledPayload1.gateDecision.triggered, false);
  assert.equal(disabledPayload1.review, null);
  assert.equal(disabledPayload1.records.review.length, 0);

  assert.equal(disabledPayload2.gateDecision.enabled, false);
  assert.equal(disabledPayload2.gateDecision.hrRange.changed, true);
  assert.equal(disabledPayload2.gateDecision.triggered, false);
  assert.equal(disabledPayload2.review, null);
  assert.equal(disabledPayload2.records.review.length, 0);
  assert.equal(disabledPayload2.records.action.length, 0);
  assert.equal(disabledPayload2.action.urgency, 'low');
  assert.equal(disabledPayload2.action.send, false);
  assert.equal(disabledPayload2.windowLabels.hrRange, 'high');
  assert.equal(disabledPayload2.trackingState.currentHrRange, 'high');
}
