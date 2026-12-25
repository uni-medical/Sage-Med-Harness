// LOCKED: false
export const name = 'best-validation-incumbent';
export const inject = ['systemPrompt', 'tools'];
export const toolName = 'bestValidationIncumbent_submit';

const DEFAULT_SESSION_KEY = 'session:__no_session__';

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function normalizeCandidate(value) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (_error) {
      return null;
    }
  }
  if (candidate === null || typeof candidate !== 'object') return null;
  return candidate;
}

export function normalizeUtility(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function incumbentPolicyKey(validationSet, targetFunction) {
  return 'policy:' + JSON.stringify([validationSet, targetFunction]);
}

export function resolvePolicy(runtimeConfig, args) {
  const config = runtimeConfig == null ? {} : runtimeConfig;
  const input = args == null ? {} : args;
  const fields = ['validationSet', 'targetFunction'];
  const policy = {};
  const missing = [];
  for (const field of fields) {
    const fixed = config[field];
    const given = input[field];
    if (fixed !== undefined && !isNonEmptyString(fixed)) return { policy: null, reason: 'invalid_config:' + field };
    if (given !== undefined && !isNonEmptyString(given)) return { policy: null, reason: 'invalid_argument:' + field };
    if (isNonEmptyString(fixed)) {
      if (isNonEmptyString(given) && given !== fixed) return { policy: null, reason: 'policy_mismatch:' + field };
      policy[field] = fixed;
    } else if (isNonEmptyString(given)) {
      policy[field] = given;
    } else {
      missing.push(field);
    }
  }
  if (missing.length > 0) return { policy: null, reason: 'missing_config:' + missing.join(',') };
  return { policy, reason: null };
}

export function retainIncumbent(current, candidate, utility) {
  if (candidate === null || candidate === undefined || typeof candidate !== 'object' || normalizeUtility(utility) === null) {
    return { replaced: false, incumbent: current ?? null };
  }
  if (current === null || current === undefined) {
    return { replaced: true, incumbent: { candidate, utility } };
  }
  if (utility > current.utility) {
    return { replaced: true, incumbent: { candidate, utility } };
  }
  return { replaced: false, incumbent: current };
}

export function applySubmission(sessionState, submission) {
  const base = sessionState !== null && typeof sessionState === 'object' && !Array.isArray(sessionState) ? sessionState : {};
  const validationSet = submission == null ? undefined : submission.validationSet;
  const targetFunction = submission == null ? undefined : submission.targetFunction;
  const candidate = normalizeCandidate(submission == null ? undefined : submission.candidate);
  const utility = normalizeUtility(submission == null ? undefined : submission.utility);
  if (!isNonEmptyString(validationSet) || !isNonEmptyString(targetFunction) || candidate === null || utility === null) {
    return { accepted: false, replaced: false, reason: 'invalid_submission', incumbent: null, state: base };
  }
  const key = incumbentPolicyKey(validationSet, targetFunction);
  const current = Object.prototype.hasOwnProperty.call(base, key) ? base[key] : null;
  const decision = retainIncumbent(current, candidate, utility);
  if (!decision.replaced) {
    return {
      accepted: true,
      replaced: false,
      reason: utility === current.utility ? 'tie_kept_incumbent' : 'not_better_kept_incumbent',
      incumbent: current,
      state: base
    };
  }
  const record = { validationSet, targetFunction, candidate, utility };
  const nextState = Object.assign({}, base);
  nextState[key] = record;
  return {
    accepted: true,
    replaced: true,
    reason: current === null ? 'initial_incumbent' : 'strictly_better',
    incumbent: record,
    state: nextState
  };
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch (_error) {
    return '<unprintable>';
  }
}

export function renderIncumbentState(sessionState) {
  if (sessionState === null || typeof sessionState !== 'object') return '';
  const keys = Object.keys(sessionState).sort();
  if (keys.length === 0) return '';
  const lines = ['Current best checklist retained on the validation set under the target utility:'];
  for (const key of keys) {
    const record = sessionState[key];
    if (record === null || typeof record !== 'object') continue;
    lines.push('- validationSet=' + record.validationSet + '; targetFunction=' + record.targetFunction + '; utility=' + String(record.utility) + '; candidate=' + safeJson(record.candidate));
  }
  return lines.length > 1 ? lines.join(String.fromCharCode(10)) : '';
}

function sessionIdFrom(holder) {
  if (holder === null || typeof holder !== 'object') return null;
  const agentSession = holder.agent == null ? undefined : holder.agent.session;
  const session = agentSession ?? holder.session;
  if (typeof session === 'string' && session.trim().length > 0) return session;
  if (session !== null && typeof session === 'object') {
    const id = session.id ?? session.sessionId;
    if (typeof id === 'string' && id.trim().length > 0) return id;
  }
  const direct = holder.sessionId ?? holder.session_id;
  if (typeof direct === 'string' && direct.trim().length > 0) return direct;
  return null;
}

export function sessionStateKey(holder) {
  const id = sessionIdFrom(holder);
  return id === null ? DEFAULT_SESSION_KEY : 'session:' + id;
}

export async function apply(ctx, config = {}) {
  const runtimeConfig = {
    validationSet: config == null ? undefined : config.validationSet,
    targetFunction: config == null ? undefined : config.targetFunction
  };
  const states = new Map();

  ctx.effect(() => () => {
    states.clear();
  });

  await ctx.tools.register({
    name: toolName,
    description: 'Retain the session incumbent checklist on the runtime validation set under target utility U. Submit one synthetic candidate and its validation utility; the incumbent is replaced only when the new utility is strictly greater. Extra candidate fields, including semantic hints, never affect the comparison.',
    parameters: {
      type: 'object',
      properties: {
        candidate: {
          type: 'object',
          description: 'Synthetic candidate checklist object, for example {id, rules}. Its content is not clinically interpreted.'
        },
        utility: {
          type: 'number',
          description: 'Aggregate validation utility of this candidate on the runtime validation set under the target function U (finite number).'
        },
        validationSet: {
          type: 'string',
          description: 'Validation set identifier. Required here unless fixed by plugin config; must match plugin config when fixed.'
        },
        targetFunction: {
          type: 'string',
          description: 'Target utility function identifier. Required here unless fixed by plugin config; must match plugin config when fixed.'
        }
      },
      required: ['candidate', 'utility']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const candidate = normalizeCandidate(args == null ? undefined : args.candidate);
      if (candidate === null) throw new Error('candidate must be a JSON object or array (or a JSON string representing one)');
      const utility = normalizeUtility(args == null ? undefined : args.utility);
      if (utility === null) throw new Error('utility must be a finite number');
      const resolved = resolvePolicy(runtimeConfig, args);
      if (resolved.policy === null) {
        return { accepted: false, replaced: false, reason: resolved.reason, incumbent: null };
      }
      const stateKey = sessionStateKey(exec);
      const previous = states.get(stateKey) ?? {};
      const result = applySubmission(previous, {
        validationSet: resolved.policy.validationSet,
        targetFunction: resolved.policy.targetFunction,
        candidate,
        utility
      });
      if (result.accepted && result.state !== previous) {
        states.set(stateKey, result.state);
      }
      return {
        accepted: result.accepted,
        replaced: result.replaced,
        reason: result.reason,
        incumbent: result.incumbent
      };
    }
  });

  await ctx.systemPrompt.section({
    name: 'bestValidationIncumbent-best',
    order: 820,
    text: (assembleCtx) => {
      return renderIncumbentState(states.get(sessionStateKey(assembleCtx)) ?? {});
    }
  });
}