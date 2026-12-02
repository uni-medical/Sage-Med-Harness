// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'vbiotech-memory';
const SERVICE_NAME = `${PREFIX}:service`;
const MAX_SUMMARY_CHARS = 4000;
const MAX_SOURCES_PER_ENTRY = 32;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return value;
}

function clampText(text, limit = MAX_SUMMARY_CHARS) {
  const s = String(text);
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}…[truncated ${s.length - limit} chars]`;
}

/**
 * Normalize a source-tracking record. Mirrors the paper's dataSourceTracking idea
 * (primarySource / resultsSource / adverseEventsSource / pubmedIds / webUrls) but is
 * a generic provenance record, not a reproduction of the paper's schema.
 */
export function normalizeSourceRecord(input) {
  const rec = assertPlainObject(input, 'sourceRecord');
  const out = {};
  if (rec.primarySource !== undefined) {
    out.primarySource = assertNonEmptyString(rec.primarySource, 'primarySource');
  }
  if (rec.resultsSource !== undefined) {
    out.resultsSource = assertNonEmptyString(rec.resultsSource, 'resultsSource');
  }
  if (rec.adverseEventsSource !== undefined) {
    out.adverseEventsSource = assertNonEmptyString(rec.adverseEventsSource, 'adverseEventsSource');
  }
  if (rec.pubmedIds !== undefined) {
    if (!Array.isArray(rec.pubmedIds)) throw new TypeError('pubmedIds must be an array');
    out.pubmedIds = rec.pubmedIds.map((id) => assertNonEmptyString(String(id), 'pubmedId'));
  }
  if (rec.webUrls !== undefined) {
    if (!Array.isArray(rec.webUrls)) throw new TypeError('webUrls must be an array');
    out.webUrls = rec.webUrls.map((u) => assertNonEmptyString(String(u), 'webUrl'));
  }
  if (Object.keys(out).length === 0) {
    throw new TypeError('sourceRecord must contain at least one provenance field');
  }
  return out;
}

/**
 * Deterministic, dependency-free memory store. Pure logic, unit-testable.
 *
 * One store instance is shared by the host context; every entry is keyed by the
 * owning session id, so per-session workspace, child summaries and provenance
 * stay isolated while the parent keeps only high-level summaries.
 */
export function createMemoryStore(options = {}) {
  const maxSummaryChars = Number.isInteger(options.maxSummaryChars) && options.maxSummaryChars > 0
    ? options.maxSummaryChars
    : MAX_SUMMARY_CHARS;
  const maxSourcesPerEntry = Number.isInteger(options.maxSourcesPerEntry) && options.maxSourcesPerEntry > 0
    ? options.maxSourcesPerEntry
    : MAX_SOURCES_PER_ENTRY;

  const sessions = new Map();

  function ensureSession(sessionId) {
    const id = assertNonEmptyString(sessionId, 'sessionId');
    let s = sessions.get(id);
    if (!s) {
      s = {
        id,
        workspace: null,
        children: new Map(),
        summaries: [],
        sources: new Map(),
        createdAt: Date.now(),
      };
      sessions.set(id, s);
    }
    return s;
  }

  function setWorkspace(sessionId, workspacePath) {
    const s = ensureSession(sessionId);
    s.workspace = assertNonEmptyString(workspacePath, 'workspacePath');
    return s.workspace;
  }

  function getWorkspace(sessionId) {
    const s = sessions.get(assertNonEmptyString(sessionId, 'sessionId'));
    return s ? s.workspace : null;
  }

  function spawnChild(sessionId, spec = {}) {
    const s = ensureSession(sessionId);
    const label = spec.label === undefined ? 'child' : assertNonEmptyString(spec.label, 'label');
    const childId = `${PREFIX}:${randomUUID()}`;
    const child = {
      childId,
      label,
      itemKey: spec.itemKey === undefined ? null : assertNonEmptyString(spec.itemKey, 'itemKey'),
      status: 'open',
      summary: null,
      createdAt: Date.now(),
    };
    s.children.set(childId, child);
    return { ...child };
  }

  function closeChild(sessionId, childId, summary) {
    const s = sessions.get(assertNonEmptyString(sessionId, 'sessionId'));
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    const cid = assertNonEmptyString(childId, 'childId');
    const child = s.children.get(cid);
    if (!child) throw new Error(`unknown child: ${cid}`);
    if (child.status === 'closed') throw new Error(`child already closed: ${cid}`);
    const text = clampText(assertNonEmptyString(summary, 'summary'), maxSummaryChars);
    child.status = 'closed';
    child.summary = text;
    child.closedAt = Date.now();
    s.summaries.push({ childId: cid, label: child.label, itemKey: child.itemKey, summary: text });
    return { ...child };
  }

  function recordSource(sessionId, itemKey, sourceRecord) {
    const s = ensureSession(sessionId);
    const key = assertNonEmptyString(itemKey, 'itemKey');
    const rec = normalizeSourceRecord(sourceRecord);
    const list = s.sources.get(key) || [];
    if (list.length >= maxSourcesPerEntry) {
      throw new Error(`source limit reached for item ${key} (max ${maxSourcesPerEntry})`);
    }
    list.push(rec);
    s.sources.set(key, list);
    return list.length;
  }

  function getSources(sessionId, itemKey) {
    const s = sessions.get(assertNonEmptyString(sessionId, 'sessionId'));
    if (!s) return [];
    const key = assertNonEmptyString(itemKey, 'itemKey');
    return (s.sources.get(key) || []).map((r) => ({ ...r }));
  }

  function snapshot(sessionId) {
    const s = sessions.get(assertNonEmptyString(sessionId, 'sessionId'));
    if (!s) return null;
    return {
      id: s.id,
      workspace: s.workspace,
      children: [...s.children.values()].map((c) => ({ ...c })),
      summaries: s.summaries.map((x) => ({ ...x })),
      sourceItems: [...s.sources.entries()].map(([k, v]) => [k, v.map((r) => ({ ...r }))]),
    };
  }

  function renderContext(sessionId) {
    const snap = snapshot(sessionId);
    if (!snap) return null;
    const lines = [];
    lines.push(`workspace: ${snap.workspace === null ? '(unset)' : snap.workspace}`);
    const open = snap.children.filter((c) => c.status === 'open');
    const closed = snap.children.filter((c) => c.status === 'closed');
    lines.push(`child-sessions: open=${open.length} closed=${closed.length}`);
    for (const c of open.slice(0, 20)) {
      lines.push(`  - open ${c.label}${c.itemKey ? ` [item=${c.itemKey}]` : ''}`);
    }
    for (const sm of snap.summaries.slice(-10)) {
      lines.push(`  - summary ${sm.label}${sm.itemKey ? ` [item=${sm.itemKey}]` : ''}: ${sm.summary}`);
    }
    if (snap.sourceItems.length > 0) {
      lines.push(`source-tracked-items: ${snap.sourceItems.length}`);
      for (const [k, recs] of snap.sourceItems.slice(0, 10)) {
        lines.push(`  - ${k}: ${recs.length} record(s)`);
      }
    }
    return lines.join('\n');
  }

  return {
    setWorkspace,
    getWorkspace,
    spawnChild,
    closeChild,
    recordSource,
    getSources,
    snapshot,
    renderContext,
    _sessions: sessions,
  };
}

/**
 * Resolve the owning session of one real prompt assembly.
 *
 * The host assembles prompts for an Agent and passes `agent` in the assembly
 * context (`assembleContextFor(agent)` in @deepseek-ai/dsh-agent); the Agent id is
 * the session id. Older/other call sites may pass an explicit `sessionId`, so it is
 * accepted as a fallback, but the real Agent binding always wins.
 */
export function resolveAssemblySessionId(assembleContext) {
  if (assembleContext === null || typeof assembleContext !== 'object') return null;
  const agent = assembleContext.agent;
  if (agent !== null && typeof agent === 'object') {
    if (typeof agent.id === 'string' && agent.id.trim() !== '') return agent.id.trim();
    if (agent.session !== null && typeof agent.session === 'object'
      && typeof agent.session.id === 'string' && agent.session.id.trim() !== '') {
      return agent.session.id.trim();
    }
  }
  if (typeof assembleContext.sessionId === 'string' && assembleContext.sessionId.trim() !== '') {
    return assembleContext.sessionId.trim();
  }
  return null;
}

/**
 * Render the live memory state of the assembling session.
 *
 * Returns the empty string when the assembly is not bound to a session, or when
 * that session has no memory entries yet: an empty context contribution adds no
 * runtime-context message, so unrelated sessions in the same Profile are not
 * polluted with memory text they never asked for.
 */
export function renderSessionState(store, assembleContext) {
  const sessionId = resolveAssemblySessionId(assembleContext);
  if (sessionId === null) return '';
  const rendered = store.renderContext(sessionId);
  if (rendered === null) return '';
  return `context-memory state:\n${rendered}`;
}

export const name = 'vbiotech-context-memory';

export const inject = ['systemPrompt'];

/** Contexts that already host the installed instance (keeps re-apply a no-op). */
const installedByContext = new WeakMap();

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new Error('ctx.systemPrompt.section is required for contextMemory plugin');
  }
  const already = installedByContext.get(ctx);
  if (already) return already;

  const cfg = config && typeof config === 'object' ? config : {};
  const store = createMemoryStore({
    maxSummaryChars: cfg.maxSummaryChars,
    maxSourcesPerEntry: cfg.maxSourcesPerEntry,
  });

  const service = {
    setWorkspace: (sessionId, p) => store.setWorkspace(sessionId, p),
    getWorkspace: (sessionId) => store.getWorkspace(sessionId),
    spawnChild: (sessionId, spec) => store.spawnChild(sessionId, spec),
    closeChild: (sessionId, childId, summary) => store.closeChild(sessionId, childId, summary),
    recordSource: (sessionId, itemKey, rec) => store.recordSource(sessionId, itemKey, rec),
    getSources: (sessionId, itemKey) => store.getSources(sessionId, itemKey),
    snapshot: (sessionId) => store.snapshot(sessionId),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  ctx.systemPrompt.section({
    name: `${PREFIX}:protocol`,
    order: 40,
    text: [
      'Context-memory protocol (vbiotech-context-memory):',
      '- Decompose large analyses into isolated child contexts; each child handles one item (e.g. one trial ID) and returns only a high-level summary.',
      '- Register each child via the memory service vbiotech-memory:service spawnChild and close it with closeChild(summary) so the parent keeps only summaries, not raw child context.',
      '- Record provenance for every extracted item via recordSource (primary/results/adverse-event source, PubMed IDs, web URLs).',
      '- Keep generated code, figures, data and reports inside the session workspace path (setWorkspace/getWorkspace).',
    ].join('\n'),
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:state`,
    order: 41,
    // Memory text is arbitrary user/model content: never treat it as prompt variables.
    interpolate: false,
    text: (assembleContext) => renderSessionState(store, assembleContext),
  });

  installedByContext.set(ctx, service);
  return service;
}

export default { name, inject, apply };