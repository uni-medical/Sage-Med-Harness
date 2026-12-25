// LOCKED: false
export const name = 'round-loop-feedback';
export const inject = ['tools'];
export const applyRoundEndToolName = 'roundLoopFeedback_applyRoundEnd';

function isRecord(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function hasText(v) { return typeof v === 'string' && v.trim().length > 0; }
function positiveInt(v) { return Number.isInteger(v) && v >= 1; }

function invalidResult(errors) {
  return { ok: false, errors: errors, issues: [], round: null, maxRounds: null, agents: [], allAgree: false, openNextRound: false, nextRound: null, requestReview: false, reason: 'invalidRoundState', agentFeedback: null, feedbackGenerated: false };
}

function disabledResult() {
  return { ok: true, enabled: false, errors: [], issues: ['pluginDisabled'], round: null, maxRounds: null, agents: [], allAgree: false, openNextRound: false, nextRound: null, requestReview: false, reason: 'pluginDisabled', agentFeedback: null, feedbackGenerated: false };
}

export function computeRoundTransition(state, config = {}) {
  if (!isRecord(state)) return invalidResult(['invalidState']);
  if (state.discourse === undefined && state.discource !== undefined) state = { ...state, discourse: state.discource };
  if (!isRecord(config)) config = {};
  const errs = [];
  if (!positiveInt(state.round)) errs.push('invalidRound');
  if (typeof state.consensus !== 'boolean') errs.push('invalidConsensus');
  if (typeof state.divergence !== 'boolean') errs.push('invalidDivergence');
  const ca = state.continueAgreement;
  let agents = [];
  if (!isRecord(ca)) errs.push('invalidContinueAgreement');
  else {
    agents = Object.keys(ca);
    if (agents.length === 0) errs.push('emptyContinueAgreement');
    for (const a of agents) if (typeof ca[a] !== 'boolean') errs.push('invalidContinueAgreementValue:' + a);
  }
  let maxRounds = null;
  const hasStateMax = state.maxRounds !== undefined && state.maxRounds !== null;
  const hasCfgMax = config.maxRounds !== undefined && config.maxRounds !== null;
  if (hasStateMax) {
    if (!positiveInt(state.maxRounds)) errs.push('invalidStateMaxRounds');
    else maxRounds = state.maxRounds;
  } else if (hasCfgMax) {
    if (!positiveInt(config.maxRounds)) errs.push('invalidConfigMaxRounds');
    else maxRounds = config.maxRounds;
  }
  if (errs.length > 0) return invalidResult(errs);
  const issues = [];
  if (!hasStateMax && !hasCfgMax) issues.push('missingMaxRounds');
  if (state.divergence === true && !hasText(state.discourse)) issues.push('missingDiscourse');
  const allAgree = agents.every((a) => ca[a] === true);
  const consensus = state.consensus;
  let openNextRound = false;
  let reason = '';
  if (consensus) reason = 'consensusReached';
  else if (!allAgree) reason = 'continueNotUnanimous';
  else if (maxRounds === null) reason = 'missingMaxRounds';
  else if (state.round >= maxRounds) reason = 'maxRoundsReached';
  else { openNextRound = true; reason = 'openNextRound'; }
  const requestReview = state.divergence === true;
  return { ok: true, errors: [], issues, round: state.round, maxRounds, agents, allAgree, consensus, divergence: state.divergence, openNextRound, nextRound: openNextRound ? state.round + 1 : null, requestReview, reason };
}

export function normalizeFeedback(agentIds, raw) {
  const items = [];
  const missing = [];
  for (const id of agentIds) {
    let text;
    if (Array.isArray(raw)) {
      const hit = raw.find((entry) => isRecord(entry) && entry.agentId === id);
      text = hit === undefined ? undefined : hit.feedback;
    } else if (isRecord(raw)) {
      text = raw[id];
    }
    if (!hasText(text)) missing.push(id);
    else items.push({ agentId: id, feedback: text });
  }
  return { ok: missing.length === 0, items: missing.length === 0 ? items : [], missing };
}

export async function runRoundEnd(state, config = {}, reviewerOverride) {
  if (isRecord(state) && state.discourse === undefined && state.discource !== undefined) state = { ...state, discourse: state.discource };
  const decision = computeRoundTransition(state, config);
  if (!decision.ok) return { ...decision, agentFeedback: null, feedbackGenerated: false };
  const issues = [...decision.issues];
  let agentFeedback = null;
  if (decision.requestReview) {
    const reviewer = typeof reviewerOverride === 'function' ? reviewerOverride : (isRecord(config) && typeof config.reviewer === 'function' ? config.reviewer : null);
    if (!hasText(state.discourse)) {
      // missingDiscourse is already recorded by computeRoundTransition.
    } else if (!reviewer) {
      issues.push('missingReviewer');
    } else {
      try {
        const raw = await reviewer({ round: decision.round, discourse: state.discourse, agents: decision.agents, consensus: decision.consensus, divergence: true });
        const norm = normalizeFeedback(decision.agents, raw);
        if (!norm.ok) issues.push('incompleteReviewerFeedback');
        else agentFeedback = norm.items;
      } catch (err) {
        issues.push('reviewerError');
      }
    }
  }
  return { ...decision, issues, agentFeedback, feedbackGenerated: agentFeedback !== null };
}

export function createRoundLoopController(config = {}) {
  const cfg = isRecord(config) ? config : {};
  return {
    active: true,
    config: cfg,
    pending: new Map(),
    async processRoundEnd(state) {
      if (!this.active) return disabledResult();
      const result = await runRoundEnd(state, this.config);
      return { ...result, enabled: true };
    }
  };
}

async function applyRoundEnd(state, session, controller) {
  if (isRecord(state) && state.discourse === undefined && state.discource !== undefined) state = { ...state, discourse: state.discource };
  const result = await controller.processRoundEnd(state);
  if (!result.enabled || !result.ok) return { ...result, nextRoundRequest: null, nextRoundOpen: false };
  if (!result.openNextRound) return { ...result, nextRoundRequest: null, nextRoundOpen: false };
  if (!session || typeof session.append !== 'function' || typeof session.id !== 'string') {
    return { ...result, issues: [...result.issues, 'missingSession'], nextRoundRequest: null, nextRoundOpen: false };
  }
  const nextRoundRequest = {
    round: result.nextRound,
    previousRound: result.round,
    maxRounds: result.maxRounds,
    sessionId: session.id,
    canReadPreviousConversation: true,
    previousConversation: hasText(state.discourse) ? state.discourse : null
  };
  const text = '[round-loop-feedback] synthetic next-round request: round ' + result.nextRound + ' of ' + result.maxRounds + '; previous round ' + result.round + ' remains readable in this session history.';
  try {
    await session.append('user/message', {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }]
    }, { surfaceOp: 'append' });
    return { ...result, nextRoundRequest, nextRoundOpen: true };
  } catch (err) {
    return { ...result, issues: [...result.issues, 'appendFailed'], nextRoundRequest: null, nextRoundOpen: false };
  }
}

