// LOCKED: false
export const name = 'ethos-ctx-memory';

export const inject = ['systemPrompt', 'tools'];

const DEFAULT_SCOPE = 'scope:default';

export function createScopeState() {
  return { findings: [], caseText: null, draftResponse: '', retrieved: [], reviewActive: false };
}

export function normalizeFinding(finding) {
  if (typeof finding === 'string') {
    let value;
    try {
      value = JSON.parse(finding);
    } catch (error) {
      throw new Error('finding string must be valid JSON');
    }
    return normalizeFinding(value);
  }
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    throw new Error('finding must be an object or JSON string of an object');
  }
  return { ...finding };
}

export function normalizeGuidelines(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error('guidelines must be an array');
  return raw.map((item, index) => {
    if (typeof item === 'string') {
      if (item.trim() === '') throw new Error('guideline[' + index + '] must be a non-empty string');
      return { id: 'guideline-' + (index + 1), text: item };
    }
    if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.text === 'string' && item.text.trim() !== '') {
      const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id : 'guideline-' + (index + 1);
      return { id, text: item.text };
    }
    throw new Error('guideline[' + index + '] must be a non-empty string or { id, text } object');
  });
}

export function hashedEmbed(text, dims = 128) {
  if (typeof text !== 'string') throw new Error('text must be a string');
  if (!Number.isInteger(dims) || dims <= 0) throw new Error('dims must be a positive integer');
  const vector = new Array(dims).fill(0);
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const features = [];
  for (const token of tokens) {
    features.push('w:' + token);
    const padded = '^' + token + '$';
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      features.push('c:' + padded.slice(i, i + 3));
    }
  }
  for (const feature of features) {
    let hash = 2166136263;
    for (let i = 0; i < feature.length; i += 1) {
      hash = (hash * 31 + feature.charCodeAt(i)) | 0;
    }
    const index = Math.abs(hash) % dims;
    vector[index] += (hash & 1) ? 1 : -1;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return vector;
  return vector.map(value => value / norm);
}

export function cosinSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    throw new Error('vectors must be arrays of equal length');
  }
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) throw new Error('vector entries must be finite numbers');
    dot += a[i] * b[i];
  }
  return dot;
}

