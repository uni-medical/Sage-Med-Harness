// LOCKED: false
export const name = 'paginated-seed-candidate-pools';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_KEY = '__omopPagination_default__';
const SECTION_NAME = 'omopPagination-seed-candidate-pools';
const TOOL_NAME = 'omopPaginationControl';

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createInitialState(config = {}) {
  const rawTarget = config?.targetVocabularies;
  const targetVocabularies = isStringArray(rawTarget) ? rawTarget.slice() : null;
  const rawPageSize = config?.pageSize;
  const pageSize = Number.isInteger(rawPageSize) && rawPageSize > 0 ? rawPageSize : null;
  return {
    enabled: config?.enabled === true,
    targetVocabularies,
    seedPool: [],
    candidatePool: [],
    pageSize,
    stopped: false
  };
}

function copyState(state) {
  const target = state.targetVocabularies;
  return {
    enabled: state.enabled === true,
    targetVocabularies: target === null || target === undefined ? null : target.slice(),
    seedPool: state.seedPool.map((concept) => ({...concept})),
    candidatePool: state.candidatePool.map((concept) => ({...concept})),
    pageSize: state.pageSize ?? null,
    stopped: state.stopped === true
  };
}

export function setControlEnabled(state, enabled) {
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
  const next = copyState(state);
  next.enabled = enabled;
  return next;
}

export function paginate(items, pageSize, pageIndex) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  if (!Number.isInteger(pageSize) || pageSize <= 0) throw new TypeError('pageSize must be a positive integer');
  if (!Number.isInteger(pageIndex) || pageIndex < 0) throw new TypeError('pageIndex must be a non-negative integer');
  if (items.length === 0) {
    if (pageIndex === 0) return [];
    throw new RangeError('pageIndex out of range');
  }
  const start = pageIndex * pageSize;
  if (start >= items.length) throw new RangeError('pageIndex out of range');
  return items.slice(start, start + pageSize);
}

function rejected(reason, missing, state) {
  return { accepted: false, reason, missing: missing ?? [], state: copyState(state), page: null };
}

function mergePool(pool, incoming, mergeKey, onDuplicate) {
  const merged = pool.map((concept) => ({...concept}));
  for (const concept of incoming) {
    const key = String(concept[mergeKey]);
    let foundIndex = -1;
    for (let index = 0; index < merged.length; index += 1) {
      if (String(merged[index][mergeKey]) === key) {
        foundIndex = index;
        break;
      }
    }
    if (foundIndex === -1) {
      merged.push({...concept});
    } else if (onDuplicate === 'replace-existing') {
      merged[foundIndex] = {...concept};
    }
  }
  return merged;
}

