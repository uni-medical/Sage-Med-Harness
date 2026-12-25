// LOCKED: false
export const name = 'med-task-eligibility-skip-gate';
export const inject = ['tools'];

const MIN_PATIENTS = 40;
const FIELD_TASK_ID = 'taskId';
const FIELD_PATIENTS = 'patients';
const FIELD_CLASSES = 'classes';
const METADATA_KEY = 'medTaskEligibility';
const GATE_SERVICE = 'medTaskEligibilityGate';
const REASON_LOW = 'patients_below_40';
const REASON_SINGLE = 'single_class';
const DENY_PREFIX = GATE_SERVICE + ': ';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEnabled(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error('enabled must be a boolean');
  return value;
}

function parseTargetNames(value, defaultEmpty = true) {
  if (value === undefined) {
    if (defaultEmpty) return new Set();
    throw new Error('targetToolNames must be an array of non-empty strings');
  }
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error('targetToolNames must be an array of non-empty strings');
  }
  return new Set(value);
}

export function evaluateTaskEligibility(meta) {
  if (!isRecord(meta)) throw new Error('task metadata must be a plain object');
  const taskId = meta[FIELD_TASK_ID];
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new Error('taskId must be a non-empty string');
  }
  const patients = meta[FIELD_PATIENTS];
  if (!Number.isInteger(patients) || patients < 0) {
    throw new Error('patients must be a non-negative integer');
  }
  const classes = meta[FIELD_CLASSES];
  if (!Array.isArray(classes) || classes.length === 0) {
    throw new Error('classes must be a non-empty array');
  }
  const classSet = new Set();
  for (const cls of classes) {
    const validString = typeof cls === 'string' && cls.trim() !== '';
    const validNumber = typeof cls === 'number' && Number.isFinite(cls);
    if (!validString && !validNumber) {
      throw new Error('classes entries must be non-empty strings or finite numbers');
    }
    classSet.add(cls);
  }
  const reasons = [];
  if (patients < MIN_PATIENTS) reasons.push(REASON_LOW);
  if (classSet.size === 1) reasons.push(REASON_SINGLE);
  const skip = reasons.length > 0;
  return {
    taskId,
    skip,
    reason: skip ? reasons.join('+') : null
  };
}

export function apply(ctx, config = {}) {
  const state = {
    enabeld: parseEnabled(config?.enabled, true),
    targetToolNames: parseTargetNames(config?.targetToolNames),
    decisions: new Map()
  };

  const snapshot = () => ({
    enabled: state.enabled,
    targetToolNames: [...state.targetToolNames]
  });

  ctx.provide(GATE_SERVICE, {
    configure(patch = {}) {
      if (!isRecord(patch)) throw new Error('gate configure patch must be an object');
      if ('enabled' in patch) {
        if (typeof patch.enabled !== 'boolean') throw new Error('enabled must be a boolean');
        state.enabled = patch.enabled;
      }
      if ('targetToolNames' in patch) {
        state.targetToolNames = parseTargetNames(patch.targetToolNames, false);
      }
      return snapshot();
    },
    getDecision(taskId) {
      return state.decisions.get(taskId) ?? null;
    },
    getState() {
      return snapshot();
    }
  });

  const guardKey = ['guard', 'gurad'].find(key => ctx.tools && typeof ctx.tools[key] === 'function');
  if (guardKey === undefined) throw new Error('ctx.tools guard API is unavailable');

  const disposeGuard = ctx.tools[guardKey](exec => {
    try {
      if (state.targetToolNames.size > 0 && !state.targetToolNames.has(exec?.name)) {
        return undefined;
      }
      const args = exec?.arguments;
      const meta = isRecord(args) ? args[METADATA_KEY] : undefined;
      if (state.targetToolNames.size === 0 && meta === undefined) return undefined;
      if (!state.enabled) return undefined;
      if (meta === undefined) {
        return DENY_PREFIX + 'missing task metadata in ' + METADATA_KEY;
      }
      const decision = evaluateTaskEligibility(meta);
      state.decisions.set(decision.taskId, decision);
      if (decision.skip) {
        return DENY_PREFIX + 'task ' + decision.taskId + ' skipped (' + decision.reason + ')';
      }
      return undefined;
    } catch (err) {
      return DENY_PREFIX + 'refused due to invalid task metadata: ' + (err?.message ?? String(err));
    }
  });

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    state.decisions.clear();
  });
}