export function apply(ctx, config = {}) {
  const controller = createRoundLoopController(config === undefined || config === null ? {} : config);

  ctx.tools.register({
    name: applyRoundEndToolName,
    description: 'Abstract discussion round-end control. Opens the next round when consensus is absent, every agent agrees to continue, and round < maxRounds. Requests per-agent reviewer feedback when divergence is true. maxRounds and reviewer are host-supplied.',
    parameters: {
      type: 'object',
      properties: {
        state: {
          type: 'object',
          properties: {
            round: { type: 'integer', minimum: 1 },
            maxRounds: { type: 'integer', minimum: 1 },
            consensus: { type: 'boolean' },
            continueAgreement: { type: 'object', additionalProperties: { type: 'boolean' } },
            divergence: { type: 'boolean' },
            discource: { type: 'string' }
          },
          required: ['round', 'consensus', 'continueAgreement', 'divergence'],
          additionalProperties: false
        },
        atTurnEnd: { type: 'boolean' }
      },
      required: ['state']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isRecord(args) || !isRecord(args.state) || !positiveInt(args.state.round)) {
        throw new Error('invalidToolArguments:state.round');
      }
      const session = exec === undefined || exec === null || exec.agent === undefined || exec.agent === null ? undefined : exec.agent.session;
      if (!session || typeof session.id !== 'string') {
        return { accepted: false, mode: 'rejected', reason: 'missingSession', issues: ['missingSession'], openNextRound: false, nextRound: null, nextRoundRequest: null, nextRoundOpen: false, requestReview: false, agentFeedback: null, feedbackGenerated: false };
      }
      if (!controller.active) {
        return { ...disabledResult(), accepted: false, mode: 'rejected', sessionId: session.id, nextRoundRequest: null, nextRoundOpen: false };
      }
      if (args.atTurnEnd === true) {
        const pre = computeRoundTransition(args.state, controller.config);
        if (!pre.ok) {
          return { accepted: false, mode: 'rejected', errors: pre.errors, openNextRound: false, nextRound: null, nextRoundRequest: null, nextRoundOpen: false, requestReview: false, agentFeedback: null, feedbackGenerated: false };
        }
        controller.pending.set(session.id, args.state);
        return { accepted: true, mode: 'queuedAtTurnEnd', sessionId: session.id };
      }
      const result = await applyRoundEnd(args.state, session, controller);
      if (!result.ok) return { accepted: false, mode: 'rejected', sessionId: session.id, ...result };
      return { accepted: true, mode: 'immediate', sessionId: session.id, ...result };
    }
  });

  ctx.on('session/event', async (session, event) => {
    if (!controller.active || !session || typeof session.id !== 'string') return;
    if (!event || event.type !== 'turn/end') return;
    const state = controller.pending.get(session.id);
    if (!state) return;
    controller.pending.delete(session.id);
    const res = await applyRoundEnd(state, session, controller);
    if (isRecord(controller.config) && typeof controller.config.onResult === 'function') {
      try {
        await controller.config.onResult(res, session);
      } catch (err) {
        // Host result callback failure must not fabricate a result or alter the decision.
      }
    }
  }, { global: true });

  ctx.effect(() => () => {
    controller.active = false;
    controller.pending.clear();
  });
}
