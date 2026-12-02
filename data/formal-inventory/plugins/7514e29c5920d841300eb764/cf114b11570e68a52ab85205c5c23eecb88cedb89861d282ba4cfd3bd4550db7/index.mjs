// LOCKED: false
// LOCKED: false
//
// Order-set retrieval-augmented context layer (contextMemory extension).
//
// The plugin registers exactly one uniquely prefixed systemPrompt section.  On
// every assembly it derives the query from the *current task of the agent being
// assembled* (never from install-time configuration), retrieves the top-K most
// similar documents from a host-provided corpus using deterministic bag-of-words
// TF-IDF cosine similarity, and injects the selected evidence.  It also exposes
// the retrieval store as the `orderSetsRagContext` host service so downstream
// code can retrieve, grow, shrink, and inspect the corpus.
//
// The native AgentFactory, agent loop, tool dispatch, and turn boundaries are
// untouched: this is a prompt-assembly contribution plus a read/write service.

const PREFIX = 'orderSetsRagContext';
const DEFAULT_TOP_K = 5;
const DEFAULT_MIN_SCORE = 0.0;
const DEFAULT_MAX_CHARS = 4000;
const DOC_CHAR_CAP = 600;

// Question words and light auxiliaries are not clinical content.  Leaving them
// in the vector makes unrelated documents collide on a single shared word
// (for example "should") and inject evidence the task never asked for.
const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'after', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was',
  'were', 'will', 'with', 'we', 'our', 'their',
  'how', 'should', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why',
  'can', 'could', 'might', 'must', 'would',
]);

