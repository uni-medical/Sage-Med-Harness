// LOCKED: false
export const name = 'med-function-bank-feedback';
export const inject = ['systemPrompt'];

export function normalizeFunctionBank(bank) {
  if (!Array.isArray(bank)) {
    throw new TypeError('function bank must be an array');
  }
  const seen = new Set();
  const normalized = [];
  for (let index = 0; index < bank.length; index += 1) {
    const record = bank[index];
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('function bank record ' + index + ' must be an object');
    }
    if (typeof record.id !== 'string' || record.id.trim().length === 0) {
      throw new TypeError('function bank record ' + index + ' needs a non-empty string id');
    }
    if (seen.has(record.id)) {
      throw new TypeError('function bank has duplicate id ' + record.id);
    }
    if (typeof record.code !== 'string' || record.code.trim().length === 0) {
      throw new TypeError('function bank record ' + record.id + ' needs a non-empty string code');
    }
    if (typeof record.score !== 'number' || Number.isFinite(record.score) === false) {
      throw new TypeError('function bank record ' + record.id + ' needs a finite number score');
    }
    seen.add(record.id);
    normalized.push({ id: record.id, code: record.code, score: record.score });
  }
  return normalized;
}

export function selectFunctionBankFeedback(bank) {
  const normalized = normalizeFunctionBank(bank);
  if (normalized.length < 6) {
    return null;
  }
  const ranked = normalized
    .map((record, index) => ({ record, index }))
    .sort((left, right) => (right.record.score - left.record.score) || (left.index - right.index))
    .map((item) => item.record);
  return {
    top: ranked.slice(0, 3),
    bottom: ranked.slice(-3)
  };
}

export function renderFunctionBankFeedback(selection) {
  if (selection === null) {
    return '';
  }
  if (selection === undefined || !Array.isArray(selection.top) || !Array.isArray(selection.bottom)) {
    throw new TypeError('feedback selection must contain top and bottom arrays');
  }
  const lines = [
    '## Function Bank Feedback',
    'Use these previously generated functions as in-context examples for the next coding step.',
    '### Top 3'
  ];
  for (let index = 0; index < selection.top.length; index += 1) {
    const record = selection.top[index];
    lines.push((index + 1) + '. id=' + record.id + ' score=' + record.score);
    lines.push('```js');
    lines.push(record.code);
    lines.push('```');
  }
  lines.push('### Bottom 3');
  for (let index = 0; index < selection.bottom.length; index += 1) {
    const record = selection.bottom[index];
    lines.push((index + 1) + '. id=' + record.id + ' score=' + record.score);
    lines.push('```js');
    lines.push(record.code);
    lines.push('```');
  }
  return lines.join('\n');
}

export function evaluateFunctionBankFeedback(state) {
  if (!state || state.enabled !== true) {
    return { shouldInject: false, reason: 'disabled', selection: null, text: '' };
  }
  if (!Number.isInteger(state.iteration) || state.iteration < 2) {
    return { shouldInject: false, reason: 'not-subsequent-iteration', selection: null, text: '' };
  }
  const bank = Array.isArray(state.bank) ? state.bank : [];
  const selection = selectFunctionBankFeedback(bank);
  if (selection === null) {
    return { shouldInject: false, reason: 'bank-size-lt-6', selection: null, text: '' };
  }
  return {
    shouldInject: true,
    reason: 'enabled-subsequent-iteration',
    selection,
    text: renderFunctionBankFeedback(selection)
  };
}

export function apply(ctx, config = {}) {
  const flag = config?.enabled;
  if (flag !== undefined && typeof flag !== 'boolean') {
    throw new TypeError('config.enabled must be a boolean when supplied');
  }
  const initiallyEnabled = flag === true;
  const states = new Map();

  function normalizeScopeId(scopeId) {
    if (scopeId === undefined || scopeId === null) {
      return 'default';
    }
    if (typeof scopeId !== 'string' || scopeId.trim().length === 0) {
      throw new TypeError('scopeId must be a non-empty string');
    }
    return scopeId;
  }

  function peekState(scopeId) {
    return states.get(normalizeScopeId(scopeId));
  }

  function emptyState() {
    return { enabled: initiallyEnabled, iteration: 0, bank: [] };
  }

  function ensureState(scopeId) {
    const key = normalizeScopeId(scopeId);
    let state = states.get(key);
    if (state === undefined) {
      state = emptyState();
      states.set(key, state);
    }
    return state;
  }

  function snapshotOf(scopeId) {
    const state = peekState(scopeId) ?? emptyState();
    return {
      scopeId: normalizeScopeId(scopeId),
      enabled: state.enabled,
      iteration: state.iteration,
      bank: state.bank.map((record) => ({ id: record.id, code: record.code, score: record.score }))
    };
  }

  const control = {
    setEnabled(enabled, scopeId) {
      if (typeof enabled !== 'boolean') {
        throw new TypeError('setEnabled requires a boolean');
      }
      const state = ensureState(scopeId);
      state.enabled = enabled;
      return { ok: true, enabled: state.enabled };
    },
    setIteration(iteration, scopeId) {
      if (!Number.isInteger(iteration) || iteration < 1) {
        throw new RangeError('setIteration requires an integer of at least 1');
      }
      const state = ensureState(scopeId);
      state.iteration = iteration;
      return { ok: true, iteration: state.iteration };
    },
    replaceBank(bank, scopeId) {
      let normalized;
      try {
        normalized = normalizeFunctionBank(bank);
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      const state = ensureState(scopeId);
      state.bank = normalized;
      return { ok: true, count: normalized.length };
    },
    getSnapshot(scopeId) {
      return snapshotOf(scopeId);
    },
    reset(scopeId) {
      const key = normalizeScopeId(scopeId);
      states.delete(key);
      return { ok: true, scopeId: key };
    }
  };

  ctx.provide('medFbkControl', control);

  function scopeIdFromAssembly(assembleCtx) {
    const candidates = [
      assembleCtx?.sessionId,
      assembleCtx?.session?.id,
      assembleCtx?.agent?.session?.id
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) {
        return candidate;
      }
    }
    return 'default';
  }

  ctx.systemPrompt.section({
    name: 'medFbk-feedback',
    order: 700,
    text: (assembleCtx) => {
      const state = peekState(scopeIdFromAssembly(assembleCtx)) ?? emptyState();
      return evaluateFunctionBankFeedback(state).text;
    }
  });
}
