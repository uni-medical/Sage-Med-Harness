// LOCKED: false
export const name = 'crc-risk-router';
export const inject = ['tools', 'agents', 'sessionQuery'];

function isFinite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeId(value) {
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value);
    if (text.length > 0) return text;
  }
  return null;
}

export function acceptOrEscalate(riskScore, threshold) {
  if (!isFinite(riskScore)) throw new Error('riskScore must be a finite number');
  if (!isFinite(threshold)) throw new Error('threshold must be a finite number');
  return riskScore <= threshold ? 'accept' : 'escalate';
}

function hasOwn(object, key) {
  return object !== null && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key);
}

function resolveThreshold(findingId, policy) {
  const table = policy.thresholds;
  if (table !== null && table !== undefined && hasOwn(table, findingId)) {
    const value = table[findingId];
    if (!isFinite(value)) throw new Error('threshold for finding ' + findingId + ' must be a finite number');
    return value;
  }
  if (isFinite(policy.threshold)) return policy.threshold;
  return null;
}

function resolveRiskScore(finding, policy) {
  if (finding.riskScore !== undefined) {
    if (!isFinite(finding.riskScore)) throw new Error('riskScore must be a finite number');
    return finding.riskScore;
  }
  if (typeof policy.riskModel === 'function') {
    const score = policy.riskModel(finding.signals === undefined ? finding : finding.signals, finding);
    if (!isFinite(score)) throw new Error('riskModel must return a finite number');
    return score;
  }
  return null;
}

export function routeFinding(input) {
  if (input === null || input === undefined || typeof input !== 'object') throw new Error('input object is required');
  const finding = input.finding;
  const policy = input.policy;
  if (finding === null || finding === undefined || typeof finding !== 'object' || Array.isArray(finding)) throw new Error('finding object is required');
  if (policy === null || policy === undefined || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('policy object is required');
  if (policy.enabled === false) return { routed: false, enabled: false, reason: 'disabled' };
  const findingId = normalizeId(finding.findingId ?? finding.finding_id ?? finding.id ?? finding.d);
  if (findingId === null) return { routed: false, enabled: true, reason: 'missing_finding_id' };
  const riskScore = resolveRiskScore(finding, policy);
  if (riskScore === null) return { routed: false, enabled: true, findingId: findingId, reason: 'missing_risk_score' };
  const threshold = resolveThreshold(findingId, policy);
  if (threshold === null) return { routed: false, enabled: true, findingId: findingId, riskScore: riskScore, reason: 'missing_threshold' };
  const action = acceptOrEscalate(riskScore, threshold);
  return { routed: true, enabled: true, findingId: findingId, riskScore: riskScore, threshold: threshold, action: action, autonomousAccepted: action === 'accept', escalate: action === 'escalate' };
}

export function evaluateFindings(findings, policy) {
  const list = Array.isArray(findings) ? findings : [];
  const results = [];
  for (const finding of list) {
    try {
      results.push(routeFinding({ finding: finding, policy: policy }));
    } catch (error) {
      results.push({ routed: false, enabled: policy?.enabled !== false, reason: 'invalid_finding', error: error instanceof Error ? error.message : String(error) });
    }
  }
  const escalations = results.filter(item => item.routed === true && item.action === 'escalate');
  return { results: results, escalations: escalations };
}

export function extractFindings(event) {
  if (event === null || event === undefined || typeof event !== 'object') return [];
  const candidates = [event.findings, event.payload?.findings, event.data?.findings, event.result?.findings, event.payload?.result?.findings];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  const singles = [event.payload, event.result, event];
  for (const single of singles) {
    if (single === null || single === undefined || typeof single !== 'object' || Array.isArray(single)) continue;
    const explicitFinding = single.findingId !== undefined || single.finding_id !== undefined;
    const riskyId = single.id !== undefined && (single.riskScore !== undefined || single.signals !== undefined);
    if (explicitFinding || riskyId) return [single];
  }
  return [];
}

export function buildPolicy(config = {}) {
  const source = config !== null && config !== undefined && typeof config === 'object' ? config : {};
  const rawThresholds = source.thresholds;
  let thresholds = null;
  if (rawThresholds !== null && rawThresholds !== undefined && typeof rawThresholds === 'object' && !Array.isArray(rawThresholds)) {
    thresholds = Object.freeze(Object.assign({}, rawThresholds));
  }
  const rawTypes = source.stepEvents;
  const filteredTypes = Array.isArray(rawTypes) ? rawTypes.filter(type => typeof type === 'string' && type.length > 0) : [];
  const rawMaxReviews = source.maxReviewRequestsPerSession;
  const rawMaxSessions = source.maxSessions;
  const policy = {
    enabled: source.enabled !== false,
    thresholds: thresholds,
    threshold: isFinite(source.threshold) ? source.threshold : 0.5,
    riskModel: typeof source.riskModel === 'function' ? source.riskModel : null,
    stepEvents: filteredTypes.length > 0 ? filteredTypes : ['step/end'],
    maxReviewRequestsPerSession: isFinite(rawMaxReviews) && rawMaxReviews >= 0 ? Math.floor(rawMaxReviews) : 8,
    maxSessions: isFinite(rawMaxSessions) && rawMaxSessions > 0 ? Math.floor(rawMaxSessions) : 128
  };
  return Object.freeze(policy);
}

function isStepEvent(event, policy) {
  return event !== null && event !== undefined && typeof event === 'object' && policy.stepEvents.includes(event.type);
}

function sessionIdOf(session, event) {
  return normalizeId(session?.id ?? session?.sessionId ?? event?.sessionId);
}

function getSessionState(sessions, sessionId, maxSessions) {
  let state = sessions.get(sessionId);
  if (state === undefined) {
    if (sessions.size >= maxSessions) {
      const first = sessions.keys().next();
      if (!first.done) sessions.delete(first.value);
    }
    state = { seenKeys: new Set(), reviewCount: 0 };
    sessions.set(sessionId, state);
  }
  return state;
}

function stepDedupKey(event) {
  return normalizeId(event.stepId ?? event.stepIndex ?? event.index ?? event.id ?? event.turnId ?? event.stepSeq);
}

async function appendReview(session, sessionId, escalations, policy, sessions) {
  if (session === null || session === undefined || typeof session.append !== 'function') {
    return { requested: false, reason: 'no_session' };
  }
  const state = getSessionState(sessions, sessionId, policy.maxSessions);
  if (state.reviewCount >= policy.maxReviewRequestsPerSession) {
    return { requested: false, reason: 'review_limit_reached' };
  }
  const routeId = globalThis.crypto.randomUUID();
  const items = escalations.map(item => 'finding ' + item.findingId + ' (riskScore=' + item.riskScore + ', threshold=' + item.threshold + ')').join('; ');
  const text = 'CRC-Router escalation review request [' + routeId + ']: ' + items + '. This finding was not accepted autonomously; route to additional review.';
  await session.append('user/message', {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: text }]
  }, { surfaceOp: 'append' });
  state.reviewCount += 1;
  return { requested: true, routeId: routeId };
}

