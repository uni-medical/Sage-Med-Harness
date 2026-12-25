// LOCKED: false
export const name = 'context-memory-design';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_ORDER = 650;
const DROP_KEYS = new Set([
  'rawdata', 'rawrows', 'rawrow', 'rows', 'rowdata', 'records', 'samples',
  'samplerows', 'sample', 'head', 'preview', 'previewrows', 'dataframe',
  'summarystats', 'summarystatistics', 'summary', 'summaries', 'stats',
  'statistics', 'aggregates', 'aggregate', 'aggregation', 'mean', 'median',
  'mode', 'min', 'max', 'count', 'counts', 'distribution', 'std',
  'variance', 'average', 'total', 'sum', 'sums'
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function cleanMetadata(value) {
  const gone = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (depth > 12) {
      gone.push('$depth');
      return undefined;
    }
    if (node === null) return null;
    const kind = typeof node;
    if (kind === 'string' || kind === 'boolean') return node;
    if (kind === 'number') return Number.isFinite(node) ? node : undefined;
    if (kind !== 'object') return undefined;
    if (seen.has(node)) {
      gone.push('$cycle');
      return undefined;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      const list = [];
      for (const item of node) {
        const next = walk(item, depth + 1);
        if (next !== undefined) list.push(next);
      }
      return list;
    }
    const object = {};
    for (const key of Object.keys(node)) {
      if (DROP_KEYS.has(normalizeKey(key))) {
        gone.push(key);
        continue;
      }
      const next = walk(node[key], depth + 1);
      if (next !== undefined) object[key] = next;
    }
    return object;
  };
  const result = walk(value, 0);
  return { value: result, gone };
}

export function buildDesignState(input) {
  if (!isPlainObject(input)) throw new Error('design context input must be an object');
  if (typeof input.mainHypothesis !== 'string' || input.mainHypothesis.trim().length === 0) {
    throw new Error('mainHypothesis must be a non-empty string');
  }
  let iteration = null;
  if (input.iteration !== undefined && input.iteration !== null) {
    if (typeof input.iteration !== 'number' || !Number.isFinite(input.iteration) || Math.floor(input.iteration) !== input.iteration || input.iteration < 0) {
      throw new Error('iteration must be a non-negative integer');
    }
    iteration = input.iteration;
  }
  const rawHistory = input.history === undefined ? [] : input.history;
  if (!Array.isArray(rawHistory)) throw new Error('history must be an array');
  const history = [];
  for (let index = 0; index < rawHistory.length; index++) {
    const item = rawHistory[index];
    if (!isPlainObject(item)) throw new Error('history[' + index + '] must be an object');
    if (typeof item.subHypothesis !== 'string' || item.subHypothesis.trim().length === 0) {
      throw new Error('history[' + index + '].subHypothesis must be a non-empty string');
    }
    if (typeof item.outcome !== 'string') {
      throw new Error('history[' + index + '].outcome must be a string');
    }
    history.push({ subHypothesis: item.subHypothesis, outcome: item.outcome });
  }
  const rawTables = input.tables === undefined ? [] : input.tables;
  if (!Array.isArray(rawTables)) throw new Error('tables must be an array');
  const goneKeys = [];
  const tables = [];
  for (let index = 0; index < rawTables.length; index++) {
    const item = rawTables[index];
    if (!isPlainObject(item)) throw new Error('tables[' + index + '] must be an object');
    if (typeof item.name !== 'string' || item.name.trim().length === 0) {
      throw new Error('tables[' + index + '].name must be a non-empty string');
    }
    let rawSchema = item.schema;
    if (typeof rawSchema === 'string') {
      try {
        rawSchema = JSON.parse(rawSchema);
      } catch (error) {
        throw new Error('tables[' + index + '].schema must be an object or a JSON object string');
      }
    }
    if (!isPlainObject(rawSchema)) {
      throw new Error('tables[' + index + '].schema must be an object');
    }
    const cleaned = cleanMetadata(rawSchema);
    for (const key of cleaned.gone) goneKeys.push(key);
    tables.push({ name: item.name, schema: cleaned.value ?? {} });
  }
  const excluded = {
    rawRowsSubmitted: input.rawRows !== undefined || rawTables.some((item) => item.rawRows !== undefined || item.rows !== undefined || item.rawData !== undefined),
    summaryStatsSubmitted: input.summaryStats !== undefined || rawTables.some((item) => item.summaryStats !== undefined || item.stats !== undefined || item.statistics !== undefined),
    schemaKeysRemoved: goneKeys
  };
  const state = { iteration, mainHypothesis: input.mainHypothesis, history, tables };
  return {
    state,
    summary: {
      iteration,
      mainHypothesis: input.mainHypothesis,
      tableCount: tables.length,
      historyCount: history.length,
      excluded
    }
  };
}

function historyKey(entry) {
  return entry.subHypothesis.length + ':' + entry.subHypothesis + ':' + entry.outcome;
}

export function createDesignContextStore() {
  const states = new Map();
  return {
    set(key, input) {
      const built = buildDesignState(input);
      const prior = states.get(key);
      let history = built.state.history.slice();
      let historyAdded = history.length;
      if (prior && prior.mainHypothesis === built.state.mainHypothesis) {
        const merged = prior.history.slice();
        const seen = new Set();
        for (const item of merged) seen.add(historyKey(item));
        for (const item of history) {
          const itemKey = historyKey(item);
          if (!seen.has(itemKey)) {
            seen.add(itemKey);
            merged.push(item);
          }
        }
        historyAdded = merged.length - prior.history.length;
        history = merged;
      }
      const state = {
        iteration: built.state.iteration,
        mainHypothesis: built.state.mainHypothesis,
        history,
        tables: built.state.tables
      };
      states.set(key, state);
      return {
        ...built.summary,
        historyCount: history.length,
        historyAdded
      };
    },
    get(key) {
      return states.get(key);
    },
    clear() {
      states.clear();
    }
  };
}

export function renderDesignContext(state) {
  if (!state) return '';
  const lines = [];
  lines.push('## Design-step context (metadata-only)');
  lines.push('Use only the main hypothesis, prior sub-hypotheses with their outcomes, and the table schema metadata below.');
  lines.push('Do not use or request raw data rows or aggregate statistics.');
  lines.push('Main hypothesis H: ' + state.mainHypothesis);
  if (state.iteration !== null && state.iteration !== undefined) {
    lines.push('Step i: ' + state.iteration);
  }
  lines.push('Prior sub-hypotheses and outcomes:');
  if (state.history.length === 0) {
    lines.push('- (none)');
  } else {
    for (const item of state.history) {
      lines.push('- sub-hypothesis: ' + item.subHypothesis + ' | outcome: ' + item.outcome);
    }
  }
  lines.push('Table schema metadata (raw rows and aggregate statistics are excluded):');
  if (state.tables.length === 0) {
    lines.push('- (none)');
  } else {
    for (const table of state.tables) {
      lines.push('- ' + table.name + ': ' + JSON.stringify(table.schema));
    }
  }
  lines.push('Design constraints: using the history above, propose a sub-hypothesis that is novel (not redundant with prior proposals), implementable from the provided schema, and logically implied by H.');
  return lines.join('\n');
}

function scopeKeyFrom(source) {
  const session = source?.agent?.session ?? source?.session;
  const id = session?.id ?? session?.sessionId ?? source?.sessionId ?? source?.agent?.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : '__default__';
}

export function apply(ctx, config = {}) {
  const store = createDesignContextStore();
  const confOrder = config?.order;
  const order = (typeof confOrder === 'number' && Number.isFinite(confOrder)) ? confOrder : DEFAULT_ORDER;

  ctx.systemPrompt.section({
    name: 'cmem-design-ctx',
    order,
    text: (assembleCtx) => {
      const state = store.get(scopeKeyFrom(assembleCtx));
      return state ? renderDesignContext(state) : '';
    }
  });

  ctx.tools.register({
    name: 'cmem_set_design_ctx',
    description: 'Record the main hypothesis, accumulated prior sub-hypotheses with outcomes, and table schema metadata for the next design-step context. Raw row and aggregate-statistics fields are excluded from the stored context.',
    parameters: {
      type: 'object',
      properties: {
        iteration: { type: 'integer' },
        mainHypothesis: { type: 'string' },
        history: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              subHypothesis: { type: 'string' },
              outcome: { type: 'string' }
            },
            required: ['subHypothesis', 'outcome']
          }
        },
        tables: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              schema: { type: ['object', 'string'] },
              schema: { type: ['object', 'string'] },
              rawRows: { type: 'array' },
              summaryStats: { type: 'object' }
            },
            required: ['name']
          }
        },
        rawRows: { type: 'array' },
        summaryStats: { type: 'object' }
      },
      required: ['mainHypothesis']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scope = scopeKeyFrom(exec);
      const summary = store.set(scope, args);
      return {
        accepted: true,
        scope: scope === '__default__' ? 'default' : 'session',
        ...summary
      };
    }
  });

  ctx.effect(() => () => {
    store.clear();
  });
}