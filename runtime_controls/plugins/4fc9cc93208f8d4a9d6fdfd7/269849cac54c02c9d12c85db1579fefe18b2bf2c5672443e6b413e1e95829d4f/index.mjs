// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'circuitatlas-layered-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'circuitatlasMemory';
const SERVICE_NAME = `${PREFIX}Service`;
const CONTEXT_NAME = `${PREFIX}WorkingTranscript`;

// ---------- pure logic ----------

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => deepClone(item));
  const copy = {};
  for (const key of Object.keys(value)) copy[key] = deepClone(value[key]);
  return copy;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/** Deterministic stringify: object key order is irrelevant, nesting is preserved. */
function stableStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'undefined') return 'undefined';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (type === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

function publicEntry(entry) {
  return deepFreeze({ key: entry.key, value: deepClone(entry.value), tags: [...entry.tags] });
}

export function createSemanticStore(entries = []) {
  const map = new Map();
  for (const e of entries) {
    if (!e || typeof e.key !== 'string' || e.key.length === 0) {
      throw new TypeError('semantic entry requires non-empty string key');
    }
    map.set(e.key, Object.freeze({
      key: e.key,
      value: deepFreeze(deepClone(e.value)),
      tags: Object.freeze([...(e.tags || [])]),
    }));
  }
  return map;
}

export function querySemantic(store, { tags = [], key = undefined, mask = null } = {}) {
  if (!(store instanceof Map)) throw new TypeError('store must be a Map');
  const wanted = new Set(tags);
  const hasKey = key !== undefined && key !== null;
  if (hasKey && typeof key !== 'string') throw new TypeError('semantic key selector must be a string');
  const results = [];
  const masked = [];
  for (const entry of store.values()) {
    if (hasKey && entry.key !== key) continue;
    if (wanted.size > 0 && !entry.tags.some((t) => wanted.has(t))) continue;
    // The mask runs only over the entries the selector already matched.
    if (mask && typeof mask === 'function' && mask(entry)) {
      masked.push(entry.key);
      continue;
    }
    results.push(publicEntry(entry));
  }
  return { results, maskedKeys: masked, maskApplied: masked.length > 0 };
}

export function createEpisodicLog() {
  return { entries: [], byId: new Map(), forbidden: new Map() };
}

export function rejectionSignature(entry) {
  return `${entry.kind}::${stableStringify(entry.payload ?? null)}`;
}

export function appendEpisodic(log, record) {
  if (!log || !Array.isArray(log.entries)) throw new TypeError('invalid episodic log');
  if (!record || typeof record.kind !== 'string' || record.kind.length === 0) {
    throw new TypeError('episodic record requires non-empty kind');
  }
  const id = typeof record.id === 'string' && record.id.length > 0 ? record.id : randomUUID();
  if (log.byId.has(id)) throw new Error(`duplicate episodic id: ${id}`);
  const supersedes = record.supersedes ?? null;
  if (supersedes !== null && !log.byId.has(supersedes)) {
    throw new Error(`supersedes target not found: ${supersedes}`);
  }
  const entry = Object.freeze({
    id,
    kind: record.kind,
    payload: deepFreeze(deepClone(record.payload ?? null)),
    supersedes,
    rejected: record.rejected === true,
    seq: log.entries.length,
  });
  log.entries.push(entry);
  log.byId.set(id, entry);
  if (entry.rejected) {
    const sig = rejectionSignature(entry);
    const list = log.forbidden.get(sig) || [];
    list.push(entry.id);
    log.forbidden.set(sig, list);
  }
  return entry;
}

export function isForbiddenRepeat(log, kind, payload) {
  if (!log || !(log.forbidden instanceof Map)) throw new TypeError('invalid episodic log');
  const sig = rejectionSignature({ kind, payload: payload ?? null });
  const hits = log.forbidden.get(sig);
  return hits ? { forbidden: true, priorIds: [...hits] } : { forbidden: false, priorIds: [] };
}

export function activeEpisodic(log) {
  if (!log || !Array.isArray(log.entries)) throw new TypeError('invalid episodic log');
  const superseded = new Set();
  for (const e of log.entries) if (e.supersedes) superseded.add(e.supersedes);
  return log.entries.filter((e) => !superseded.has(e.id));
}

export function createWorkingTranscript(capacity = 8) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new TypeError('capacity must be positive integer');
  return { capacity, items: [], folded: [], foldCount: 0 };
}

export function pushWorking(transcript, item) {
  if (!transcript || !Array.isArray(transcript.items)) throw new TypeError('invalid transcript');
  if (item === undefined) throw new TypeError('item required');
  transcript.items.push(item);
  while (transcript.items.length > transcript.capacity) {
    const dropped = transcript.items.shift();
    transcript.folded.push(dropped);
    transcript.foldCount += 1;
  }
  return transcript;
}

export function renderWorking(transcript) {
  if (!transcript || !Array.isArray(transcript.items)) throw new TypeError('invalid transcript');
  const lines = [];
  if (transcript.foldCount > 0) {
    lines.push(`[folded ${transcript.foldCount} earlier item(s)]`);
  }
  for (const it of transcript.items) {
    lines.push(typeof it === 'string' ? it : JSON.stringify(it));
  }
  return lines.join('\n');
}

export function buildDossierRefs({ semantic = [], episodic = [], working = null } = {}) {
  return {
    semanticKeys: semantic.map((e) => e.key),
    episodicIds: episodic.map((e) => e.id),
    workingFolded: working ? working.foldCount : 0,
    workingActive: working ? working.items.length : 0,
  };
}

// ---------- plugin ----------

export function apply(ctx, config = {}) {
  const capacity = Number.isInteger(config.workingCapacity) ? config.workingCapacity : 8;
  const semantic = createSemanticStore(config.semanticEntries || []);
  const episodic = createEpisodicLog();
  const working = createWorkingTranscript(capacity);

  const service = Object.freeze({
    // read-only semantic layer: queries can look up by key and/or tag; results are copies
    querySemantic: (opts) => querySemantic(semantic, opts),
    semanticKeys: () => [...semantic.keys()],
    // append-only episodic layer: active view plus audit access to superseded records
    appendEpisodic: (record) => appendEpisodic(episodic, record),
    isForbiddenRepeat: (kind, payload) => isForbiddenRepeat(episodic, kind, payload),
    activeEpisodic: () => activeEpisodic(episodic),
    getEpisodic: (id) => episodic.byId.get(id),
    episodicEntries: () => [...episodic.entries],
    // bounded working transcript layer
    pushWorking: (item) => pushWorking(working, item),
    renderWorking: () => renderWorking(working),
    dossierRefs: () => buildDossierRefs({
      semantic: [...semantic.values()],
      episodic: activeEpisodic(episodic),
      working,
    }),
  });

  ctx.provide(SERVICE_NAME, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      // A function keeps every assemble reflecting the live transcript state.
      text: () => {
        const body = renderWorking(working);
        return body.length > 0 ? `Working transcript:\n${body}` : 'Working transcript: (empty)';
      },
    });
  }

  return service;
}