async function handleSessionEvent(session, event, policy, sessions) {
  if (policy.enabled === false) return;
  if (!isStepEvent(event, policy)) return;
  const findings = extractFindings(event);
  if (findings.length === 0) return;
  const sessionId = sessionIdOf(session, event);
  if (sessionId === null) return;
  const state = getSessionState(sessions, sessionId, policy.maxSessions);
  const key = stepDedupKey(event);
  if (key !== null) {
    const fullKey = sessionId + '|' + key;
    if (state.seenKeys.has(fullKey)) return;
    state.seenKeys.add(fullKey);
    if (state.seenKeys.size > 256) {
      const first = state.seenKeys.values().next();
      if (!first.done) state.seenKeys.delete(first.value);
    }
  }
  const evaluated = evaluateFindings(findings, policy);
  if (evaluated.escalations.length === 0) return;
  await appendReview(session, sessionId, evaluated.escalations, policy, sessions);
}

export function apply(ctx, config = {}) {
  const policy = buildPolicy(config);
  const sessions = new Map();
  const execute = async (args, exec) => {
    if (args === null || args === undefined || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments object is required');
    if (typeof args.findingId !== 'string' || args.findingId.length === 0) throw new Error('findingId must be a non-empty string');
    if (args.riskScore !== undefined && !isFinite(args.riskScore)) throw new Error('riskScore must be a finite number');
    if (args.signals !== undefined && (args.signals === null || typeof args.signals !== 'object' || Array.isArray(args.signals))) throw new Error('signals must be an object');
    const finding = { findingId: args.findingId };
    if (args.riskScore !== undefined) finding.riskScore = args.riskScore;
    if (args.signals !== undefined) finding.signals = args.signals;
    const routed = routeFinding({ finding: finding, policy: policy });
    if (routed.routed !== true) return routed;
    if (routed.action !== 'escalate') {
      return Object.assign({}, routed, { reviewRequested: false });
    }
    const session = exec?.agent?.session ?? null;
    const sessionId = sessionIdOf(session, null);
    if (session === null || sessionId === null) {
      return Object.assign({}, routed, { reviewRequested: false, reviewReason: 'no_session' });
    }
    try {
      const appended = await appendReview(session, sessionId, [routed], policy, sessions);
      const result = Object.assign({}, routed, { reviewRequested: appended.requested });
      if (appended.routeId !== undefined) result.reviewRouteId = appended.routeId;
      if (appended.reason !== undefined) result.reviewReason = appended.reason;
      return result;
    } catch (error) {
      return Object.assign({}, routed, { reviewRequested: false, reviewReason: 'append_failed', reviewError: error instanceof Error ? error.message : String(error) });
    }
  };
  ctx.tools.register({
    name: 'crcRouter_route',
    description: 'Evaluate the CRC accept/escalate risk route for one finding using fixed deployment thresholds. If escalated, append a review request to the current agent session.',
    parameters: {
      type: 'object',
      properties: {
        findingId: { type: 'string', description: 'Finding identifier d.' },
        riskScore: { type: 'number', description: 'Precomputed r_theta,d score; optional when config.riskModel is supplied.' },
        signals: { type: 'object', description: 'Optional uncertainty or distribution anomaly signals passed to config.riskModel.' }
      },
      required: ['findingId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: execute
  });
  const onSessionEvent = (session, event) => {
    handleSessionEvent(session, event, policy, sessions).catch(() => {});
  };
  ctx.on('session/event', onSessionEvent, { global: true });
  ctx.effect(() => () => { sessions.clear(); });
}
