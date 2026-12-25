// LOCKED: false
export const name = 'medpao-self-correction-loop-control';
export const inject = ['tools'];

export function parseLoopLimit(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
  return value;
}

export function normalizeConcepts(values) {
  if (!Array.isArray(values)) return null;
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') return null;
    const item = value.trim();
    if (item.length > 0 && !out.includes(item)) out.push(item);
  }
  return out;
}

function normalizeSections(values) {
  return normalizeConcepts(values);
}

export function isCovered(targetConcepts, currentFindings) {
  const target = normalizeConcepts(targetConcepts);
  const current = normalizeConcepts(currentFindings);
  if (target === null || current === null) return false;
  const present = new Set(current);
  return target.every((item) => present.has(item));
}

export function buildRewritePrompt(sections) {
  const unique = normalizeSections(sections);
  if (unique === null || unique.length === 0) return null;
  return 'Re-Plan/Act: rewrite only the sections with discrepancies: ' + unique.join(', ') + '. Keep all other sections unchanged and proceed to the next check.';
}

export function evaluateSelfCorrection(input, loopLimit) {
  const limit = parseLoopLimit(loopLimit);
  if (limit === null) {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'missing_or_invalid_loop_limit', missingConfig: 'loopLimit' };
  }
  if (input === null || typeof input !== 'object') {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'invalid_input' };
  }
  const target = normalizeConcepts(input.targetConcepts);
  const current = normalizeConcepts(input.currentFindings);
  if (target === null || current === null) {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'invalid_concept_sets' };
  }
  if (typeof input.disprepancy !== 'boolean') {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'invalid_discrepancy_marker' };
  }
  if (!Number.isSafeInteger(input.iterationCount) || input.iterationCount < 0) {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'invalid_iteration_count' };
  }
  if (typeof input.reportText !== 'string' || input.reportText.trim().length === 0) {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'empty_report_text' };
  }
  const count = input.iterationCount;
  if (isCovered(target, current)) {
    return { action: 'handback', triggered: false, delivered: false, handedBack: true, reason: 'target_covered', iterationCount: count };
  }
  if (count >= limit) {
    return { action: 'handback', triggered: false, delivered: false, handedBack: true, reason: 'iteration_limit', iterationCount: count };
  }
  if (input.disprepancy === false) {
    return { action: 'handback', triggered: false, delivered: false, handedBack: true, reason: 'no_discrepancy', iterationCount: count };
  }
  const sections = normalizeSections(input.discrepancySections);
  if (sections === null) {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'invalid_discrepancy_sections' };
  }
  if (sections.length === 0) {
    return { action: 'blocked', triggered: false, delivered: false, reason: 'missing_discrepancy_sections' };
  }
  const prompt = buildRewritePrompt(sections);
  return {
    action: 'replan_act',
    triggered: true,
    delivered: false,
    handedBack: false,
    reason: 'discrepancy_unresolved',
    iterationCount: count,
    nextIteration: count + 1,
    sectionIds: sections,
    prompt
  };
}

export function resolveIterationCount(state, inputCount) {
  if (state && Number.isSafeInteger(state.iterationCount) && state.iterationCount >= 0) return state.iterationCount;
  return inputCount;
}

export function nextSelfCorrectionState(previousState, decision, loopId) {
  if (decision && decision.action === 'replan_act') {
    return { loopId: loopId ?? previousState?.loopId ?? null, iterationCount: decision.nextIteration };
  }
  if (decision && decision.action === 'handback') return null;
  return previousState ?? null;
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const sessionLimitBySession = new Map();
  let hostLimit = parseLoopLimit(config?.loopLimit);

  const blocked = (reason, loopId, extra = {}) => ({
    action: 'blocked', triggered: false, delivered: false, reason, loopId, ...extra
  });

  ctx.effect(() => () => {
    states.clear();
    sessionLimitBySession.clear();
  });

  ctx.tools.register({
    name: 'medpao_self_correction_config',
    description: 'Configure the loopLimit explicitly for the self-correction controller. No default is applied. With sessionId the limit is scoped to that session; otherwise it applies to this host plugin instance.',
    parameters: {
      type: 'object',
      properties: {
        loopLimit: { type: 'integer', minimum: 1 },
        sessionId: { type: 'string' }
      },
      required: ['loopLimit']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const limit = parseLoopLimit(args.loopLimit);
      if (limit === null) return { ok: false, reason: 'invalid_loop_limit' };
      const hasSession = args.sessionId !== undefined;
      const sessionId = hasSession && typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
      if (hasSession && sessionId.length === 0) return { ok: false, reason: 'invalid_session_id' };
      if (hasSession) sessionLimitBySession.set(sessionId, limit);
      else hostLimit = limit;
      return hasSession
        ? { ok: true, scope: 'session', sessionId, loopLimit: limit }
        : { ok: true, scope: 'host', loopLimit: limit };
    }
  });

  ctx.tools.register({
    name: 'medpao_self_correction_step',
    description: 'Judge one checker result for the self-correction loop. On unresolved discrepancy below loopLimit, append a targeted Re-Plan/Act rewrite prompt as a real user/message to the current session and advance the loop state. Otherwise clear state and hand control back without appending a prompt.',
    parameters: {
      type: 'object',
      properties: {
        loopId: { type: 'string' },
        reportText: { type: 'string' },
        targetConcepts: { type: 'array', items: { type: 'string' } },
        currentFindings: { type: 'array', items: { type: 'string' } },
        disprepancy: { type: 'boolean' },
        discrepancySections: { type: 'array', items: { type: 'string' } },
        iterationCount: { type: 'integer', minimum: 0 }
      },
      required: ['loopId', 'reportText', 'targetConcepts', 'currentFindings', 'discrepancy', 'discrepancySections', 'iterationCount']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (typeof args.loopId !== 'string' || args.loopId.trim().length === 0) return blocked('invalid_loop_id', args.loopId);
      const loopId = args.loopId.trim();
      const agent = exec?.agent;
      const session = agent?.session;
      const sessionId = typeof session?.id === 'string' && session.id.length > 0
        ? session.id
        : (typeof agent?.id === 'string' && agent.id.length > 0 ? agent.id : null);
      if (sessionId === null) return blocked('no_active_session', loopId);
      const loopKey = sessionId + '\u0000' + loopId;
      const previous = states.get(loopKey);
      const currentCount = resolveIterationCount(previous, args.iterationCount);
      const limit = sessionLimitBySession.has(sessionId) ? sessionLimitBySession.get(sessionId) : hostLimit;
      const decision = evaluateSelfCorrection({ ...args, iterationCount: currentCount }, limit);
      if (decision.action === 'blocked') return { ...decision, loopId };
      if (decision.action === 'handback') {
        states.delete(loopKey);
        return { ...decision, loopId };
      }
      if (session === null || typeof session.append !== 'function') return blocked('no_active_session', loopId);
      const message = {
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: decision.prompt }]
      };
      try {
        await session.append('user/message', message, { surfaceOp: 'append' });
      } catch (_error) {
        return blocked('session_append_failed', loopId);
      }
      const nextState = nextSelfCorrectionState(previous, decision, loopId);
      if (nextState === null) states.delete(loopKey);
      else states.set(loopKey, nextState);
      return {
        action: 'replan_act',
        triggered: true,
        delivered: true,
        handedBack: false,
        reason: decision.reason,
        loopId,
        iterationCount: decision.iterationCount,
        nextIteration: decision.nextIteration,
        prompt: decision.prompt
      };
    }
  });
}
