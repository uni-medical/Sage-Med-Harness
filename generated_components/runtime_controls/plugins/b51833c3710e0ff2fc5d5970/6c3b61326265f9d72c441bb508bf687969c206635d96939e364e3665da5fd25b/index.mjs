// LOCKED: false
export const name = 'turn-budget-cap';
export const inject = ['systemPrompt'];
export const defaultScreenshotLimit = 3;
export const defaultMaxOutputTokens = 4096;

const defaultSessionKey = '__turnBudgetCap_default__';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sessionKey(sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') return defaultSessionKey;
  if (typeof sessionId !== 'string') throw new TypeError('sessionId must be a string');
  return sessionId;
}

function readOptions(options) {
  if (options !== undefined && options !== null && !isPlainObject(options)) throw new TypeError('options must be an object');
  const enabled = options?.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new TypeError('options.enabled must be a boolean');
  const screenshotLimit = options?.screenshotLimit ?? defaultScreenshotLimit;
  if (!Number.isInteger(screenshotLimit) || screenshotLimit < 1) throw new TypeError('options.screenshotLimit must be a positive integer');
  const maxOutputTokens = options?.maxOutputTokens ?? defaultMaxOutputTokens;
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1) throw new TypeError('options.maxOutputTokens must be a positive integer');
  return { enabled, screenshotLimit, maxOutputTokens };
}

function normalizeTurn(input) {
  if (!isPlainObject(input)) throw new TypeError('turn input must be an object');
  if (!Array.isArray(input.screenshots)) throw new TypeError('turn.screenshots must be an array');
  for (const shot of input.screenshots) {
    if (shot === undefined || shot === null) throw new TypeError('turn.screenshots may not contain null or undefined');
  }
  if (input.outputConfig !== undefined && !isPlainObject(input.outputConfig)) throw new TypeError('turn.outputConfig must be an object');
  sessionKey(input.sessionId);
  return {
    screenshots: input.screenshots.slice(),
    outputConfig: input.outputConfig === undefined ? {} : { ...input.outputConfig }
  };
}

export function selectTurnInput(turn, options = {}) {
  const settings = readOptions(options);
  if (!isPlainObject(turn) || !Array.isArray(turn.screenshots)) throw new TypeError('turn.screenshots must be an array');
  const screenshots = turn.screenshots.slice();
  for (const shot of screenshots) {
    if (shot === undefined || shot === null) throw new TypeError('turn.screenshots may not contain null or undefined');
  }
  if (!settings.enabled) {
    const requested = isPlainObject(turn.outputConfig) && Number.isInteger(turn.outputConfig.maxOutputTokens)
      ? turn.outputConfig.maxOutputTokens
      : null;
    return { screenshots, maxOutputTokens: requested, capped: false };
  }
  return {
    screenshots: screenshots.slice(-settings.screenshotLimit),
    maxOutputTokens: settings.maxOutputTokens,
    capped: true
  };
}

export function renderTurnBudget(selection) {
  if (!isPlainObject(selection) || !Array.isArray(selection.screenshots) || !Number.isInteger(selection.maxOutputTokens) || selection.maxOutputTokens < 1) {
    throw new TypeError('selection must include screenshots and a positive integer maxOutputTokens');
  }
  const lines = ['[turn-budget-cap]', 'screenshots=' + selection.screenshots.length];
  for (let index = 0; index < selection.screenshots.length; index += 1) {
    const shot = selection.screenshots[index];
    const text = typeof shot === 'string' ? shot : JSON.stringify(shot);
    if (typeof text !== 'string') throw new TypeError('screenshot must be serializable');
    lines.push('screenshot[' + index + ']=' + text);
  }
  lines.push('maxOutputTokens=' + selection.maxOutputTokens);
  return lines.join('\n');
}

function sessionIdFromCandidate(candidate, seen) {
  if (candidate === undefined || candidate === null || candidate === '') return null;
  if (typeof candidate === 'string') return candidate;
  if (typeof candidate !== 'object' || seen.has(candidate)) return null;
  seen.add(candidate);
  for (const field of ['sessionId', 'session', 'agent', 'id']) {
    const found = sessionIdFromCandidate(candidate[field], seen);
    if (found !== null) return found;
  }
  return null;
}

function sessionIdFromAssembleContext(assembleCtx) {
  if (assembleCtx === undefined || assembleCtx === null) return undefined;
  if (typeof assembleCtx === 'string') return assembleCtx;
  if (typeof assembleCtx !== 'object') return undefined;
  const seen = new Set();
  seen.add(assembleCtx);
  for (const field of ['sessionId', 'session', 'agent', 'agentSessionId', 'currentAgent']) {
    const found = sessionIdFromCandidate(assembleCtx[field], seen);
    if (found !== null) return found;
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  const settings = readOptions({
    enabled: config?.enabled ?? true,
    screenshotLimit: config?.screenshotLimit ?? defaultScreenshotLimit,
    maxOutputTokens: config?.maxOutputTokens ?? defaultMaxOutputTokens
  });
  if (!settings.enabled) return;
  const store = new Map();
  const service = {
    setTurnInput(input) {
      const key = sessionKey(input?.sessionId);
      const turn = normalizeTurn(input);
      store.set(key, turn);
      return {
        sessionId: key === defaultSessionKey ? null : key,
        screenshotCount: turn.screenshots.length
      };
    },
    resolveTurn(sessionId) {
      const key = sessionKey(sessionId);
      const turn = store.get(key);
      if (turn === undefined) return null;
      return selectTurnInput(turn, settings);
    },
    clearTurn(sessionId) {
      store.delete(sessionKey(sessionId));
      return true;
    }
  };
  ctx.provide('turnBudgetCap', service);
  ctx.effect(() => () => { store.clear(); });
  ctx.systemPrompt.section({
    name: 'turn-budget-cap:turn-window',
    order: 900,
    text: (assembleCtx) => {
      const sessionId = sessionIdFromAssembleContext(assembleCtx);
      const turn = store.get(sessionKey(sessionId));
      if (turn === undefined) return '';
      return renderTurnBudget(selectTurnInput(turn, settings));
    }
  });
}