export function processRecommendationPage(state, event) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (state.enabled !== true) return rejected('disabled', [], state);
  if (state.stopped === true) return rejected('stopped', [], state);
  const ev = event ?? {};
  if (!Array.isArray(ev.items)) return rejected('missing-or-invalid-items', ['items'], state);
  const pageSize = ev.pageSize !== undefined ? ev.pageSize : state.pageSize;
  if (!Number.isInteger(pageSize) || pageSize <= 0) return rejected('missing-or-invalid-page-size', ['pageSize'], state);
  let pageItems;
  let pageIndexUsed = null;
  if (ev.pageIndex !== undefined) {
    if (!Number.isInteger(ev.pageIndex) || ev.pageIndex < 0) return rejected('invalid-pageIndex', ['pageIndex'], state);
    try {
      pageItems = paginate(ev.items, pageSize, ev.pageIndex);
    } catch (error) {
      if (error instanceof RangeError) return rejected('page-out-of-range', ['pageIndex'], state);
      return rejected('invalid-pagination', ['pageIndex'], state);
    }
    pageIndexUsed = ev.pageIndex;
  } else {
    if (ev.items.length > pageSize) return rejected('pageIndex-required-for-multi-page-input', ['pageIndex'], state);
    pageItems = ev.items.slice();
  }
  if (!isStringArray(ev.relevantIds)) return rejected('missing-or-invalid-relevantIds', ['relevantIds'], state);
  let targetList = null;
  if (ev.targetVocabularies !== undefined) {
    if (!isStringArray(ev.targetVocabularies)) return rejected('invalid-targetVocabularies', ['targetVocabularies'], state);
    targetList = ev.targetVocabularies.slice();
  } else if (isStringArray(state.targetVocabularies)) {
    targetList = state.targetVocabularies.slice();
  }
  if (targetList === null) return rejected('missing-targetVocabularies', ['targetVocabularies'], state);
  if (typeof ev.mergeKey !== 'string' || ev.mergeKey.length === 0) return rejected('missing-or-invalid-mergeKey', ['mergeKey'], state);
  if (ev.onDuplicate !== 'keep-existing' && ev.onDuplicate !== 'replace-existing') return rejected('missing-or-invalid-onDuplicate', ['onDuplicate'], state);
  if (!Array.isArray(ev.evictKeys) || !ev.evictKeys.every((item) => typeof item === 'string')) return rejected('missing-or-invalid-evictKeys', ['evictKeys'], state);
  if (typeof ev.stopAfterPage !== 'boolean') return rejected('missing-or-invalid-stopAfterPage', ['stopAfterPage'], state);
  for (const item of pageItems) {
    if (!isPlainObject(item)) return rejected('invalid-item', ['items'], state);
    if (typeof item.id !== 'string' || item.id.length === 0) return rejected('missing-item-id', ['items.id'], state);
    if (typeof item.vocabulary !== 'string' || item.vocabulary.length === 0) return rejected('missing-item-vocabulary', ['items.vocabulary'], state);
    if (item[ev.mergeKey] === undefined || item[ev.mergeKey] === null || String(item[ev.mergeKey]).length === 0) return rejected('missing-merge-key-on-item', ['mergeKey'], state);
  }
  const relevantSet = new Set(ev.relevantIds);
  const targetSet = new Set(targetList);
  const seedIncoming = pageItems.filter((item) => relevantSet.has(item.id));
  const candidateIncoming = pageItems.filter((item) => targetSet.has(item.vocabulary));
  const next = copyState(state);
  next.targetVocabularies = targetList;
  next.pageSize = pageSize;
  next.seedPool = mergePool(next.seedPool, seedIncoming, ev.mergeKey, ev.onDuplicate);
  next.candidatePool = mergePool(next.candidatePool, candidateIncoming, ev.mergeKey, ev.onDuplicate);
  const evictSet = new Set(ev.evictKeys);
  if (evictSet.size > 0) {
    next.seedPool = next.seedPool.filter((item) => !evictSet.has(String(item[ev.mergeKey])));
    next.candidatePool = next.candidatePool.filter((item) => !evictSet.has(String(item[ev.mergeKey])));
  }
  if (ev.stopAfterPage) next.stopped = true;
  return {
    accepted: true,
    reason: null,
    missing: [],
    state: next,
    page: {
      pageSize,
      pageIndex: pageIndexUsed,
      itemCount: pageItems.length,
      itemIds: pageItems.map((item) => item.id)
    }
  };
}

export function renderPoolsPrompt(state) {
  if (!state || state.enabled !== true) return '';
  const seed = state.seedPool ?? [];
  const candidate = state.candidatePool ?? [];
  if (seed.length === 0 && candidate.length === 0 && state.stopped !== true) return '';
  const vocabularyLabel = state.targetVocabularies === null ? 'unspecified' : state.targetVocabularies.join(',');
  const lines = [
    '[omopPagination] paginated recommendation context',
    'target-vocabulary=' + vocabularyLabel,
    'seed-pool (relevant concepts from any vocabulary)=' + JSON.stringify(seed),
    'candidate-pool (concepts within target vocabulary only)=' + JSON.stringify(candidate)
  ];
  if (state.stopped === true) lines.push('iteration-stop=explicitly-signaled');
  return lines.join('\n');
}

