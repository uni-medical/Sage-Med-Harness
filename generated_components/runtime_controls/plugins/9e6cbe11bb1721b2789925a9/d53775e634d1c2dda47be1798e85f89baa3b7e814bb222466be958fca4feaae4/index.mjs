// LOCKED: false
export const name = 'preprocessing-mode-switch-by-dataset-size';
export const inject = ['tools'];
export const CONTROLLED_TOOL = 'medPreprocessingSelect';

function isValidNumber(value) {
  return typeof value === 'number' && value - value === 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function deny(reason) {
  return { allowed: false, reason };
}

export function evaluatePreprocessingSelection(runState) {
  if (runState === null || typeof runState !== 'object' || Array.isArray(runState)) {
    return deny('invalid-argument:runState');
  }
  const threshold = runState.thresholdMB;
  if (threshold === undefined || threshold === null) {
    return deny('missing-config:thresholdMB');
  }
  if (!isValidNumber(threshold) || threshold <= 0) {
    return deny('invalid-argument:thresholdMB');
  }
  const size = runState.datasetSizeMB;
  if (!isValidNumber(size) || size < 0) {
    return deny('invalid-argument:datasetSizeMB');
  }
  const mode = runState.mode;
  if (mode !== 'user-guided' && mode !== 'system-auto') {
    return deny('invalid-argument:mode');
  }
  if (mode === 'user-guided') {
    if (size > threshold) {
      return {
        allowed: false,
        reason: 'user-guided-disabled-dataset-exceeds-threshold',
        requiredMode: 'system-auto'
      };
    }
    if (!isNonEmptyString(runState.userSelection)) {
      return deny('invalid-argument:userSelection');
    }
    return { allowed: true, mode: 'user-guided', reason: 'user-guided-allowed' };
  }
  if (!isNonEmptyString(runState.modelRequirements)) {
    return deny('invalid-argument:modelRequirements');
  }
  return { allowed: true, mode: 'system-auto', reason: 'system-auto-allowed' };
}

function parseArguments(raw) {
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

export function apply(ctx, config = {}) {
  const dispose = ctx.tools.guard((exec) => {
    if (!exec || exec.name !== CONTROLLED_TOOL) return undefined;
    const args = parseArguments(exec.arguments);
    if (args === null) {
      return 'medPreprocessModeSwitch denied: invalid-argument:runState';
    }
    const decision = evaluatePreprocessingSelection(args);
    if (decision.allowed) return undefined;
    return `medPreprocessModeSwitch denied: ${decision.reason}`;
  });
  ctx.effect(() => dispose);
}
