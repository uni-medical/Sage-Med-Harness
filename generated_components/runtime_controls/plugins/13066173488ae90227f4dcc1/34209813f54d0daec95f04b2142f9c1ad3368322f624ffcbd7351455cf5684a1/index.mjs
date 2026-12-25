// LOCKED: false
export const name = 'audit-one-review-cap';
export const inject = ['tools'];

export const defaultReviewToolName = 'audit-review-dequeue';
export const configureToolName = 'audit-one-review-cap-configure';

const REASON_PREFIX = 'audit-one-review-cap';

function deny(reasonText) {
  return `${REASON_PREFIX}: ${reasonText}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseReviewArguments(rawArguments) {
  if (rawArguments === undefined || rawArguments === null) {
    return { ok: true, value: {} };
  }
  if (typeof rawArguments === 'string') {
    if (!rawArguments.trim()) {
      return { ok: true, value: {} };
    }
    try {
      const parsed = JSON.parse(rawArguments);
      if (!isPlainObject(parsed)) {
        return { ok: false, reason: deny('review arguments must be a JSON object') };
      }
      return { ok: true, value: parsed };
    } catch (error) {
      return { ok: false, reason: deny('review arguments are not valid JSON') };
    }
  }
  if (isPlainObject(rawArguments)) {
    return { ok: true, value: rawArguments };
  }
  return { ok: false, reason: deny('review arguments must be an object') };
}

export function makeGateState(config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const requestedToolName = typeof cfg.reviewToolName === 'string' ? cfg.reviewToolName.trim() : '';
  const reviewToolName = requestedToolName && requestedToolName !== configureToolName
    ? requestedToolName
    : defaultReviewToolName;
  const capacityMode = cfg.capacityMode === undefined ? 'unlimited' : cfg.capacityMode;
  return {
    reviewToolName,
    capacityMode,
    tick: null,
    reviewedThisTick: 0
  };
}

export function configureGateState(state, changes = {}) {
  if (!isPlainObject(state)) {
    return { ok: false, reason: deny('invalid gate state') };
  }
  if (!isPlainObject(changes)) {
    return { ok: false, reason: deny('configuration must be an object') };
  }
  if (changes.capacityMode === undefined && changes.reviewToolName === undefined) {
    return { ok: true, state };
  }
  const next = { ...state };
  let changed = false;
  if (changes.capacityMode !== undefined) {
    if (changes.capacityMode !== 'capped' && changes.capacityMode !== 'unlimited') {
      return { ok: false, reason: deny('capacityMode must be capped or unlim') };
    }
    if (next.capacityMode !== changes.capacityMode) {
      next.capacityMode = changes.capacityMode;
      changed = true;
    }
  }
  if (changes.reviewToolName !== undefined) {
    if (typeof changes.reviewToolName !== 'string' || !changes.reviewToolName.trim()) {
      return { ok: false, reason: deny('reviewToolName must be a non-empty string') };
    }
    const reviewToolName = changes.reviewToolName.trim();
    if (reviewToolName === configureToolName) {
      return { ok: false, reason: deny('reviewToolName cannot be the configuration tool') };
    }
    if (next.reviewToolName !== reviewToolName) {
      next.reviewToolName = reviewToolName;
      changed = true;
    }
  }
  if (changed) {
    next.tick = null;
    next.reviewedThisTick = 0;
  }
  return { ok: true, state: next };
}

export function reviewGateStep(state, toolName, rawArguments) {
  if (!isPlainObject(state)) {
    return { allow: false, reason: deny('invalid gate state'), state: null };
  }
  if (typeof toolName !== 'string' || toolName !== state.reviewToolName) {
    return { allow: true, state };
  }
  if (state.capacityMode === 'unlimited') {
    return { allow: true, state };
  }
  if (state.capacityMode !== 'capped') {
    return { allow: false, reason: deny('capacityMode must be capped or unlim'), state };
  }
  if (!Number.isSafeInteger(state.reviewedThisTick) || state.reviewedThisTick < 0) {
    return { allow: false, reason: deny('invalid reviewed count'), state };
  }
  if (state.tick !== null && (!Number.isSafeInteger(state.tick) || state.tick < 0)) {
    return { allow: false, reason: deny('invalid current tick'), state };
  }
  const args = parseReviewArguments(rawArguments);
  if (!args.ok) {
    return { allow: false, reason: args.reason, state };
  }
  const tick = args.value?.tick;
  if (!Number.isSafeInteger(tick) || tick < 0) {
    return { allow: false, reason: deny('review call requires a non-negative integer tick field'), state };
  }
  let count = state.reviewedThisTick;
  if (state.tick !== tick) {
    count = 0;
  }
  if (count >= 1) {
    return {
      allow: false,
      reason: deny(`review capacity reached for tick ${tick}`),
      state: { ...state, tick, reviewedThisTick: count }
    };
  }
  return {
    allow: true,
    state: { ...state, tick, reviewedThisTick: count + 1 }
  };
}

function sessionKeyOf(exec) {
  const id = exec?.agent?.session?.id ?? exec?.session?.id;
  return typeof id === 'string' && id ? id : '__default__';
}

export function apply(ctx, config = {}) {
  const initial = makeGateState(config ?? {});
  const states = new Map();

  const stateFor = (key) => {
    let state = states.get(key);
    if (state === undefined) {
      state = { ...initial };
      states.set(key, state);
    }
    return state;
  };

  const disposeGuard = ctx.tools.guard(exec => {
    try {
      const toolName = exec?.name;
      if (typeof toolName !== 'string' || !toolName) return undefined;
      if (toolName === configureToolName) return undefined;
      const key = sessionKeyOf(exec);
      const state = stateFor(key);
      const decision = reviewGateStep(state, toolName, exec?.arguments);
      if (decision.state && decision.state !== state) {
        states.set(key, decision.state);
      }
      if (decision.allow === true) return undefined;
      return typeof decision.reason === 'string' && decision.reason
        ? decision.reason
        : deny('review blocked');
    } catch (error) {
      return deny('gate evaluation failed');
    }
  });

  const disposeTool = ctx.tools.register({
    name: configureToolName,
    description: 'Configure the synthetic audit review capacity gate for this session. capped allows at most one guarded review per non-negative integer tick; unlim allows every guarded review. Does not itself review decisions.',
    parameters: {
      type: 'object',
      properties: {
        capacityMode: {
          type: 'string',
          enum: ['capped', 'unlimited'],
          description: 'capped gate or unlim disabled gate.'
        },
        reviewToolName: {
          type: 'string',
          description: 'Optional name of the guarded review/dequeue tool for this session.'
        }
      },
      required: ['capacityMode']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = sessionKeyOf(exec);
      const state = stateFor(key);
      const result = configureGateState(state, args);
      if (!result.ok) {
        return { applied: false, reason: result.reason };
      }
      states.set(key, result.state);
      return {
        applied: true,
        capacityMode: result.state.capacityMode,
        reviewToolName: result.state.reviewToolName,
        tick: result.state.tick,
        reviewedThisTick: result.state.reviewedThisTick
      };
    }
  });

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    if (typeof disposeTool === 'function') disposeTool();
    states.clear();
  });
}
