// LOCKED: false
export const name = 'med-alert-trigger-suppression-gate';
export const inject = ['tools'];
export const configToolName = 'medAlertGateConfigure';
export const triggerToolName = 'medAlertGateTrigger';

const DEFAULT_SESSION_KEY = 'default';

export function createInitialGateState() {
  return { lastReleaseTime: null, lastReleaseEpisodeId: null };
}

function requireGateState(state) {
  if (state === null || typeof state !== 'object') throw new TypeError('gate state must be an object');
  if (state.lastReleaseTime === null) {
    if (state.lastReleaseEpisodeId !== null) throw new TypeError('gate state has an episode without a release time');
  } else if (!Number.isFinite(state.lastReleaseTime) || state.lastReleaseTime < 0 || typeof state.lastReleaseEpisodeId !== 'string' || state.lastReleaseEpisodeId.length === 0) {
    throw new TypeError('gate state has invalid release time or episode id');
  }
  return state;
}

export function validateTrigger(trigger) {
  if (trigger === null || typeof trigger !== 'object') throw new TypeError('trigger must be an object');
  if (!Number.isFinite(trigger.timestamp) || trigger.timestamp < 0) throw new TypeError('timestamp must be a finite non-negative number');
  if (typeof trigger.episodeId !== 'string' || trigger.episodeId.length === 0) throw new TypeError('episodeId must be a non-empty string');
  if (typeof trigger.episodeOnGoing !== 'boolean') throw new TypeError('episodeOnGoing must be a boolean');
  if (typeof trigger.topicInvolved !== 'boolean') throw new TypeError('topicInvolved must be a boolean');
  return trigger;
}

export function gateConfigProblem(config) {
  if (config === null || typeof config !== 'object') return 'missing config: enabled, quietPeriodMs';
  if (typeof config.enabled !== 'boolean') return 'missing or invalid config: enabled';
  if (!Number.isFinite(config.quietPeriodMs) || config.quietPeriodMs <= 0) return 'missing or invalid config: quietPeriodMs';
  return null;
}

export function evaluateAlertGate(state, trigger, config) {
  const current = requireGateState(state);
  validateTrigger(trigger);
  const problem = gateConfigProblem(config);
  const unchanged = { lastReleaseTime: current.lastReleaseTime, lastReleaseEpisodeId: current.lastReleaseEpisodeId };
  if (problem !== null) return { disposition: 'reject', reason: 'medAlertGate:' + problem, nextState: unchanged };
  if (config.enabled === false) return { disposition: 'release', reason: null, nextState: { lastReleaseTime: trigger.timestamp, lastReleaseEpisodeId: trigger.episodeId } };
  const hasLast = current.lastReleaseTime !== null;
  const elapsed = hasLast ? trigger.timestamp - current.lastReleaseTime : null;
  if (hasLast && current.lastReleaseEpisodeId === trigger.episodeId && trigger.episodeOnGoing === true && elapsed >= 0 && elapsed < config.quietPeriodMs) {
    return { disposition: 'suppressed', reason: 'medAlertGate:suppressed:quiet-period', nextState: unchanged };
  }
  if (trigger.topicInvolved === true) {
    return { disposition: 'suppressed', reason: 'medAlertGate:suppressed:topic', nextState: unchanged };
  }
  return { disposition: 'release', reason: null, nextState: { lastReleaseTime: trigger.timestamp, lastReleaseEpisodeId: trigger.episodeId } };
}

export function apply(ctx, config = {}) {
  let currentConfig = null;
  if (config !== null && typeof config === 'object' && (config.enabled !== undefined || config.quietPeriodMs !== undefined)) {
    currentConfig = { enabled: config.enabled, quietPeriodMs: config.quietPeriodMs };
  }
  const states = new Map();

  function sessionKeyOf(exec) {
    const id = exec?.agent?.session?.id;
    return id === undefined || id === null || id === '' ? DEFAULT_SESSION_KEY : 'session:' + String(id);
  }

  const disposeGuard = ctx.tools.guard((exec) => {
    if (exec?.name !== triggerToolName) return undefined;
    try {
      let args = exec.arguments;
      if (typeof args === 'string') args = JSON.parse(args);
      if (args === null || typeof args !== 'object') return 'medAlertGate:invalid-input:arguments must be an object';
      const key = sessionKeyOf(exec);
      const state = states.get(key) ?? createInitialGateState();
      const decision = evaluateAlertGate(state, args, currentConfig);
      if (decision.disposition === 'release') {
        states.set(key, decision.nextState);
        return undefined;
      }
      return decision.reason;
    } catch (error) {
      return 'medAlertGate:invalid-input:' + (error?.message ?? 'unknown');
    }
  });

  ctx.tools.register({
    name: configToolName,
    description: 'Configure the abstract medAlertGate quiet-period and enable switch. Requires explicit enabled and quietPeriodMs; no default duration is assumed.',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        quietPeriodMs: { type: 'number' },
      },
      required: ['enabled', 'quietPeriodMs'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const problem = gateConfigProblem(args);
      if (problem !== null) return { ok: false, reason: problem };
      currentConfig = { enabled: args.enabled, quietPeriodMs: args.quietPeriodMs };
      return { ok: true, enabled: currentConfig.enabled, quietPeriodMs: currentConfig.quietPeriodMs };
    },
  });

  ctx.tools.register({
    name: triggerToolName,
    description: 'Abstract alert-trigger ingress guarded before downstream action suggestion. It accepts only synthetic event facts and returns only an accepted/released marker; it does not generate suggestions or clinical judgments.',
    parameters: {
      type: 'object',
      properties: {
        timestamp: { type: 'number' },
        episodeId: { type: 'string' },
        episodeOnGoing: { type: 'boolean' },
        topicInvolved: { type: 'boolean' },
      },
      required: ['timestamp', 'episodeId', 'episodeOnGoing', 'topicInvolved'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => ({
      accepted: true,
      disposition: 'release',
      timestamp: args.timestamp,
      episodeId: args.episodeId,
    }),
  });

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    states.clear();
  });
}
