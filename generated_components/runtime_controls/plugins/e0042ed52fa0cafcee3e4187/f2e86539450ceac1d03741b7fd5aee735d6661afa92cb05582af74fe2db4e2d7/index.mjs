// LOCKED: false
export const name = 'safety-gate-command';
export const inject = ['tools'];
export const dispatchToolName = 'safety-gate-command-dispatch';
export const controlServiceName = 'safety-gate-command-control';

const MAX_DISPATCHED = 32;

export function validateGatePatch(patch) {
  if (patch === undefined || patch === null) return { ok: true, value: {} };
  if (typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, reason: 'gate configuration patch must be an object' };
  const keys = Object.keys(patch);
  const value = {};
  if (keys.includes('enabled')) {
    if (typeof patch.enabled !== 'boolean') return { ok: false, reason: 'enabled must be a boolean' };
    value.enabled = patch.enabled;
  }
  if (keys.includes('minClearance')) {
    const t = patch.minClearance;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) return { ok: false, reason: 'minClearance must be a finite non-negative number' };
    value.minClearance = t;
  }
  return { ok: true, value };
}

export function validateVelocityCommand(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return 'velocity command must be an object';
  if (typeof input.commandId !== 'string' || input.commandId.length === 0) return 'commandId must be a non-empty string';
  const v = input.velocity;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'velocity must be an object';
  if (typeof v.linear !== 'number' || !Number.isFinite(v.linear)) return 'velocity.linear must be a finite number';
  if (typeof v.angular !== 'number' || !Number.isFinite(v.angular)) return 'velocity.angular must be a finite number';
  return '';
}

export function evaluateGate(settings, input) {
  const blocked = (reason) => ({ allowed: false, suppressed: true, reason });
  if (settings === null || typeof settings !== 'object') return blocked('missing gate settings');
  if (typeof settings.configError === 'string' && settings.configError.length > 0) return blocked(`invalid host configuration: ${settings.configError}`);
  if (typeof settings.enabled !== 'boolean') return blocked(`missing host configuration 'enabled'`);
  if (!settings.enabled) return { allowed: true, suppressed: false, reason: '' };
  const source = input !== null && typeof input === 'object' ? input : {};
  const hasJudgement = source.clearanceJudgement !== undefined;
  const hasMeasure = source.clearanceMeasure !== undefined;
  if (!hasJudgement && !hasMeasure) return blocked('missing clearance judgement or clearanceMeasure');
  if (hasJudgement) {
    if (typeof source.clearanceJudgement !== 'boolean') return blocked('clearanceJudgement must be a boolean');
    if (!source.clearanceJudgement) return blocked('velocity command violates minimum clearance');
  }
  if (hasMeasure) {
    const m = source.clearanceMeasure;
    if (typeof m !== 'number' || !Number.isFinite(m) || m < 0) return blocked('clearanceMeasure must be a finite non-negative number');
    if (typeof settings.minClearance !== 'number' || !Number.isFinite(settings.minClearance) || settings.minClearance < 0) return blocked(`missing host configuration 'minClearance'`);
    if (m < settings.minClearance) return blocked('velocity command violates minimum clearance');
  }
  return { allowed: true, suppressed: false, reason: '' };
}

export function runGatedCommand(state, input) {
  const cmdError = validateVelocityCommand(input);
  if (cmdError) return { accepted: false, suppressed: false, dispatched: false, commandId: '', velocity: null, reason: cmdError };
  const verdict = evaluateGate(state, input);
  if (!verdict.allowed) return { accepted: false, suppressed: true, dispatched: false, commandId: input.commandId, velocity: null, reason: verdict.reason };
  if (state === null || typeof state !== 'object' || !Array.isArray(state.dispatched)) return { accepted: false, suppressed: true, dispatched: false, commandId: input.commandId, velocity: null, reason: 'invalid gate state' };
  const velocity = { linear: input.velocity.linear, angular: input.velocity.angular };
  state.dispatched.push({ commandId: input.commandId, velocity });
  if (state.dispatched.length > MAX_DISPATCHED) state.dispatched.splice(0, state.dispatched.length - MAX_DISPATCHED);
  return { accepted: true, suppressed: false, dispatched: true, commandId: input.commandId, velocity, reason: '' };
}

