// LOCKED: false
// LOCKED: false
//
// Shared task/evidence state plus a checkpointed recovery workspace for the
// public health data collection workflow (paper: LangGraph shared state +
// checkpointed workflow with task/config/policy fingerprint validation).
//
// The plugin contributes exactly two things to DSH:
//   1. one plugin-namespaced dynamic systemPrompt context that re-renders the
//      current shared-state summary on every assemble(), read live from the
//      single shared state object;
//   2. the `phdcSharedState` service (source/document/evidence/assessment
//      registry, summary, checkpoint, restore).
//
// Application is idempotent per scope: a host that applies the plugin and then
// re-applies it in a context that already sees the same registration (for
// example a runtime self-check running inside the profile that already loaded
// the plugin) reuses the live state instead of registering a second dynamic
// context, which the prompt registry rejects.
import { createHash } from 'node:crypto';

const PLUGIN_NAME = 'phdc-shared-state';
const SECTION_NAME = 'phdc-shared-state/context';
const SERVICE_NAME = 'phdcSharedState';
const SERVICE_ALIASES = [SERVICE_NAME, 'sharedState'];
const CHECKPOINT_VERSION = 1;
const DEFAULT_ORDER = 40;
const DUPLICATE_CONTEXT_PREFIX = 'prompt context "' + SECTION_NAME + '" is already registered';

