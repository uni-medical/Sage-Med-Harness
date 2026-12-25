// LOCKED: false
export const name = 'med-dedupe-history-images';
export const inject = ['systemPrompt'];
export const DEFAULT_SESSION_KEY = '__default__';

const HISTORY_START = '[medDedupeHistoryImages history start]';
const HISTORY_END = '[medDedupeHistoryImages history end]';
const CURRENT_START = '[medDedupeHistoryImages current images start]';
const CURRENT_END = '[medDedupeHistoryImages current images end]';

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`med-dedupe-history-images: ${label} must be an object`);
  }
  return value;
}

export function normalizeSessionKey(sessionId) {
  if (sessionId === undefined || sessionId === null) return DEFAULT_SESSION_KEY;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('med-dedupe-history-images: sessionId must be a non-empty string when provided');
  }
  return sessionId;
}

function validateHistory(history) {
  if (!Array.isArray(history)) {
    throw new TypeError('med-dedupe-history-images: input history must be an array of message objects');
  }
  const checked = [];
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    requireObject(message, `history[${index}]`);
    if (typeof message.role !== 'string' || message.role.length === 0) {
      throw new TypeError(`med-dedupe-history-images: history[${index}].role must be a non-empty string`);
    }
    if (message.text !== undefined && typeof message.text !== 'string') {
      throw new TypeError(`med-dedupe-history-images: history[${index}].text must be a string when present`);
    }
    if (message.images !== undefined) {
      if (!Array.isArray(message.images)) {
        throw new TypeError(`med-dedupe-history-images: history[${index}].images must be an array of non-empty encoded image strings`);
      }
      for (const image of message.images) {
        if (typeof image !== 'string' || image.length === 0) {
          throw new TypeError(`med-dedupe-history-images: history[${index}].images must be an array of non-empty encoded image strings`);
        }
      }
    }
    checked.push(message);
  }
  return checked;
}

function validateCurrentQuestionImages(value) {
  if (!Array.isArray(value)) {
    throw new TypeError('med-dedupe-history-images: currentQuestionImages must be an array of non-empty encoded image strings');
  }
  const checked = [];
  for (const image of value) {
    if (typeof image !== 'string' || image.length === 0) {
      throw new TypeError('med-dedupe-history-images: currentQuestionImages must be an array of non-empty encoded image strings');
    }
    checked.push(image);
  }
  return checked;
}

export function normalizeContextInput(input) {
  requireObject(input, 'input');
  if (input.history === undefined) {
    throw new TypeError('med-dedupe-history-images: missing required input history');
  }
  if (input.currentQuestionImages === undefined) {
    throw new TypeError('med-dedupe-history-images: missing required input currentQuestionImages');
  }
  if (typeof input.isPathChatPlus !== 'boolean') {
    throw new TypeError('med-dedupe-history-images: required trigger state isPathChatPlus must be a boolean supplied by the host');
  }
  if (typeof input.memoryRequiresPrune !== 'boolean') {
    throw new TypeError('med-dedupe-history-images: required trigger state memoryRequiresPrune must be a boolean supplied by the host');
  }
  const controlEnabled = input.controlEnabled === undefined ? true : input.controlEnabled;
  if (typeof controlEnabled !== 'boolean') {
    throw new TypeError('med-dedupe-history-images: controlEnabled must be a boolean when provided');
  }
  return {
    history: validateHistory(input.history),
    currentQuestionImages: validateCurrentQuestionImages(input.currentQuestionImages),
    isPathChatPlus: input.isPathChatPlus,
    memoryRequiresPrune: input.memoryRequiresPrune,
    controlEnabled
  };
}

export function computePrunedContext(input) {
  const normalized = normalizeContextInput(input);
  const duplicateImages = new Set(normalized.currentQuestionImages);
  let duplicateFound = false;
  for (const message of normalized.history) {
    if (!Array.isArray(message.images)) continue;
    for (const image of message.images) {
      if (duplicateImages.has(image)) {
        duplicateFound = true;
        break;
      }
    }
    if (duplicateFound) break;
  }
  const applied = normalized.controlEnabled && normalized.isPathChatPlus && normalized.memoryRequiresPrune && duplicateFound;
  let removedCount = 0;
  const history = [];
  for (const message of normalized.history) {
    const copy = { ...message };
    if (Array.isArray(message.images)) {
      if (applied) {
        const kept = [];
        for (const image of message.images) {
          if (duplicateImages.has(image)) removedCount += 1;
          else kept.push(image);
        }
        copy.images = kept;
      } else {
        copy.images = message.images.slice();
      }
    }
    history.push(copy);
  }
  return {
    history,
    currentQuestionImages: normalized.currentQuestionImages.slice(),
    applied,
    removedCount,
    isPathChatPlus: normalized.isPathChatPlus,
    memoryRequiresPrune: normalized.memoryRequiresPrune,
    controlEnabled: normalized.controlEnabled
  };
}

export function renderPrunedContext(computed) {
  if (computed === null || typeof computed !== 'object' || !Array.isArray(computed.history) || !Array.isArray(computed.currentQuestionImages)) {
    throw new TypeError('med-dedupe-history-images: renderPrunedContext requires a computed context');
  }
  const lines = [HISTORY_START];
  for (const message of computed.history) lines.push(JSON.stringify(message));
  lines.push(HISTORY_END, CURRENT_START, JSON.stringify(computed.currentQuestionImages), CURRENT_END);
  return lines.join('\n');
}

export function sessionIdFromAssembleCtx(assembleCtx) {
  if (assembleCtx === null || typeof assembleCtx !== 'object') return null;
  const candidates = [assembleCtx.sessionId, assembleCtx.session?.id, assembleCtx.agent?.session?.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

export function createHistoryContextStore(options = {}) {
  const controlEnabled = options?.controlEnabled === undefined ? true : options.controlEnabled;
  if (typeof controlEnabled !== 'boolean') {
    throw new TypeError('med-dedupe-history-images: controlEnabled must be a boolean when provided');
  }
  const entries = new Map();
  return {
    update(input) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('med-dedupe-history-images: update requires an input object');
      }
      const key = normalizeSessionKey(input.sessionId);
      const computed = computePrunedContext({
        history: input.history,
        currentQuestionImages: input.currentQuestionImages,
        isPathChatPlus: input.isPathChatPlus,
        memoryRequiresPrune: input.memoryRequiresPrune,
        controlEnabled
      });
      entries.set(key, computed);
      return computed;
    },
    get(options = {}) {
      return entries.get(normalizeSessionKey(options?.sessionId)) ?? null;
    },
    clear(options = {}) {
      entries.delete(normalizeSessionKey(options?.sessionId));
    },
    clearAll() {
      entries.clear();
    },
    size() {
      return entries.size;
    }
  };
}

export function apply(ctx, config = {}) {
  const store = createHistoryContextStore({ controlEnabled: config?.controlEnabled });
  ctx.provide('medDedupeHistoryImages', {
    update(input) { return store.update(input); },
    get(options) { return store.get(options); },
    clear(options) { store.clear(options); },
    clearAll() { store.clearAll(); }
  });
  ctx.systemPrompt.section({
    name: 'med-dedupe-history-images-context',
    order: 700,
    text(assembleCtx) {
      const computed = store.get({ sessionId: sessionIdFromAssembleCtx(assembleCtx) });
      return computed === null ? '' : renderPrunedContext(computed);
    }
  });
  ctx.effect(() => () => {
    store.clearAll();
  });
}