export function apply(ctx, config = {}) {
  const state = { enabled: undefined, minClearance: undefined, configError: '', dispatched: [] };
  const initial = validateGatePatch(config);
  if (!initial.ok) state.configError = initial.reason;
  else {
    const keys = Object.keys(initial.value);
    if (keys.includes('enabled')) state.enabled = initial.value.enabled;
    if (keys.includes('minClearance')) state.minClearance = initial.value.minClearance;
  }
  const snapshot = () => ({
    enabled: state.enabled,
    minClearance: state.minClearance,
    configError: state.configError,
    dispatched: state.dispatched.map((entry) => ({ commandId: entry.commandId, velocity: { linear: entry.velocity.linear, angular: entry.velocity.angular } }))
  });
  const service = {
    configure(patch) {
      const checked = validateGatePatch(patch);
      if (!checked.ok) return { ok: false, reason: checked.reason, enabled: state.enabled, minClearance: state.minClearance };
      const keys = Object.keys(checked.value);
      if (keys.includes('enabled')) state.enabled = checked.value.enabled;
      if (keys.includes('minClearance')) state.minClearance = checked.value.minClearance;
      state.configError = '';
      return { ok: true, reason: '', enabled: state.enabled, minClearance: state.minClearance };
    },
    replaceSettings(settings) {
      if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return { ok: false, reason: 'settings must be an object' };
      const keys = Object.keys(settings);
      let enabled = undefined;
      let minClearance = undefined;
      if (keys.includes('enabled')) {
        if (settings.enabled !== undefined && typeof settings.enabled !== 'boolean') return { ok: false, reason: 'enabled must be a boolean' };
        enabled = settings.enabled;
      }
      if (keys.includes('minClearance')) {
        const t = settings.minClearance;
        if (t !== undefined && (typeof t !== 'number' || !Number.isFinite(t) || t < 0)) return { ok: false, reason: 'minClearance must be a finite non-negative number' };
        minClearance = t;
      }
      state.enabled = enabled;
      state.minClearance = minClearance;
      state.configError = '';
      return { ok: true, reason: '' };
    },
    getState() {
      return snapshot();
    }
  };
  ctx.provide(controlServiceName, service);
  ctx.tools.register({
    name: dispatchToolName,
    description: 'Abstract velocity-command admission endpoint. The safety gate intercepts this tool call and suppresses commands violating the host-configured minimum clearance. It records only synthetic dispatched commands and never drives a real robot.',
    parameters: {
      type: 'object',
      properties: {
        commandId: { type: 'string', description: 'Host-specific identifier for this velocity command event.' },
        velocity: {
          type: 'object',
          properties: {
            linear: { type: 'number' },
            angular: { type: 'number' }
          },
          required: ['linear', 'angular']
        },
        clearanceJudgement: { type: 'boolean', description: 'Host-provided result of the minimum-clearance test; false violates clearance.' },
        clearanceMeasure: { type: 'number', description: 'Optional host-measured minimum clearance; compared with host-configured minClearance.' }
      },
      required: ['commandId', 'velocity']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => runGatedCommand(state, args)
  });
  const disposeGuard = ctx.tools.guard((exec) => {
    if (!exec || exec.name !== dispatchToolName) return undefined;
    let args = exec.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return 'safety-gate-command: invalid arguments JSON'; }
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'safety-gate-command: invalid arguments';
    const cmdError = validateVelocityCommand(args);
    if (cmdError) return `safety-gate-command: ${cmdError}`;
    const verdict = evaluateGate({ enabled: state.enabled, minClearance: state.minClearance, configError: state.configError }, args);
    if (verdict.allowed) return undefined;
    return `safety-gate-command: ${verdict.reason}`;
  });
  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
  });
}
