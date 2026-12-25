// LOCKED: false
export const name = 'state-change-gated-urgency-review';
export const toolName = 'state-change-gated-urgency-review';
export const inject = ['tools'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value !== 1 / 0 && value !== -1 / 0;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function validateDeliveryMap(map) {
  if (map === undefined || map === null) return null;
  if (!isPlainObject(map)) throw new Error('deliveryMap must be an object');
  for (const key of Object.keys(map)) {
    if (typeof map[key] !== 'boolean') throw new Error('deliveryMap values must be boolean');
  }
  return map;
}

function normalizeConfig(config) {
  const source = isPlainObject(config) ? config : {};
  const num = (key, fallback) => {
    const value = source[key] === undefined || source[key] === null ? fallback : source[key];
    if (!isFiniteNumber(value) || value <= 0) throw new Error('invalid config.' + key);
    return value;
  };
  const hrLowBpm = num('hrLowBpm', 50);
  const hrHighBpm = num('hrHighBpm', 100);
  if (hrLowBpm >= hrHighBpm) throw new Error('invalid config heart-rate bounds');
  const reviewEnabled = source.reviewEnabled === undefined || source.reviewEnabled === null ? true : source.reviewEnabled;
  if (typeof reviewEnabled !== 'boolean') throw new Error('config.reviewEnabled must be boolean');
  if (source.reviewPromptTemplate !== undefined && source.reviewPromptTemplate !== null && typeof source.reviewPromptTemplate !== 'string') throw new Error('config.reviewPromptTemplate must be string');
  if (source.deliveryMap !== undefined && source.deliveryMap !== null) validateDeliveryMap(source.deliveryMap);
  return {
    ...source,
    hrLowBpm,
    hrHighBpm,
    windowSec: num('windowSec', 10),
    afDurationSec: num('afDurationSec', 30),
    tachyWindowSec: num('tachyWindowSec', 300),
    tachyMinSec: num('tachyMinSec', 150),
    reReviewSec: num('reReviewSec', 200),
    reviewEnabled
  };
}

function assertEvent(event) {
  if (!isPlainObject(event)) throw new Error('window must be an object');
  if (!isFiniteNumber(event.timestamp)) throw new Error('window.timestamp must be a finite epoch-millisecond number');
  if (!isFiniteNumber(event.hrBpm) || event.hrBpm < 0) throw new Error('window.hrBpm must be a non-negative finite number');
  if (typeof event.af !== 'boolean') throw new Error('window.af must be boolean');
  if (event.abnormal !== undefined && typeof event.abnormal !== 'boolean') throw new Error('window.abnormal must be boolean');
  if (event.irregular !== undefined && typeof event.irregular !== 'boolean') throw new Error('window.irregular must be boolean');
  if (event.afScore !== undefined && !isFiniteNumber(event.afScore)) throw new Error('window.afScore must be finite number');
  if (event.aflScore !== undefined && !isFiniteNumber(event.aflScore)) throw new Error('window.aflScore must be finite number');
}

function assertPendingAction(action) {
  if (!isPlainObject(action)) throw new Error('pendingAction must be an object');
  if (typeof action.id !== 'string' || action.id.length === 0) throw new Error('pendingAction.id must be a non-empty string');
  const urgency = action.urgency;
  if (!((typeof urgency === 'string' && urgency.length > 0) || isFiniteNumber(urgency))) throw new Error('pendingAction.urgency must be a non-empty string or finite number');
  if (typeof action.send !== 'boolean') throw new Error('pendingAction.send must be boolean');
  if (typeof action.detRuleSatisfied !== 'boolean') throw new Error('pendingAction.detRuleSatisfied must be boolean');
}

function validateReviewResult(reviewResult) {
  if (!isPlainObject(reviewResult)) throw new Error('reviewResult must be an object');
  const urgency = reviewResult.urgency;
  if (!((typeof urgency === 'string' && urgency.length > 0) || isFiniteNumber(urgency))) throw new Error('reviewResult.urgency must be a non-empty string or finite number');
  if (reviewResult.reason !== undefined && typeof reviewResult.reason !== 'string') throw new Error('reviewResult.reason must be string');
  return reviewResult;
}

function validateStreamId(streamId) {
  if (streamId !== undefined && (typeof streamId !== 'string' || streamId.length === 0)) throw new Error('streamId must be a non-empty string');
}

function validateWindowArgs(args) {
  if (!isPlainObject(args)) throw new Error('arguments must be an object');
  if (!isPlainObject(args.window)) throw new Error('window must be an object');
  if (!isPlainObject(args.pendingAction)) throw new Error('pendingAction must be an object');
  validateStreamId(args.streamId);
  if (args.reviewEnabled !== undefined && typeof args.reviewEnabled !== 'boolean') throw new Error('reviewEnabled must be boolean');
  if (args.reviewPromptTemplate !== undefined && typeof args.reviewPromptTemplate !== 'string') throw new Error('reviewPromptTemplate must be string');
  if (args.deliveryMap !== undefined) validateDeliveryMap(args.deliveryMap);
}

function validateReviewArgs(args) {
  if (!isPlainObject(args)) throw new Error('arguments must be an object');
  if (typeof args.reviewId !== 'string' || args.reviewId.length === 0) throw new Error('reviewId must be a non-empty string');
  if (!isPlainObject(args.reviewResult)) throw new Error('reviewResult must be an object');
  validateStreamId(args.streamId);
  if (args.deliveryMap !== undefined) validateDeliveryMap(args.deliveryMap);
}

export function createState(key = 'default') {
  return {
    key,
    reviewSeq: 0,
    previousHrRange: null,
    currentHrRange: null,
    previousAf: null,
    currentAf: null,
    afDurationSec: 0,
    highSamples: [],
    highWindowSec: 0,
    anamolyDurationSec: 0,
    afThresholdMet: false,
    tachyThresholdMet: false,
    lastReviewAt: null,
    lastReviewId: null,
    recentWindows: [],
    pendingReviews: {},
    reviewRecords: [],
    actionRecords: []
  };
}

export function hrRange(hrBpm, config = {}) {
  const cfg = normalizeConfig(config);
  if (!isFiniteNumber(hrBpm) || hrBpm < 0) throw new Error('hrBpm must be a non-negative finite number');
  if (hrBpm < cfg.hrLowBpm) return 'low';
  if (hrBpm <= cfg.hrHighBpm) return 'normal';
  return 'high';
}

export function publicTrackingState(state) {
  const source = state || createState('default');
  return {
    key: source.key || 'default',
    previousHrRange: source.previousHrRange === undefined ? null : source.previousHrRange,
    currentHrRange: source.currentHrRange === undefined ? null : source.currentHrRange,
    previousAf: source.previousAf === undefined ? null : source.previousAf,
    currentAf: source.currentAf === undefined ? null : source.currentAf,
    afDurationSec: source.afDurationSec || 0,
    highHrSec: source.highWindowSec || 0,
    anamolyDurationSec: source.anamolyDurationSec || 0,
    afThresholdMet: Boolean(source.afThresholdMet),
    tachyThresholdMet: Boolean(source.tachyThresholdMet),
    lastReviewAt: source.lastReviewAt === undefined ? null : source.lastReviewAt,
    lastReviewId: source.lastReviewId === undefined ? null : source.lastReviewId,
    pendingReviewIds: Object.keys(source.pendingReviews || {}),
    reviewRecordCount: (source.reviewRecords || []).length,
    actionRecordCount: (source.actionRecords || []).length
  };
}

function resolveDelivery(urgency, action, deliveryMap) {
  if (action.detRuleSatisfied === true) return { ok: true, send: true, source: 'deterministic-rule' };
  if (!deliveryMap) return { ok: false, missing: 'deliveryMap' };
  const key = String(urgency);
  if (!hasOwn(deliveryMap, key) || typeof deliveryMap[key] !== 'boolean') return { ok: false, missing: 'deliveryMap[' + key + ']' };
  return { ok: true, send: deliveryMap[key], source: 'deliveryMap' };
}

export function processWindow(state, event, pendingAction, configInput = {}, options = {}) {
  const config = normalizeConfig(configInput);
  if (!isPlainObject(state)) throw new Error('state must be an object');
  assertEvent(event);
  assertPendingAction(pendingAction);
  const timestamp = event.timestamp;
  const currentRange = hrRange(event.hrBpm, config);
  const oldRange = state.currentHrRange === undefined ? null : state.currentHrRange;
  const oldAf = state.currentAf === undefined ? null : state.currentAf;
  const currAf = event.af;
  const afDuration = currAf ? (state.afDurationSec || 0) + config.windowSec : 0;
  const cutoff = timestamp - config.tachyWindowSec * 1000;
  const highSamples = [];
  for (const sample of (state.highSamples || [])) {
    if (sample && isFiniteNumber(sample.timestamp) && sample.timestamp >= cutoff) highSamples.push({ timestamp: sample.timestamp, durationSec: sample.durationSec });
  }
  if (currentRange === 'high') highSamples.push({ timestamp, durationSec: config.windowSec });
  const highWindowSec = highSamples.reduce((sum, sample) => sum + sample.durationSec, 0);
  const afThresholdMet = currAf && afDuration >= config.afDurationSec;
  const tachyThresholdMet = highWindowSec >= config.tachyMinSec;
  const potentialAnomaly = currAf || event.abnormal === true || event.irregular === true || currentRange !== 'normal' || tachyThresholdMet;
  const anamolyDurationSec = potentialAnomaly ? (state.anamolyDurationSec || 0) + config.windowSec : 0;
  const recentWindows = [];
  for (const recent of (state.recentWindows || [])) {
    if (recent && isFiniteNumber(recent.timestamp) && recent.timestamp >= cutoff) recentWindows.push(recent);
  }
  recentWindows.push(cloneJson(event));
  const hrChanged = oldRange !== null && oldRange !== currentRange;
  const afTransition = oldAf !== null && oldAf !== currAf;
  const afCrossed = afThresholdMet && !state.afThresholdMet;
  const tachyCrossed = tachyThresholdMet && !state.tachyThresholdMet;
  const stateChangeReasons = [];
  if (hrChanged) stateChangeReasons.push('hr-range-change');
  if (afTransition) stateChangeReasons.push('af-transition');
  if (afCrossed) stateChangeReasons.push('af-duration-threshold');
  if (tachyCrossed) stateChangeReasons.push('tachy-cumulative-threshold');
  const candidateReasons = potentialAnomaly ? stateChangeReasons.slice() : [];
  const periodDue = potentialAnomaly && stateChangeReasons.length === 0 && state.lastReviewAt !== null && state.lastReviewAt !== undefined && timestamp - state.lastReviewAt >= config.reReviewSec * 1000;
  if (periodDue) candidateReasons.push('periodic-re-review');
  let reviewEnabled = config.reviewEnabled;
  if (options && options.reviewEnabled !== undefined) {
    if (typeof options.reviewEnabled !== 'boolean') throw new Error('reviewEnabled must be boolean');
    reviewEnabled = options.reviewEnabled;
  }
  const trigger = reviewEnabled && potentialAnomaly && candidateReasons.length > 0;
  const nextState = {
    ...state,
    key: state.key || 'default',
    previousHrRange: oldRange,
    currentHrRange: currentRange,
    previousAf: oldAf,
    currentAf: currAf,
    afDurationSec: afDuration,
    highSamples,
    highWindowSec,
    anamolyDurationSec,
    afThresholdMet,
    tachyThresholdMet,
    recentWindows,
    pendingReviews: { ...(state.pendingReviews || {}) },
    reviewRecords: [...(state.reviewRecords || [])],
    actionRecords: [...(state.actionRecords || [])],
    reviewSeq: state.reviewSeq || 0,
    lastReviewAt: state.lastReviewAt === undefined ? null : state.lastReviewAt,
    lastReviewId: state.lastReviewId === undefined ? null : state.lastReviewId
  };
  const labels = {
    timestamp,
    af: event.af,
    hrBpm: event.hrBpm,
    hrRange: currentRange
  };
  if (event.abnormal !== undefined) labels.abnormal = event.abnormal;
  if (event.irregular !== undefined) labels.irregular = event.irregular;
  if (event.afScore !== undefined) labels.afScore = event.afScore;
  if (event.aflScore !== undefined) labels.aflScore = event.aflScore;
  const gate = {
    enabled: reviewEnabled,
    potentialAnomaly,
    triggered: trigger,
    reasons: trigger ? candidateReasons.slice() : [],
    candidateReasons: candidateReasons.slice(),
    hrRange: { previous: oldRange, current: currentRange, changed: hrChanged },
    af: { previous: oldAf, current: currAf, transition: afTransition, durationSec: afDuration, thresholdMet: Boolean(afThresholdMet) },
    tachy: { highSecInWindow: highWindowSec, thresholdMet: Boolean(tachyThresholdMet) },
    periodDue
  };
  let review = null;
  if (trigger) {
    nextState.reviewSeq += 1;
    const reviewId = options && typeof options.reviewId === 'string' && options.reviewId.length > 0 ? options.reviewId : nextState.key + ':r' + nextState.reviewSeq;
    let reviewPromptTemplate = null;
    if (config.reviewPromptTemplate !== undefined && config.reviewPromptTemplate !== null) reviewPromptTemplate = config.reviewPromptTemplate;
    if (options && options.reviewPromptTemplate !== undefined) {
      if (typeof options.reviewPromptTemplate !== 'string') throw new Error('reviewPromptTemplate must be string');
      reviewPromptTemplate = options.reviewPromptTemplate;
    }
    const templateMissing = typeof reviewPromptTemplate !== 'string' || reviewPromptTemplate.length === 0;
    const trackingForRequest = publicTrackingState(nextState);
    const request = {
      reviewId,
      timestamp,
      streamKey: nextState.key,
      reasons: candidateReasons.slice(),
      reviewPromptTemplate: templateMissing ? null : reviewPromptTemplate,
      missingConfig: templateMissing ? ['reviewPromptTemplate'] : [],
      currentWindow: cloneJson(event),
      pastFiveMinutes: { windowSec: config.windowSec, fromTimestamp: cutoff, toTimestamp: timestamp, windows: recentWindows.map((win) => cloneJson(win)) },
      tracking: trackingForRequest,
      pendingAction: cloneJson(pendingAction)
    };
    nextState.lastReviewAt = timestamp;
    nextState.lastReviewId = reviewId;
    nextState.pendingReviews[reviewId] = { reviewId, timestamp, streamKey: nextState.key, reasons: candidateReasons.slice(), pendingAction: cloneJson(pendingAction), windowLabels: cloneJson(labels), request: cloneJson(request) };
    nextState.reviewRecords.push({ reviewId, timestamp, streamKey: nextState.key, status: 'pending', reasons: candidateReasons.slice(), reviewPromptTemplateProvided: !templateMissing });
    nextState.actionRecords.push({ reviewId, timestamp, streamKey: nextState.key, actionId: pendingAction.id, status: 'pending', baselineUrgency: pendingAction.urgency, baselineSend: pendingAction.send, urgency: null, send: pendingAction.send, detRuleSatisfied: pendingAction.detRuleSatisfied, windowLabels: cloneJson(labels) });
    review = { status: 'pending', reviewId, timestamp, request, missingConfig: templateMissing ? ['reviewPromptTemplate'] : [] };
  }
  return {
    state: nextState,
    decision: {
      timestamp,
      reviewEnabled,
      gate,
      action: cloneJson(pendingAction),
      review,
      windowLabels: labels
    }
  };
}

export function resolvePendingReview(state, reviewId, reviewResult, options = {}) {
  if (typeof reviewId !== 'string' || reviewId.length === 0) throw new Error('reviewId must be a non-empty string');
  if (!isPlainObject(state)) throw new Error('state must be an object');
  validateReviewResult(reviewResult);
  if (!state.pendingReviews || !hasOwn(state.pendingReviews, reviewId)) {
    return { state, resolved: false, action: null, windowLabels: null, review: { status: 'blocked', reviewId, timestamp: null, error: 'unknown-review-id' } };
  }
  const pending = state.pendingReviews[reviewId];
  const deliveryMap = options && options.deliveryMap !== undefined ? validateDeliveryMap(options.deliveryMap) : null;
  const baseAction = cloneJson(pending.pendingAction);
  const delivery = resolveDelivery(reviewResult.urgency, baseAction, deliveryMap);
  const reviewRecords = [...(state.reviewRecords || [])];
  const actionRecords = [...(state.actionRecords || [])];
  if (!delivery.ok) {
    const nextState = {
      ...state,
      reviewRecords: reviewRecords.map((record) => record.reviewId === reviewId ? { ...record, status: 'blocked', urgency: reviewResult.urgency, reason: reviewResult.reason === undefined ? null : reviewResult.reason, missingConfig: [delivery.missing], send: baseAction.send } : record),
      actionRecords: actionRecords.map((record) => record.reviewId === reviewId ? { ...record, status: 'blocked', urgency: baseAction.urgency, send: baseAction.send, missingConfig: [delivery.missing] } : record)
    };
    return {
      state: nextState,
      resolved: false,
      action: baseAction,
      windowLabels: cloneJson(pending.windowLabels),
      review: { status: 'blocked', reviewId, timestamp: pending.timestamp, missingConfig: [delivery.missing], result: cloneJson(reviewResult) }
    };
  }
  const pendingReviews = { ...state.pendingReviews };
  delete pendingReviews[reviewId];
  const appliedAction = { ...baseAction, urgency: reviewResult.urgency, send: delivery.send, urgencyReviewId: reviewId };
  const nextState = {
    ...state,
    pendingReviews,
    reviewRecords: reviewRecords.map((record) => record.reviewId === reviewId ? { ...record, status: 'applied', urgency: reviewResult.urgency, reason: reviewResult.reason === undefined ? null : reviewResult.reason, send: delivery.send, deliverySource: delivery.source } : record),
    actionRecords: actionRecords.map((record) => record.reviewId === reviewId ? { ...record, status: 'applied', urgency: reviewResult.urgency, send: delivery.send, changedFromBaseline: delivery.send !== baseAction.send, deliverySource: delivery.source } : record)
  };
  return {
    state: nextState,
    resolved: true,
    action: appliedAction,
    windowLabels: cloneJson(pending.windowLabels),
    review: {
      status: 'applied',
      reviewId,
      timestamp: pending.timestamp,
      urgency: reviewResult.urgency,
      send: delivery.send,
      deliverySource: delivery.source,
      urgencyChanged: String(reviewResult.urgency) !== String(baseAction.urgency),
      sendChanged: delivery.send !== baseAction.send,
      result: cloneJson(reviewResult)
    }
  };
}

function blockPendingReview(state, reviewId, missingConfig, error) {
  const patch = (record) => {
    if (record.reviewId !== reviewId) return record;
    const updated = { ...record, status: 'blocked' };
    if (missingConfig) updated.missingConfig = missingConfig;
    if (error) updated.error = error;
    return updated;
  };
  return { ...state, reviewRecords: (state.reviewRecords || []).map(patch), actionRecords: (state.actionRecords || []).map(patch) };
}

function extractWindowPayload(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data;
  if (!data || typeof data !== 'object') return null;
  if (event.type === 'state-change-gated-urgency-review/window' && data.window && data.pendingAction) return data;
  const nested = data.stateChangeGatedUrgencyReview;
  if (nested && typeof nested === 'object' && nested.window && nested.pendingAction) return nested;
  return null;
}

function sessionPart(session) {
  let id = null;
  if (session && session.id !== undefined && session.id !== null) id = session.id;
  else if (session && session.sessionId !== undefined && session.sessionId !== null) id = session.sessionId;
  return id === null ? 'no-session' : 'session:' + String(id);
}

function makeStateKey(session, streamId) {
  return sessionPart(session) + ':stream:' + streamId;
}

function formatResponse(phase, streamId, review, action, windowLabels, state, timestamp, gate, reviewEnabled) {
  return {
    streamId,
    phase,
    timestamp: timestamp === undefined ? null : timestamp,
    reviewEnabled: reviewEnabled === undefined ? null : reviewEnabled,
    gateDecision: gate === undefined ? null : gate,
    windowLabels: windowLabels === undefined || windowLabels === null ? null : cloneJson(windowLabels),
    action: action === undefined || action === null ? null : cloneJson(action),
    review: review === undefined || review === null ? null : cloneJson(review),
    trackingState: publicTrackingState(state),
    records: {
      review: cloneJson(state.reviewRecords || []),
      action: cloneJson(state.actionRecords || [])
    }
  };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const baseConfig = config || {};
  const handleWindow = async (session, args) => {
    validateWindowArgs(args);
    const streamId = args.streamId === undefined ? 'default' : args.streamId;
    const key = makeStateKey(session, streamId);
    let state = states.get(key);
    if (!state) state = createState(key);
    const callConfig = { ...baseConfig };
    if (args.reviewPromptTemplate !== undefined) callConfig.reviewPromptTemplate = args.reviewPromptTemplate;
    if (args.deliveryMap !== undefined) callConfig.deliveryMap = args.deliveryMap;
    const reviewId = globalThis.crypto.randomUUID();
    const out = processWindow(state, args.window, args.pendingAction, callConfig, { reviewId, reviewEnabled: args.reviewEnabled });
    state = out.state;
    let decision = out.decision;
    if (decision.gate.triggered && decision.review && decision.review.status === 'pending') {
      const reviewer = baseConfig.reviewer;
      if (typeof reviewer === 'function') {
        const template = args.reviewPromptTemplate !== undefined ? args.reviewPromptTemplate : baseConfig.reviewPromptTemplate;
        if (typeof template !== 'string' || template.length === 0) {
          state = blockPendingReview(state, decision.review.reviewId, ['reviewPromptTemplate']);
          decision.review = { ...decision.review, status: 'blocked', missingConfig: ['reviewPromptTemplate'] };
        } else {
          try {
            const request = decision.review.request;
            const reviewResult = await reviewer({
              reviewId: decision.review.reviewId,
              reviewPromptTemplate: template,
              structuredSummary: { currentWindow: request.currentWindow, pastFiveMinutes: request.pastFiveMinutes, tracking: request.tracking, reasons: request.reasons },
              currentWindow: request.currentWindow,
              pastFiveMinutes: request.pastFiveMinutes,
              tracking: request.tracking,
              reasons: request.reasons,
              pendingAction: request.pendingAction
            });
            const resolved = resolvePendingReview(state, decision.review.reviewId, reviewResult, { deliveryMap: args.deliveryMap !== undefined ? args.deliveryMap : baseConfig.deliveryMap });
            state = resolved.state;
            decision.action = resolved.action;
            decision.review = { ...decision.review, ...resolved.review, request: decision.review.request };
          } catch (err) {
            const message = err && err.message ? String(err.message) : 'reviewer-error';
            state = blockPendingReview(state, decision.review.reviewId, null, message);
            decision.review = { ...decision.review, status: 'blocked', error: message };
          }
        }
      }
    }
    states.set(key, state);
    return formatResponse('window', streamId, decision.review, decision.action, decision.windowLabels, state, decision.timestamp, decision.gate, decision.reviewEnabled);
  };
  const handleReview = (session, args) => {
    validateReviewArgs(args);
    const streamId = args.streamId === undefined ? 'default' : args.streamId;
    const key = makeStateKey(session, streamId);
    const state = states.get(key) || createState(key);
    const deliveryMap = args.deliveryMap !== undefined ? args.deliveryMap : baseConfig.deliveryMap;
    const resolved = resolvePendingReview(state, args.reviewId, args.reviewResult, { deliveryMap });
    states.set(key, resolved.state);
    const timestamp = resolved.review && resolved.review.timestamp !== undefined ? resolved.review.timestamp : null;
    return formatResponse('review', streamId, resolved.review, resolved.action, resolved.windowLabels, resolved.state, timestamp, null, null);
  };
  ctx.tools.register({
    name: toolName,
    description: 'State-change gated urgency review: updates per-stream cardiac window tracking and triggers a review only on abnormal state changes or the fixed re-review period; resolves a pending review to adjust action urgency and delivery without changing detection labels.',
    parameters: {
      type: 'object',
      properties: {
        phase: { type: 'string', enum: ['window', 'review'] },
        streamId: { type: 'string' },
        window: {
          type: 'object',
          properties: {
            timestamp: { type: 'number' },
            hrBpm: { type: 'number' },
            af: { type: 'boolean' },
            abnormal: { type: 'boolean' },
            irregular: { type: 'boolean' },
            afScore: { type: 'number' },
            aflScore: { type: 'number' }
          },
          required: ['timestamp', 'hrBpm', 'af']
        },
        pendingAction: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            urgency: { type: ['string', 'number'] },
            send: { type: 'boolean' },
            detRuleSatisfied: { type: 'boolean' }
          },
          required: ['id', 'urgency', 'send', 'detRuleSatisfied']
        },
        reviewEnabled: { type: 'boolean' },
        reviewId: { type: 'string' },
        reviewResult: {
          type: 'object',
          properties: {
            urgency: { type: ['string', 'number'] },
            reason: { type: 'string' }
          },
          required: ['urgency']
        },
        deliveryMap: { type: 'object', additionalProperties: { type: 'boolean' } },
        reviewPromptTemplate: { type: 'string' }
      },
      required: ['phase']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args)) throw new Error('arguments must be an object');
      if (args.phase === 'window') return await handleWindow(exec && exec.agent ? exec.agent.session : null, args);
      if (args.phase === 'review') return handleReview(exec && exec.agent ? exec.agent.session : null, args);
      throw new Error('phase must be window or review');
    }
  });
  ctx.on('session/event', async (session, event) => {
    try {
      const payload = extractWindowPayload(event);
      if (!payload) return;
      validateWindowArgs(payload);
      await handleWindow(session, payload);
    } catch (_err) {
      return;
    }
  });
  ctx.effect(() => () => {
    states.clear();
  });
}