function extractSessionKey(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return DEFAULT_KEY;
  const candidates = [
    assembleCtx.sessionId,
    assembleCtx.session?.id,
    assembleCtx.session,
    assembleCtx.agent?.sessionId,
    assembleCtx.agent?.session?.id,
    assembleCtx.agent?.session,
    assembleCtx.ctx?.sessionId,
    assembleCtx.ctx?.session?.id
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.length > 0) return item;
    if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0) return item.id;
  }
  return DEFAULT_KEY;
}

function extractToolSessionKey(exec) {
  const session = exec?.agent?.session;
  if (typeof session === 'string' && session.length > 0) return session;
  if (session && typeof session === 'object' && typeof session.id === 'string' && session.id.length > 0) return session.id;
  const sessionId = exec?.agent?.sessionId;
  if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId;
  return DEFAULT_KEY;
}

function toolView(outcome) {
  const state = outcome.state;
  return {
    accepted: outcome.accepted === true,
    reason: outcome.reason ?? null,
    missing: outcome.missing ?? [],
    controlEnabled: state.enabled,
    stopped: state.stopped,
    targetVocabularies: state.targetVocabularies === null ? null : state.targetVocabularies.slice(),
    pageSize: state.pageSize,
    seedPool: state.seedPool.map((concept) => ({...concept})),
    candidatePool: state.candidatePool.map((concept) => ({...concept})),
    page: outcome.page ?? null
  };
}

export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  const states = new Map();
  const getState = (key) => {
    if (!states.has(key)) states.set(key, createInitialState(cfg));
    return states.get(key);
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { states.clear(); });
  }
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 60,
    text: (assembleCtx) => {
      const state = states.get(extractSessionKey(assembleCtx));
      return state ? renderPoolsPrompt(state) : '';
    }
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Control paginated recommendation processing: enable or disable the control, process one explicitly paginated page into session seed/candidate pools, inspect pools, or reset session state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enable', 'disable', 'processPage', 'inspect', 'reset'] },
        items: { type: 'array', items: { type: 'object' } },
        pageSize: { type: 'integer' },
        pageIndex: { type: 'integer' },
        relevantIds: { type: 'array', items: { type: 'string' } },
        targetVocabularies: { type: 'array', items: { type: 'string' } },
        mergeKey: { type: 'string' },
        onDuplicate: { type: 'string', enum: ['keep-existing', 'replace-existing'] },
        evictKeys: { type: 'array', items: { type: 'string' } },
        stopAfterPage: { type: 'boolean' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = extractToolSessionKey(exec);
      const current = getState(key);
      const action = args?.action;
      if (action === 'enable') {
        const next = setControlEnabled(current, true);
        states.set(key, next);
        return toolView({ accepted: true, reason: null, missing: [], state: next, page: null });
      }
      if (action === 'disable') {
        const next = setControlEnabled(current, false);
        states.set(key, next);
        return toolView({ accepted: true, reason: null, missing: [], state: next, page: null });
      }
      if (action === 'reset') {
        const next = createInitialState(cfg);
        states.set(key, next);
        return toolView({ accepted: true, reason: null, missing: [], state: next, page: null });
      }
      if (action === 'inspect') {
        return toolView({ accepted: true, reason: null, missing: [], state: current, page: null });
      }
      if (action === 'processPage') {
        const outcome = processRecommendationPage(current, {
          items: args.items,
          pageSize: args.pageSize,
          pageIndex: args.pageIndex,
          relevantIds: args.relevantIds,
          targetVocabularies: args.targetVocabularies,
          mergeKey: args.mergeKey,
          onDuplicate: args.onDuplicate,
          evictKeys: args.evictKeys,
          stopAfterPage: args.stopAfterPage
        });
        states.set(key, outcome.state);
        return toolView(outcome);
      }
      throw new Error('unsupported action: ' + String(action));
    }
  });
  return undefined;
}