/** Shared states already materialised for a given host context object. */
const scopeStates = new WeakMap();

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function fingerprint(value) {
  return createHash('sha256').update(stableStringify(value === undefined ? null : value)).digest('hex');
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(label + ' must be a plain object');
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(label + ' must be a non-empty string');
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(label + ' must be a non-negative integer');
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeEvidenceFragment(input) {
  assertPlainObject(input, 'evidence fragment');
  assertNonEmptyString(input.fragmentId, 'fragmentId');
  assertNonEmptyString(input.sourceUrl, 'sourceUrl');
  assertNonEmptyString(input.documentHash, 'documentHash');
  assertNonEmptyString(input.retrievedAt, 'retrievedAt');
  assertNonEmptyString(input.text, 'text');
  const fragment = {
    fragmentId: input.fragmentId,
    sourceUrl: input.sourceUrl,
    documentHash: input.documentHash,
    retrievedAt: input.retrievedAt,
    text: input.text,
    charStart: null,
    charEnd: null,
    tableContext: null,
    jsonPointer: null,
    headingContext: null,
  };
  if (input.charStart !== undefined && input.charStart !== null) {
    assertNonNegativeInteger(input.charStart, 'charStart');
    fragment.charStart = input.charStart;
  }
  if (input.charEnd !== undefined && input.charEnd !== null) {
    assertNonNegativeInteger(input.charEnd, 'charEnd');
    fragment.charEnd = input.charEnd;
  }
  if (fragment.charStart !== null && fragment.charEnd !== null && fragment.charEnd < fragment.charStart) {
    throw new RangeError('charEnd must be >= charStart');
  }
  if (input.tableContext !== undefined && input.tableContext !== null) {
    assertPlainObject(input.tableContext, 'tableContext');
    const headers = input.tableContext.headers;
    if (!Array.isArray(headers) || headers.some((h) => typeof h !== 'string')) {
      throw new TypeError('tableContext.headers must be an array of strings');
    }
    assertNonNegativeInteger(input.tableContext.rowIndex, 'tableContext.rowIndex');
    const notes = input.tableContext.notes === undefined ? [] : input.tableContext.notes;
    if (!Array.isArray(notes) || notes.some((n) => typeof n !== 'string')) {
      throw new TypeError('tableContext.notes must be an array of strings');
    }
    fragment.tableContext = { headers: headers.slice(), rowIndex: input.tableContext.rowIndex, notes: notes.slice() };
  }
  if (input.jsonPointer !== undefined && input.jsonPointer !== null) {
    assertNonEmptyString(input.jsonPointer, 'jsonPointer');
    if (!input.jsonPointer.startsWith('/')) throw new TypeError('jsonPointer must start with /');
    fragment.jsonPointer = input.jsonPointer;
  }
  if (input.headingContext !== undefined && input.headingContext !== null) {
    assertNonEmptyString(input.headingContext, 'headingContext');
    fragment.headingContext = input.headingContext;
  }
  return fragment;
}

function normalizeRecordAssessment(input) {
  assertPlainObject(input, 'record assessment');
  assertNonEmptyString(input.recordId, 'recordId');
  assertNonEmptyString(input.status, 'status');
  const allowed = new Set(['valid', 'needs-review', 'rejected', 'qualified', 'candidate']);
  if (!allowed.has(input.status)) {
    throw new TypeError('record assessment status must be one of ' + [...allowed].join(', '));
  }
  const reasons = input.reasons === undefined ? [] : input.reasons;
  if (!Array.isArray(reasons) || reasons.some((r) => typeof r !== 'string')) {
    throw new TypeError('record assessment reasons must be an array of strings');
  }
  return { recordId: input.recordId, status: input.status, reasons: reasons.slice() };
}

function createSharedState(options = {}) {
  const taskContract = options.taskContract === undefined ? null : clone(options.taskContract);
  const config = options.config === undefined ? {} : clone(options.config);
  const policies = options.policies === undefined ? {} : clone(options.policies);
  const sources = new Map();
  const documents = new Map();
  const fragments = new Map();
  const assessments = new Map();
  const history = [];
  let revision = 0;

  function record(op, detail) {
    revision += 1;
    history.push({ revision, op, detail: clone(detail) });
  }

  function addSource(source) {
    assertPlainObject(source, 'source');
    assertNonEmptyString(source.sourceId, 'sourceId');
    assertNonEmptyString(source.canonicalUrl, 'canonicalUrl');
    sources.set(source.sourceId, clone(source));
    record('addSource', { sourceId: source.sourceId });
    return clone(source);
  }

  function addDocument(doc) {
    assertPlainObject(doc, 'document');
    assertNonEmptyString(doc.documentId, 'documentId');
    assertNonEmptyString(doc.sourceId, 'sourceId');
    assertNonEmptyString(doc.documentHash, 'documentHash');
    assertNonEmptyString(doc.retrievedAt, 'retrievedAt');
    documents.set(doc.documentId, clone(doc));
    record('addDocument', { documentId: doc.documentId });
    return clone(doc);
  }

  function addEvidenceFragment(fragment) {
    const normalized = normalizeEvidenceFragment(fragment);
    fragments.set(normalized.fragmentId, normalized);
    record('addEvidenceFragment', { fragmentId: normalized.fragmentId });
    return clone(normalized);
  }

  function setRecordAssessment(assessment) {
    const normalized = normalizeRecordAssessment(assessment);
    assessments.set(normalized.recordId, normalized);
    record('setRecordAssessment', { recordId: normalized.recordId, status: normalized.status });
    return clone(normalized);
  }

  function snapshot() {
    return {
      version: CHECKPOINT_VERSION,
      revision,
      taskContract: clone(taskContract),
      config: clone(config),
      policies: clone(policies),
      sources: [...sources.values()].map(clone),
      documents: [...documents.values()].map(clone),
      fragments: [...fragments.values()].map(clone),
      assessments: [...assessments.values()].map(clone),
      history: clone(history),
    };
  }

  function checkpoint() {
    const snap = snapshot();
    return {
      version: CHECKPOINT_VERSION,
      state: snap,
      fingerprints: {
        task: fingerprint(taskContract),
        config: fingerprint(config),
        policies: fingerprint(policies),
      },
    };
  }

  function restore(checkpointData, expected = {}) {
    assertPlainObject(checkpointData, 'checkpoint');
    if (checkpointData.version !== CHECKPOINT_VERSION) {
      throw new Error('unsupported checkpoint version: ' + String(checkpointData.version));
    }
    assertPlainObject(checkpointData.state, 'checkpoint.state');
    assertPlainObject(checkpointData.fingerprints, 'checkpoint.fingerprints');
    const expectedTask = expected.taskContract === undefined ? taskContract : expected.taskContract;
    const expectedConfig = expected.config === undefined ? config : expected.config;
    const expectedPolicies = expected.policies === undefined ? policies : expected.policies;
    const mismatches = [];
    if (fingerprint(expectedTask) !== checkpointData.fingerprints.task) mismatches.push('task');
    if (fingerprint(expectedConfig) !== checkpointData.fingerprints.config) mismatches.push('config');
    if (fingerprint(expectedPolicies) !== checkpointData.fingerprints.policies) mismatches.push('policies');
    if (mismatches.length > 0) {
      return { ok: false, mismatches };
    }
    const state = checkpointData.state;
    sources.clear();
    documents.clear();
    fragments.clear();
    assessments.clear();
    history.length = 0;
    for (const s of state.sources || []) sources.set(s.sourceId, clone(s));
    for (const d of state.documents || []) documents.set(d.documentId, clone(d));
    for (const f of state.fragments || []) fragments.set(f.fragmentId, clone(f));
    for (const a of state.assessments || []) assessments.set(a.recordId, clone(a));
    for (const h of state.history || []) history.push(clone(h));
    revision = Number.isInteger(state.revision) ? state.revision : history.length;
    return { ok: true, mismatches: [] };
  }

  function summary() {
    const statusCounts = {};
    for (const a of assessments.values()) {
      statusCounts[a.status] = (statusCounts[a.status] || 0) + 1;
    }
    return {
      revision,
      taskContract,
      sourceCount: sources.size,
      documentCount: documents.size,
      fragmentCount: fragments.size,
      assessmentCount: assessments.size,
      statusCounts,
      historyLength: history.length,
    };
  }

  // Fragments are registered under their full fragmentId, but callers that only
  // know the base id of a suffixed registration (for example `base` for the
  // stored `base:1`) can read the fragment back through that base id. An
  // ambiguous prefix resolves to nothing rather than picking a fragment.
  function resolveFragmentKey(id) {
    if (typeof id !== 'string' || id.length === 0) return null;
    if (fragments.has(id)) return id;
    const candidates = [];
    for (const key of fragments.keys()) {
      if (key.startsWith(id)) candidates.push(key);
    }
    return candidates.length === 1 ? candidates[0] : null;
  }

  function getEvidenceFragment(id) {
    const key = resolveFragmentKey(id);
    return key === null ? undefined : clone(fragments.get(key));
  }

  function renderContext() {
    const s = summary();
    const lines = [];
    lines.push('Shared collection state (revision ' + s.revision + ').');
    if (s.taskContract) {
      lines.push('Task contract: ' + stableStringify(s.taskContract));
    } else {
      lines.push('Task contract: (unset)');
    }
    lines.push('Sources: ' + s.sourceCount + '; documents: ' + s.documentCount + '; evidence fragments: ' + s.fragmentCount + '; record assessments: ' + s.assessmentCount + '.');
    const statusKeys = Object.keys(s.statusCounts).sort();
    if (statusKeys.length > 0) {
      lines.push('Assessment statuses: ' + statusKeys.map((k) => k + '=' + s.statusCounts[k]).join(', ') + '.');
    }
    const recent = history.slice(-5);
    if (recent.length > 0) {
      lines.push('Recent operations: ' + recent.map((h) => h.op + '#' + h.revision).join(', ') + '.');
    }
    return lines.join('\n');
  }

  return {
    addSource,
    addDocument,
    addEvidenceFragment,
    setRecordAssessment,
    snapshot,
    checkpoint,
    restore,
    summary,
    renderContext,
    getEvidenceFragment,
    getRecordAssessment: (id) => clone(assessments.get(id)),
    getSource: (id) => clone(sources.get(id)),
    getDocument: (id) => clone(documents.get(id)),
    listHistory: () => clone(history),
  };
}

/**
 * Whether an error is the prompt registry refusing a second registration of
 * this plugin's own dynamic context in the same scope.
 */
function isDuplicateContextError(error) {
  return Boolean(error) && typeof error.message === 'string' && error.message.startsWith(DUPLICATE_CONTEXT_PREFIX);
}

/**
 * Resolve the shared state that is already live in this host context, if any.
 * The service is looked up the same way the host exposes it: through
 * `ctx.reflect.get(name, false)`, then `ctx.get(name)`, then the plain property.
 */
function resolveExistingState(ctx) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return null;
  const cached = scopeStates.get(ctx);
  if (cached) return cached;
  const readers = [];
  if (ctx.reflect && typeof ctx.reflect.get === 'function') readers.push((n) => ctx.reflect.get(n, false));
  if (typeof ctx.get === 'function') readers.push((n) => ctx.get(n));
  for (const read of readers) {
    for (const name of SERVICE_ALIASES) {
      let value;
      try {
        value = read(name);
      } catch {
        value = undefined;
      }
      if (value && typeof value === 'object' && typeof value.renderContext === 'function' && typeof value.summary === 'function') {
        return value;
      }
    }
  }
  let direct;
  try {
    direct = ctx[SERVICE_NAME];
  } catch {
    direct = undefined;
  }
  if (direct && typeof direct === 'object' && typeof direct.renderContext === 'function' && typeof direct.summary === 'function') {
    return direct;
  }
  return null;
}