export function denseRetrieve(query, guidelines, topK = 3, minScore = 0) {
  if (typeof query !== 'string') throw new Error('query must be a string');
  if (!Number.isInteger(topK) || topK < 0) throw new Error('topK must be a non-negative integer');
  if (!Number.isFinite(minScore)) throw new Error('minScore must be a finite number');
  const normalized = normalizeGuidelines(guidelines);
  if (topK === 0 || normalized.length === 0 || query.trim() === '') return [];
  const queryVector = hashedEmbed(query);
  const scored = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const guide = normalized[i];
    const score = cosinSimilarity(queryVector, hashedEmbed(guide.text));
    if (score > minScore) scored.push({ id: guide.id, text: guide.text, score, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, topK).map(item => ({ id: item.id, text: item.text, score: item.score }));
}

export function appendFinding(state, finding) {
  if (!state || !Array.isArray(state.findings)) throw new Error('state must be a context-memory state');
  return { ...state, findings: [...state.findings, normalizeFinding(finding)] };
}

export function prepareReview(state, options = {}) {
  if (!state || !Array.isArray(state.findings)) throw new Error('state must be a context-memory state');
  const opts = options ?? {};
  if (typeof opts.caseText !== 'string' || opts.caseText.trim() === '') throw new Error('caseText must be a non-empty string');
  const draftResponse = opts.draftResponse == null ? '' : opts.draftResponse;
  if (typeof draftResponse !== 'string') throw new Error('draftResponse must be a string when provided');
  const query = draftResponse.trim() === '' ? opts.caseText : opts.caseText + ' ' + draftResponse;
  const retrieved = denseRetrieve(query, opts.guidelines ?? [], opts.topK ?? 3, opts.minScore ?? 0);
  return { ...state, caseText: opts.caseText, draftResponse, retrieved, reviewActive: true };
}

function formatFinding(finding) {
  if (typeof finding === 'string') return finding;
  try {
    return JSON.stringify(finding);
  } catch (error) {
    return String(finding);
  }
}

export function renderReviewContext(state, options = {}) {
  if (options?.disabled === true) return '';
  if (!state || state.reviewActive !== true) return '';
  const findings = Array.isArray(state.findings) ? state.findings : [];
  const retrieved = Array.isArray(state.retrieved) ? state.retrieved : [];
  const lines = ['## ETHOS review context'];
  lines.push('Runtime findings (' + findings.length + '):');
  if (findings.length === 0) lines.push('- (none)');
  else for (const finding of findings) lines.push('- ' + formatFinding(finding));
  lines.push('Guidelines (' + retrieved.length + '):');
  if (retrieved.length === 0) lines.push('- (none)');
  else for (const guide of retrieved) {
    const id = guide && typeof guide.id === 'string' && guide.id ? '[' + guide.id + '] ' : '';
    const text = guide && typeof guide.text === 'string' ? guide.text : JSON.stringify(guide);
    lines.push('- ' + id + text);
  }
  return lines.join('\n');
}

export function scopeFromAgent(agent) {
  if (typeof agent === 'string' && agent) return 'session:' + agent;
  if (!agent || typeof agent !== 'object') return DEFAULT_SCOPE;
  const session = agent.session;
  let id = null;
  if (typeof session === 'string' && session) id = session;
  else if (session && typeof session === 'object') {
    if (typeof session.id === 'string' && session.id) id = session.id;
    else if (typeof session.sessionId === 'string' && session.sessionId) id = session.sessionId;
  }
  if (!id && typeof agent.sessionId === 'string' && agent.sessionId) id = agent.sessionId;
  return id ? 'session:' + id : DEFAULT_SCOPE;
}

export function scopeFromAssemble(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return DEFAULT_SCOPE;
  const nested = scopeFromAgent(assembleCtx.agent);
  if (nested !== DEFAULT_SCOPE) return nested;
  return scopeFromAgent(assembleCtx);
}

export function apply(ctx, config = {}) {
  const disabled = config?.disabled === true;
  const guides = normalizeGuidelines(config?.guidelines ?? []);
  const topK = Number.isInteger(config?.topK) && config.topK >= 0 ? config.topK : 3;
  const minScore = Number.isFinite(config?.minScore) ? config.minScore : 0;
  const sectionOrder = Number.isFinite(config?.sectionOrder) ? config.sectionOrder : 60;
  const store = new Map();
  const currentState = scope => store.get(scope) ?? createScopeState();

  ctx.tools.register({
    name: 'ethosCtxMemoryRecordFinding',
    description: 'Record an externally generated ETHOS finding into the runtime accumulation for this session scope. Does not detect, judge, block, or count review rounds.',
    parameters: {
      type: 'object',
      properties: {
        finding: {
          oneOf: [{ type: 'object' }, { type: 'string' }],
          description: 'Structured finding produced upstream, or its JSON string form.'
        }
      },
      required: ['finding']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scope = scopeFromAgent(exec?.agent);
      const next = appendFinding(currentState(scope), args?.finding);
      store.set(scope, next);
      return { ok: true, findingCount: next.findings.length };
    }
  });

  ctx.tools.register({
    name: 'ethosCtxMemoryPrepareReview',
    description: 'Mark review-step start for this session scope, read accumulated findings, dense-retrieve case-relevant guidelines from configured passages, and expose the assembled context for host prompt injection.',
    parameters: {
      type: 'object',
      properties: {
        caseText: { type: 'string', description: 'Current case or query.' },
        draftResponse: { type: 'string', description: 'Optional draft response used to position dense retrieval.' }
      },
      required: ['caseText']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scope = scopeFromAgent(exec?.agent);
      const next = prepareReview(currentState(scope), {
        caseText: args?.caseText,
        draftResponse: args?.draftResponse,
        guidelines: guides,
        topK,
        minScore
      });
      store.set(scope, next);
      return {
        ok: true,
        findingCount: next.findings.length,
        guideCount: next.retrieved.length,
        context: disabled ? '' : renderReviewContext(next)
      };
    }
  });

  ctx.tools.register({
    name: 'ethosCtxMemoryClear',
    description: 'Clear context-memory state for the current session scope, or the isolated default scope for session-less calls.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (_args, exec) => {
      const scope = scopeFromAgent(exec?.agent);
      store.delete(scope);
      return { ok: true };
    }
  });

  ctx.systemPrompt.section({
    name: 'ethos-ctx-memory-review',
    order: sectionOrder,
    text: assembleCtx => {
      if (disabled) return '';
      const scope = scopeFromAssemble(assembleCtx);
      const state = store.get(scope);
      if (!state) return '';
      return renderReviewContext(state);
    }
  });

  ctx.effect(() => {
    return () => {
      store.clear();
    };
  });
}