function tokenize(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  const re = /[a-z0-9]+/g;
  const lower = text.toLowerCase();
  let m;
  while ((m = re.exec(lower)) !== null) {
    const tok = m[0];
    if (tok.length < 2) continue;
    if (STOPWORDS.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

function termFreq(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

function normalizeDoc(doc, index) {
  if (!doc || typeof doc !== 'object') {
    throw new TypeError('document must be an object');
  }
  const id = doc.id != null && String(doc.id).length > 0 ? String(doc.id) : `doc-${index}`;
  const text = typeof doc.text === 'string' ? doc.text : '';
  const source = typeof doc.source === 'string' ? doc.source : 'unspecified';
  return { id, text, source };
}

function buildIndex(docs) {
  const entries = [];
  const df = new Map();
  for (let i = 0; i < docs.length; i++) {
    const d = normalizeDoc(docs[i], i);
    const tokens = tokenize(d.text);
    const tf = termFreq(tokens);
    for (const term of tf.keys()) df.set(term, (df.get(term) || 0) + 1);
    entries.push({ id: d.id, text: d.text, source: d.source, tf, length: tokens.length });
  }
  const n = entries.length;
  const idf = new Map();
  for (const [term, count] of df) {
    idf.set(term, Math.log((1 + n) / (1 + count)) + 1);
  }
  for (const e of entries) {
    let norm = 0;
    const vec = new Map();
    for (const [term, count] of e.tf) {
      const w = (count / (e.length || 1)) * (idf.get(term) || 0);
      vec.set(term, w);
      norm += w * w;
    }
    e.vec = vec;
    e.norm = Math.sqrt(norm);
  }
  return { entries, idf };
}

function queryVector(query, idf) {
  const tokens = tokenize(query);
  const tf = termFreq(tokens);
  const vec = new Map();
  let norm = 0;
  for (const [term, count] of tf) {
    const w = (count / (tokens.length || 1)) * (idf.get(term) || 0);
    if (w === 0) continue;
    vec.set(term, w);
    norm += w * w;
  }
  return { vec, norm: Math.sqrt(norm) };
}

function cosine(q, e) {
  if (!q.norm || !e.norm) return 0;
  let dot = 0;
  const [small, large] = q.vec.size <= e.vec.size ? [q.vec, e.vec] : [e.vec, q.vec];
  for (const [term, w] of small) {
    const other = large.get(term);
    if (other) dot += w * other;
  }
  return dot / (q.norm * e.norm);
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function search(index, query, options = {}) {
  const topK = positiveInt(options.topK, DEFAULT_TOP_K);
  const minScore = typeof options.minScore === 'number' && Number.isFinite(options.minScore)
    ? options.minScore
    : DEFAULT_MIN_SCORE;
  const sourceFilter = typeof options.source === 'string' ? options.source : null;
  const q = queryVector(query, index.idf);
  const scored = [];
  for (const e of index.entries) {
    if (sourceFilter && e.source !== sourceFilter) continue;
    const score = cosine(q, e);
    if (score <= 0 || score < minScore) continue;
    scored.push({ id: e.id, source: e.source, text: e.text, score });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.slice(0, topK);
}

function truncateDoc(text) {
  return text.length > DOC_CHAR_CAP ? `${text.slice(0, DOC_CHAR_CAP)}…` : text;
}

function renderContext(hits, maxChars) {
  if (!Array.isArray(hits) || hits.length === 0) return '';
  const cap = positiveInt(maxChars, DEFAULT_MAX_CHARS);
  const blocks = [];
  let used = 0;
  for (const hit of hits) {
    const body = truncateDoc(hit.text);
    // Identify the document exactly once per block: use the label when the
    // (possibly truncated) body does not already carry its id, so the model
    // sees stable provenance without duplicating the identifier.
    const labels = [];
    if (!body.includes(hit.id)) labels.push(hit.id);
    labels.push(hit.source, `score=${hit.score.toFixed(3)}`);
    const block = `[${labels.join(' | ')}]\n${body}`;
    if (used + block.length > cap) break;
    blocks.push(block);
    used += block.length + 2;
  }
  return blocks.join('\n\n');
}

function createStore(initialDocs, config = {}) {
  const docsById = new Map();
  let index = buildIndex([]);
  const state = {
    lastQuery: '',
    lastHits: [],
    assembleCount: 0,
  };
  const topK = positiveInt(config.topK, DEFAULT_TOP_K);
  const minScore = typeof config.minScore === 'number' && Number.isFinite(config.minScore)
    ? config.minScore
    : DEFAULT_MIN_SCORE;
  const maxChars = positiveInt(config.maxChars, DEFAULT_MAX_CHARS);

  function rebuild() {
    index = buildIndex([...docsById.values()]);
  }

  if (Array.isArray(initialDocs)) {
    for (let i = 0; i < initialDocs.length; i++) {
      const d = normalizeDoc(initialDocs[i], i);
      docsById.set(d.id, d);
    }
    rebuild();
  }

  return {
    upsert(doc) {
      const d = normalizeDoc(doc, docsById.size);
      docsById.set(d.id, d);
      rebuild();
      return d.id;
    },
    remove(id) {
      const key = String(id);
      if (!docsById.delete(key)) return false;
      rebuild();
      return true;
    },
    size() {
      return docsById.size;
    },
    retrieve(query, opts = {}) {
      const q = typeof query === 'string' ? query : '';
      const hits = search(index, q, {
        topK: positiveInt(opts.topK, topK),
        minScore: typeof opts.minScore === 'number' && Number.isFinite(opts.minScore) ? opts.minScore : minScore,
        source: opts.source,
      });
      state.lastQuery = q;
      state.lastHits = hits;
      return hits;
    },
    renderHits(hits) {
      return renderContext(hits, maxChars);
    },
    stats() {
      return {
        documents: docsById.size,
        sources: new Set([...docsById.values()].map((d) => d.source)).size,
        lastQuery: state.lastQuery,
        lastHitIds: state.lastHits.map((h) => h.id),
        assembleCount: state.assembleCount,
        topK,
        minScore,
        maxChars,
      };
    },
    markAssembled() {
      state.assembleCount += 1;
    },
  };
}

// ---------------------------------------------------------------------------
// Current-task tracking
//
// The host assembles the system prompt *before* the claimed inbox messages are
// appended to the session log.  The durable `agent/inbox/spliced` records are
// therefore the only place where the task is already visible at assembly time.
// We fold those records (plus directly appended user messages) per session and
// remember the latest non-cancelled user task.  The state is keyed by the real
// Session object, so two agents never share a query.
// ---------------------------------------------------------------------------

const trackers = new WeakMap();

function isTaskMessage(message) {
  if (!message || typeof message !== 'object' || message.role !== 'user') return false;
  return !(message.source && message.source.kind === 'runtime-context');
}

function messageText(message) {
  if (typeof message.text === 'string' && message.text.trim()) return message.text;
  const content = message.content;
  if (typeof content === 'string') return content.trim() ? content : '';
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function observeSessionEvents(tracker, events) {
  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;
    if (event.type === 'user/message') {
      const message = event.data;
      if (!isTaskMessage(message)) continue;
      const text = messageText(message);
      if (!text) continue;
      tracker.counter += 1;
      tracker.known.set(String(message.id), { order: tracker.counter, text });
      continue;
    }
    if (event.type !== 'agent/inbox/spliced') continue;
    const data = event.data;
    if (!data || typeof data !== 'object') continue;
    const list = tracker.pending[data.target];
    if (!Array.isArray(list)) continue;
    const start = Number.isInteger(data.start) ? Math.max(0, Math.min(data.start, list.length)) : 0;
    const removedCount = Number.isInteger(data.removedCount)
      ? Math.max(0, Math.min(data.removedCount, list.length - start))
      : 0;
    const inserted = Array.isArray(data.inserted) ? data.inserted : [];
    const removed = list.splice(start, removedCount, ...inserted);
    if (data.outcome === 'canceled') {
      for (const message of removed) tracker.known.delete(String(message.id));
    }
    for (const message of inserted) {
      if (!isTaskMessage(message)) continue;
      const text = messageText(message);
      if (!text) continue;
      tracker.counter += 1;
      tracker.known.set(String(message.id), { order: tracker.counter, text });
    }
  }
}

function currentTask(agent) {
  const session = agent && agent.session;
  if (!session || typeof session.snapshotEvents !== 'function' || typeof session.seq !== 'number') return '';
  let tracker = trackers.get(session);
  if (!tracker) {
    tracker = {
      at: 0,
      counter: 0,
      pending: { 'next-turn': [], 'next-step': [] },
      known: new Map(),
    };
    trackers.set(session, tracker);
  }
  if (session.seq > tracker.at) {
    observeSessionEvents(tracker, session.snapshotEvents(tracker.at));
    tracker.at = session.seq;
  }
  let latest = null;
  for (const entry of tracker.known.values()) {
    if (!latest || entry.order > latest.order) latest = entry;
  }
  return latest ? latest.text : '';
}

function taskQueryFor(assembleContext) {
  const agent = assembleContext && assembleContext.agent;
  return currentTask(agent);
}

export const name = 'order-sets-rag-context';
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  const store = createStore(config.documents, config);
  const sectionName = `${PREFIX}:evidence`;

  ctx.systemPrompt.section({
    name: sectionName,
    order: Number.isFinite(config.order) ? config.order : 40,
    // Evidence is literal document text: never treat `{{...}}` inside a
    // retrieved document as a prompt-variable reference.
    interpolate: false,
    text: (assembleContext) => {
      const query = taskQueryFor(assembleContext);
      const hits = store.retrieve(query);
      store.markAssembled();
      const rendered = store.renderHits(hits);
      if (!rendered) return '';
      return `Retrieved evidence for the current task (top-${store.stats().topK} by lexical similarity):\n\n${rendered}`;
    },
  });

  ctx.provide(`${PREFIX}`, {
    retrieve: (query, opts) => store.retrieve(query, opts),
    upsert: (doc) => store.upsert(doc),
    remove: (id) => store.remove(id),
    size: () => store.size(),
    stats: () => store.stats(),
  });
}

export const __test__ = {
  tokenize,
  termFreq,
  buildIndex,
  queryVector,
  cosine,
  search,
  renderContext,
  createStore,
  normalizeDoc,
  isTaskMessage,
  messageText,
  DEFAULT_TOP_K,
  DEFAULT_MIN_SCORE,
  DEFAULT_MAX_CHARS,
  DOC_CHAR_CAP,
};