function registerDynamicContext(ctx, render, config, strict) {
  const order = typeof config.order === 'number' && Number.isFinite(config.order) ? config.order : DEFAULT_ORDER;
  try {
    ctx.systemPrompt.context({
      name: SECTION_NAME,
      order,
      text: render,
    });
    return true;
  } catch (error) {
    if (!strict && isDuplicateContextError(error)) return false;
    throw error;
  }
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

/**
 * Apply the shared-state plugin to a host context.
 *
 * Idempotent per scope: when this context (or its scope) already owns the
 * namespaced dynamic context and/or the shared-state service, the live state is
 * reused and returned, so re-applying in an already-loaded profile cannot fail
 * on a duplicate dynamic-context registration and cannot create a second
 * summary context.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('systemPrompt.context is required');
  }
  const cached = scopeStates.get(ctx);
  if (cached) return cached;
  const live = resolveExistingState(ctx);
  if (live) {
    // The context may still need (re)binding in a scope that does not own it
    // yet; a duplicate registration means this scope already renders it.
    registerDynamicContext(ctx, () => live.renderContext(), config, false);
    scopeStates.set(ctx, live);
    return live;
  }
  const holder = {
    state: createSharedState({
      taskContract: config.taskContract,
      config: config.config,
      policies: config.policies,
    }),
  };
  registerDynamicContext(ctx, () => holder.state.renderContext(), config, true);
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(SERVICE_NAME, holder.state);
    } catch (error) {
      // A concurrent or earlier application already provided the service in
      // this isolate: render that one instead of a state nobody can reach.
      const adopted = resolveExistingState(ctx);
      if (!adopted) throw error;
      holder.state = adopted;
    }
  }
  scopeStates.set(ctx, holder.state);
  return holder.state;
}

export const __internals = {
  createSharedState,
  normalizeEvidenceFragment,
  normalizeRecordAssessment,
  fingerprint,
  stableStringify,
  isDuplicateContextError,
  resolveExistingState,
  SECTION_NAME,
  SERVICE_NAME,
  SERVICE_ALIASES,
  CHECKPOINT_VERSION,
};