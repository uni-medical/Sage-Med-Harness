// LOCKED: false
export const name = 'medctx-evidence-memory';
export const inject = ['systemPrompt', 'tools'];
export const toolName = 'medctx-submit-evidence';

const SECTION_NAME = 'medctx-evidence-ri';
const DEFAULT_SCOPE = 'medctx:sessionless';
const END_EVENTS = new Set(['session/end', 'session/closed', 'session/disposed', 'session/deleted']);

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function resolveScope(source) {
  const candidates = [
    source?.session?.id,
    source?.sessionId,
    typeof source?.session === 'string' ? source.session : undefined,
    source?.agent?.session?.id,
    source?.agent?.sessionId,
    source?.agent?.session?.sessionId,
    typeof source?.agent?.session === 'string' ? source.agent.session : undefined,
    source?.session?.sessionId
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return DEFAULT_SCOPE;
}

function scopeKey(scope) {
  return (typeof scope === 'string' && scope.trim().length > 0) ? scope : DEFAULT_SCOPE;
}

export function validateSubmission(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'submission must be an object' };
  if (!hasText(input.query)) return { ok: false, reason: 'query (x) must be a non-empty string' };
  if (!hasText(input.hypothesis)) return { ok: false, reason: 'hypothesis (y) must be a non-empty string' };
  if (!Array.isArray(input.subQuestions) || input.subQuestions.length === 0) return { ok: false, reason: 'subQuestions (Qi) must be a non-empty array' };
  const subQuestions = [];
  const allowed = new Set();
  for (const raw of input.subQuestions) {
    if (!hasText(raw)) return { ok: false, reason: 'every sub-question must be a non-empty string' };
    const q = raw.trim();
    if (allowed.has(q)) return { ok: false, reason: 'sub-questions in Qi must be unique' };
    allowed.add(q);
    subQuestions.push(q);
  }
  if (!Array.isArray(input.retrieved)) return { ok: false, reason: 'retrieved must be an array' };
  const retrievedByQ = new Map();
  for (const entry of input.retrieved) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'retrieved entry must be an object' };
    if (!hasText(entry.subQuestion)) return { ok: false, reason: 'retrieved entry subQuestion must be a non-empty string' };
    if (!Array.isArray(entry.documents)) return { ok: false, reason: 'retrieved entry documents must be an array' };
    const q = entry.subQuestion.trim();
    if (!allowed.has(q)) continue;
    let bucket = retrievedByQ.get(q);
    if (!bucket) { bucket = []; retrievedByQ.set(q, bucket); }
    for (const doc of entry.documents) {
      if (typeof doc === 'string') {
        const text = doc.trim();
        if (text.length > 0) bucket.push({ text, source: '', title: '' });
        continue;
      }
      if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, reason: 'retrieved document must be an object or string' };
      const text = hasText(doc.excerpt) ? doc.excerpt.trim() : hasText(doc.text) ? doc.text.trim() : hasText(doc.content) ? doc.content.trim() : '';
      if (!text) continue;
      const source = hasText(doc.source) ? doc.source.trim() : '';
      const title = hasText(doc.title) ? doc.title.trim() : '';
      bucket.push({ text, source, title });
    }
  }
  for (const q of subQuestions) {
    if (!retrievedByQ.has(q)) return { ok: false, reason: 'retrieved documents missing for sub-question: ' + q };
  }
  return { ok: true, normalized: { query: input.query.trim(), hypothesis: input.hypothesis.trim(), subQuestions, retrievedByQ } };
}

export function buildEvidenceReport(input) {
  const checked = validateSubmission(input);
  if (!checked.ok) return checked;
  const n = checked.normalized;
  const lines = [
    'Evidence report (Ri) for task: ' + n.query,
    'Candidate hypothesis: ' + n.hypothesis
  ];
  for (const q of n.subQuestions) {
    lines.push('Subquestion: ' + q);
    const docs = n.retrievedByQ.get(q) ?? [];
    if (docs.length === 0) { lines.push('- (no usable document content)'); continue; }
    for (const doc of docs) {
      const meta = [];
      if (doc.source) meta.push('source: ' + doc.source);
      if (doc.title) meta.push('title: ' + doc.title);
      lines.push(meta.length > 0 ? '- ' + doc.text + ' [' + meta.join('; ') + ']' : '- ' + doc.text);
    }
  }
  return { ok: true, report: lines.join('\n') };
}

export function storeReport(state, scope, input) {
  const built = buildEvidenceReport(input);
  if (!built.ok) return built;
  state.set(scopeKey(scope), built.report);
  return built;
}

export function readReport(state, scope) {
  const value = state.get(scopeKey(scope));
  return typeof value === 'string' ? value : '';
}

export function renderContextText(state, scope) {
  const report = readReport(state, scope);
  if (!report) return '';
  return '## Context-memory evidence (medctx-evidence-ri)\n' + report;
}

const parameters = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Original task/query x.' },
    hypothesis: { type: 'string', description: 'Candidate hypothesis y under investigation.' },
    subQuestions: { type: 'array', items: { type: 'string' }, description: 'Current decomposed subquestion set Qi for this iteration.' },
    retrieved: {
      type: 'array',
      description: 'Top-k retrieved documents for each q in Qi, grouped by subquestion.',
      items: {
        type: 'object',
        properties: {
          subQuestion: { type: 'string' },
          documents: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                excerpt: { type: 'string' },
                text: { type: 'string' },
                content: { type: 'string' },
                title: { type: 'string' },
                source: { type: 'string' }
              }
            }
          }
        },
        required: ['subQuestion', 'documents']
      }
    }
  },
  required: ['query', 'hypothesis', 'subQuestions', 'retrieved']
};

export function apply(ctx, config = {}) {
  const state = new Map();
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 650,
    text: (assembleCtx) => renderContextText(state, resolveScope(assembleCtx))
  });
  ctx.tools.register({
    name: toolName,
    description: 'Update only the context-memory evidence report Ri for an already-dispatched AssistAgent iteration from the current subquestion set Qi and its top-k retrieved documents. Does not judge uncertainty, dispatch agents, stop iterations, or aggregate reports.',
    parameters,
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const built = storeReport(state, resolveScope(exec), args);
      if (!built.ok) return { updated: false, reason: built.reason };
      return { updated: true, report: built.report };
    }
  });
  ctx.effect(() => () => {
    state.clear();
  });
  ctx.on('session/event', (session, event) => {
    if (!END_EVENTS.has(event?.type)) return;
    const id = session?.id;
    if (typeof id === 'string' && id.trim().length > 0) state.delete(id);
  });
}
