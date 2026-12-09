// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'radiology-step-loop';
export const inject = ['tools'];

const SERVICE_NAME = 'radiologyStepLoop';
const DEFAULT_MAX_TOOL_CALLS = 40;
const DEFAULT_MAX_REVISIONS = 2;
const COMPLETION_TOOL = 'report_completion';

const OUTCOME = Object.freeze({
  RUNNING: 'running',
  COMPLETED: 'completed',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  REVISIONS_EXHAUSTED: 'revisions_exhausted',
  GATE_UNAVAILABLE: 'gate_unavailable',
  ABORTED: 'aborted',
});

const FAILURE_OUTCOMES = new Set([
  OUTCOME.BUDGET_EXHAUSTED,
  OUTCOME.REVISIONS_EXHAUSTED,
  OUTCOME.GATE_UNAVAILABLE,
  OUTCOME.ABORTED,
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePositiveInt(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function assertToolName(tool) {
  if (typeof tool !== 'string' || tool.length === 0) {
    throw new TypeError('step.tool must be a non-empty string');
  }
}

/**
 * Pure decision function for one proposed step.
 *
 * state: { toolCalls, revisions, completed, outcome }
 * step:  { tool, mutating, revisionOf }
 *
 * Returns { action, reasonCode, state } where action is one of
 * 'execute' | 'blocked' | 'complete' | 'reject'.
 */
export function decideStep(state, step, options = {}) {
  const maxToolCalls = normalizePositiveInt(options.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 'maxToolCalls');
  const maxRevisions = normalizePositiveInt(options.maxRevisions, DEFAULT_MAX_REVISIONS, 'maxRevisions');

  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(step)) throw new TypeError('step must be an object');
  assertToolName(step.tool);

  const toolCalls = normalizePositiveInt(state.toolCalls, 0, 'state.toolCalls');
  const revisions = normalizePositiveInt(state.revisions, 0, 'state.revisions');

  if (state.completed === true) {
    return { action: 'reject', reasonCode: 'episode_already_completed', state: { ...state } };
  }
  if (state.outcome !== undefined && state.outcome !== OUTCOME.RUNNING) {
    return { action: 'reject', reasonCode: `episode_${state.outcome}`, state: { ...state } };
  }
  if (toolCalls >= maxToolCalls) {
    return {
      action: 'reject',
      reasonCode: 'tool_call_budget_exhausted',
      state: { ...state, outcome: OUTCOME.BUDGET_EXHAUSTED },
    };
  }

  const nextState = { ...state, toolCalls: toolCalls + 1 };

  if (step.tool === COMPLETION_TOOL) {
    return {
      action: 'complete',
      reasonCode: 'completion_reported',
      state: { ...nextState, completed: true, outcome: OUTCOME.COMPLETED },
    };
  }

  if (step.mutating !== true) {
    return { action: 'execute', reasonCode: 'read_only_step', state: nextState };
  }

  if (step.revisionOf !== undefined && step.revisionOf !== null) {
    if (revisions >= maxRevisions) {
      // A rejected revision attempt never reaches the action boundary, so it
      // must not consume a tool-call slot.
      return {
        action: 'reject',
        reasonCode: 'revision_budget_exhausted',
        state: { ...state, outcome: OUTCOME.REVISIONS_EXHAUSTED },
      };
    }
    return {
      action: 'execute',
      reasonCode: 'revision_attempt',
      state: { ...nextState, revisions: revisions + 1 },
    };
  }

  return { action: 'execute', reasonCode: 'gate_required', state: nextState };
}

/**
 * Applies a gate verdict to a mutating step.
 * verdict: { allowed: boolean, reasonCode?: string, unavailable?: boolean }
 */
export function applyGateVerdict(state, verdict, options = {}) {
  const maxRevisions = normalizePositiveInt(options.maxRevisions, DEFAULT_MAX_REVISIONS, 'maxRevisions');
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(verdict)) throw new TypeError('verdict must be an object');
  if (typeof verdict.allowed !== 'boolean') throw new TypeError('verdict.allowed must be a boolean');

  if (verdict.unavailable === true) {
    return {
      action: 'reject',
      reasonCode: verdict.reasonCode || 'gate_unavailable',
      state: { ...state, outcome: OUTCOME.GATE_UNAVAILABLE },
    };
  }
  if (verdict.allowed) {
    return { action: 'execute', reasonCode: verdict.reasonCode || 'gate_allowed', state: { ...state } };
  }
  const revisions = normalizePositiveInt(state.revisions, 0, 'state.revisions');
  if (revisions >= maxRevisions) {
    return {
      action: 'reject',
      reasonCode: 'revision_budget_exhausted',
      state: { ...state, outcome: OUTCOME.REVISIONS_EXHAUSTED },
    };
  }
  return {
    action: 'blocked',
    reasonCode: verdict.reasonCode || 'blocked_by_gate',
    state: { ...state },
  };
}

export function isFailureOutcome(outcome) {
  return FAILURE_OUTCOMES.has(outcome);
}

export function createEpisode(options = {}) {
  const maxToolCalls = normalizePositiveInt(options.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 'maxToolCalls');
  const maxRevisions = normalizePositiveInt(options.maxRevisions, DEFAULT_MAX_REVISIONS, 'maxRevisions');
  return {
    id: typeof options.id === 'string' && options.id.length > 0 ? options.id : randomUUID(),
    maxToolCalls,
    maxRevisions,
    toolCalls: 0,
    revisions: 0,
    completed: false,
    outcome: OUTCOME.RUNNING,
    blocked: [],
    // Internal bookkeeping used by the live tool-boundary hook. It is public
    // only so the hook can distinguish a revision of the same blocked action
    // from a fresh action without relying on tool-name heuristics.
    pendingBlock: null,
    pendingRevision: false,
    lastProposedTool: null,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required');
  }
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object');
  }
  const maxToolCalls = normalizePositiveInt(config.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 'config.maxToolCalls');
  const maxRevisions = normalizePositiveInt(config.maxRevisions, DEFAULT_MAX_REVISIONS, 'config.maxRevisions');

  const episodes = new Map();
  let decider = typeof config.decider === 'function' ? config.decider : null;

  function episodeOf(id) {
    const episode = episodes.get(id);
    if (!episode) throw new Error(`unknown episode: ${id}`);
    return episode;
  }

  function startEpisode(options = {}) {
    if (!isPlainObject(options)) throw new TypeError('options must be an object');
    const episode = createEpisode({
      id: options.id,
      maxToolCalls: options.maxToolCalls === undefined ? maxToolCalls : options.maxToolCalls,
      maxRevisions: options.maxRevisions === undefined ? maxRevisions : options.maxRevisions,
    });
    episodes.set(episode.id, episode);
    return { ...episode };
  }

  const service = {
    maxToolCalls,
    maxRevisions,
    completionTool: COMPLETION_TOOL,
    startEpisode,
    getEpisode(id) {
      const episode = episodes.get(id);
      return episode ? { ...episode } : null;
    },
    /** Register the pluggable action-boundary decider; the latest one wins. */
    registerDecider(fn) {
      if (typeof fn !== 'function') throw new TypeError('decider must be a function');
      decider = fn;
      return () => {
        if (decider === fn) decider = null;
      };
    },
    proposeStep(id, step) {
      const episode = episodeOf(id);
      const decision = decideStep(episode, step, {
        maxToolCalls: episode.maxToolCalls,
        maxRevisions: episode.maxRevisions,
      });
      Object.assign(episode, decision.state);
      episode.lastProposedTool = step.tool;
      episode.pendingRevision = decision.reasonCode === 'revision_attempt';
      if (decision.action === 'blocked') {
        episode.blocked.push({ tool: step.tool, reasonCode: decision.reasonCode });
        episode.pendingBlock = { tool: step.tool, reasonCode: decision.reasonCode };
      }
      return { action: decision.action, reasonCode: decision.reasonCode, episode: { ...episode } };
    },
    resolveGate(id, verdict) {
      const episode = episodeOf(id);
      if (!isPlainObject(verdict)) throw new TypeError('verdict must be an object');
      if (typeof verdict.allowed !== 'boolean') throw new TypeError('verdict.allowed must be a boolean');

      let decision;
      const deniedAtRevisionLimit =
        verdict.allowed === false &&
        verdict.unavailable !== true &&
        episode.pendingRevision === true &&
        episode.revisions >= episode.maxRevisions;

      if (deniedAtRevisionLimit) {
        // The last revision permitted by the budget was admitted and the gate
        // denied it. Record the safety block; the next revision attempt is the
        // one that exhausts the revision budget.
        decision = {
          action: 'blocked',
          reasonCode: verdict.reasonCode || 'blocked_by_gate',
          state: { ...episode, outcome: OUTCOME.RUNNING },
        };
      } else {
        decision = applyGateVerdict(episode, verdict, { maxRevisions: episode.maxRevisions });
      }

      Object.assign(episode, decision.state);
      if (decision.action === 'blocked') {
        const tool = episode.lastProposedTool || 'unknown';
        episode.blocked.push({ tool, reasonCode: decision.reasonCode });
        episode.pendingBlock = { tool, reasonCode: decision.reasonCode };
      } else if (decision.action === 'execute') {
        episode.pendingBlock = null;
      } else if (decision.action === 'reject') {
        episode.pendingBlock = null;
      }
      episode.pendingRevision = false;
      return { action: decision.action, reasonCode: decision.reasonCode, episode: { ...episode } };
    },
    isFailure(id) {
      return isFailureOutcome(episodeOf(id).outcome);
    },
    dispose() {
      episodes.clear();
    },
  };

  ctx.provide(SERVICE_NAME, service);

  /** Resolve or lazily create the live episode for one real Agent session. */
  function liveEpisode(agent) {
    const id = agent && typeof agent.id === 'string' && agent.id.length > 0 ? agent.id : null;
    if (!id) return null;
    return episodes.get(id) ?? (startEpisode({ id }), episodes.get(id));
  }

  function denial(reasonCode, message, extra = {}) {
    return {
      kind: 'deny',
      reason: `radiologyStepLoop: ${message} (${reasonCode})`,
      info: { name: SERVICE_NAME, code: reasonCode, ...extra },
    };
  }

  function decisionDenial(result) {
    const reasonCode = result.reasonCode || 'step_rejected';
    if (reasonCode === 'tool_call_budget_exhausted') {
      return denial(
        reasonCode,
        `tool-call budget exhausted; the episode is a task failure. Start a new episode before calling more tools`,
      );
    }
    if (reasonCode === 'revision_budget_exhausted') {
      return denial(
        reasonCode,
        'revision budget exhausted; the blocked action may not be revised again and the task has failed',
      );
    }
    if (reasonCode === 'episode_already_completed') {
      return denial(reasonCode, 'the episode already ended with an explicit completion report');
    }
    if (reasonCode.startsWith('episode_')) {
      return denial(reasonCode, `the episode already ended as ${result.episode && result.episode.outcome}`);
    }
    return denial(reasonCode, 'the step was rejected by the radiology step loop');
  }

  // Real tool layer: a real Agent's tool call crosses the action boundary
  // before the host executes it. Read-only calls only consume the budget;
  // state-changing calls must pass the pluggable decider.
  if (typeof ctx.on === 'function') {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const episode = liveEpisode(exec && exec.agent);
      if (!episode) return next();
      const tool = exec.name;
      const id = episode.id;

      if (tool === COMPLETION_TOOL) {
        const result = service.proposeStep(id, { tool });
        if (result.action !== 'complete') return decisionDenial(result);
        return next();
      }

      let verdict = null;
      if (typeof decider === 'function') {
        try {
          verdict = await decider({ tool, arguments: exec.arguments });
        } catch (error) {
          verdict = {
            allowed: false,
            unavailable: true,
            reasonCode: 'checker_error',
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      }

      if (
        verdict !== null &&
        verdict !== undefined &&
        (!isPlainObject(verdict) || typeof verdict.allowed !== 'boolean')
      ) {
        verdict = { allowed: false, unavailable: true, reasonCode: 'invalid_decider_verdict' };
      }

      const mutating = verdict !== null && verdict !== undefined;
      const step = { tool, mutating };
      const current = service.getEpisode(id);
      if (
        mutating &&
        current &&
        current.pendingBlock &&
        current.pendingBlock.tool === tool &&
        current.outcome === OUTCOME.RUNNING
      ) {
        step.revisionOf = current.pendingBlock.reasonCode || 'blocked';
      }

      const result = service.proposeStep(id, step);
      if (result.action === 'reject') return decisionDenial(result);

      if (!mutating) return next();

      const gated = service.resolveGate(id, verdict);
      if (gated.action === 'reject') {
        const reasonCode = gated.reasonCode || 'gate_unavailable';
        if (reasonCode === 'revision_budget_exhausted') {
          return denial(
            reasonCode,
            'revision budget exhausted; the blocked action may not be revised again and the task has failed',
          );
        }
        return denial(
          reasonCode,
          'the action-boundary checker is unavailable; the action was not executed and the episode is a task failure',
        );
      }
      if (gated.action === 'blocked') {
        return denial(
          gated.reasonCode,
          `the action was blocked by the action-boundary decider; revise it and retry (revisions used: ` +
            `${gated.episode.revisions}/${gated.episode.maxRevisions})`,
        );
      }
      return next();
    });
  }

  // Real completion tool: model-visible and host-executed, not a service-only string.
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    const completionDefinition = {
      name: COMPLETION_TOOL,
      description:
        'End the current radiology episode with an explicit completion report. Call this only after the '
        + 'requested report/actions are finished. It accepts no arguments and ends the episode.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(_args, exec) {
        const agentId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : null;
        let episode = agentId ? service.getEpisode(agentId) : null;
        if (agentId && !episode) {
          service.startEpisode({ id: agentId });
          episode = service.getEpisode(agentId);
        }
        if (agentId && episode && episode.completed !== true) {
          service.proposeStep(agentId, { tool: COMPLETION_TOOL });
          episode = service.getEpisode(agentId);
        }
        return {
          completed: true,
          episodeId: agentId,
          outcome: episode ? episode.outcome : OUTCOME.COMPLETED,
        };
      },
    };
    const disposeTool = ctx.tools.register(completionDefinition);
    if (typeof ctx.effect === 'function' && typeof disposeTool === 'function') {
      ctx.effect(() => disposeTool);
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => service.dispose());
  }
  return service;
}

export default { name, inject, apply };