// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'amie-mx-state-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'amieMxState';
const FIELDS = ['patientSummary', 'differentialDiagnosis', 'managementPlan'];
const MAX_TEXT = 20000;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertVisit(v) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError('visit must be an integer >= 1');
  }
  return v;
}

function clampText(v, label) {
  assertNonEmptyString(v, label);
  if (v.length > MAX_TEXT) {
    throw new RangeError(`${label} exceeds ${MAX_TEXT} characters`);
  }
  return v;
}

function normalizeList(items, label) {
  if (!Array.isArray(items)) throw new TypeError(`${label} must be an array`);
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const item = clampText(raw, `${label} item`).trim();
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function normalizePlanItems(items) {
  if (!Array.isArray(items)) throw new TypeError('managementPlan must be an array');
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    if (!isPlainObject(raw)) throw new TypeError('managementPlan item must be an object');
    const action = clampText(raw.action, 'managementPlan item.action').trim();
    const citations = raw.citations === undefined ? [] : normalizeList(raw.citations, 'managementPlan item.citations');
    const key = `${action.toLowerCase()}|${citations.join('\u0000').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ action, citations });
  }
  return out;
}

/** Create an empty state for a given visit. */
export function createState(visit = 1) {
  assertVisit(visit);
  return {
    visit,
    revision: 0,
    patientSummary: '',
    differentialDiagnosis: [],
    managementPlan: [],
    updatedAt: null,
  };
}

/**
 * Apply a deterministic patch to a state. Returns a new state object.
 * patch: { visit?, patientSummary?, differentialDiagnosis?, managementPlan? }
 * mode: 'replace' (default) or 'merge' for list fields.
 */
export function applyPatch(state, patch, options = {}) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(patch)) throw new TypeError('patch must be an object');
  const mode = options.mode === undefined ? 'replace' : options.mode;
  if (mode !== 'replace' && mode !== 'merge') {
    throw new TypeError("mode must be 'replace' or 'merge'");
  }
  const next = {
    visit: state.visit,
    revision: state.revision,
    patientSummary: state.patientSummary,
    differentialDiagnosis: [...state.differentialDiagnosis],
    managementPlan: state.managementPlan.map((p) => ({ action: p.action, citations: [...p.citations] })),
    updatedAt: state.updatedAt,
  };
  let changed = false;

  if (patch.visit !== undefined) {
    assertVisit(patch.visit);
    if (patch.visit < next.visit) {
      throw new RangeError('visit cannot move backwards');
    }
    if (patch.visit !== next.visit) {
      next.visit = patch.visit;
      changed = true;
    }
  }

  if (patch.patientSummary !== undefined) {
    const summary = clampText(patch.patientSummary, 'patientSummary').trim();
    if (summary !== next.patientSummary) {
      next.patientSummary = summary;
      changed = true;
    }
  }

  if (patch.differentialDiagnosis !== undefined) {
    const incoming = normalizeList(patch.differentialDiagnosis, 'differentialDiagnosis');
    const merged = mode === 'merge' ? normalizeList([...next.differentialDiagnosis, ...incoming], 'differentialDiagnosis') : incoming;
    if (JSON.stringify(merged) !== JSON.stringify(next.differentialDiagnosis)) {
      next.differentialDiagnosis = merged;
      changed = true;
    }
  }

  if (patch.managementPlan !== undefined) {
    const incoming = normalizePlanItems(patch.managementPlan);
    let merged;
    if (mode === 'merge') {
      const byAction = new Map();
      for (const item of [...next.managementPlan, ...incoming]) {
        const key = item.action.toLowerCase();
        const prev = byAction.get(key);
        if (!prev) {
          byAction.set(key, { action: item.action, citations: [...item.citations] });
        } else {
          prev.citations = normalizeList([...prev.citations, ...item.citations], 'citations');
        }
      }
      merged = [...byAction.values()];
    } else {
      merged = incoming;
    }
    if (JSON.stringify(merged) !== JSON.stringify(next.managementPlan)) {
      next.managementPlan = merged;
      changed = true;
    }
  }

  if (changed) {
    next.revision = state.revision + 1;
    next.updatedAt = options.now === undefined ? null : options.now;
  }
  return next;
}

/** Detect fields that are still empty (used for gap reporting, not for filling). */
export function missingFields(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const missing = [];
  if (!state.patientSummary) missing.push('patientSummary');
  if (!Array.isArray(state.differentialDiagnosis) || state.differentialDiagnosis.length === 0) missing.push('differentialDiagnosis');
  if (!Array.isArray(state.managementPlan) || state.managementPlan.length === 0) missing.push('managementPlan');
  return missing;
}

/** Render the state as a deterministic prompt block. */
export function renderState(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const lines = [];
  lines.push(`visit: ${state.visit}`);
  lines.push(`revision: ${state.revision}`);
  lines.push(`patientSummary: ${state.patientSummary || '(empty)'}`);
  lines.push('differentialDiagnosis:');
  if (state.differentialDiagnosis.length === 0) lines.push('  (empty)');
  for (const d of state.differentialDiagnosis) lines.push(`  - ${d}`);
  lines.push('managementPlan:');
  if (state.managementPlan.length === 0) lines.push('  (empty)');
  for (const item of state.managementPlan) {
    const cites = item.citations.length === 0 ? '' : ` [${item.citations.join('; ')}]`;
    lines.push(`  - ${item.action}${cites}`);
  }
  return lines.join('\n');
}

/**
 * Trim documents to a character budget, preserving order.
 * docs: [{ id, text }]
 */
export function selectDocuments(docs, budgetChars) {
  if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
  if (!Number.isInteger(budgetChars) || budgetChars < 0) {
    throw new TypeError('budgetChars must be a non-negative integer');
  }
  const selected = [];
  let used = 0;
  for (const doc of docs) {
    if (!isPlainObject(doc)) throw new TypeError('doc must be an object');
    const id = assertNonEmptyString(doc.id, 'doc.id');
    const text = assertNonEmptyString(doc.text, 'doc.text');
    if (used + text.length > budgetChars) continue;
    used += text.length;
    selected.push({ id, text });
  }
  return { selected, usedChars: used, dropped: docs.length - selected.length };
}

/** Render selected documents as a single context block with stable ids. */
export function renderDocuments(selected) {
  if (!Array.isArray(selected)) throw new TypeError('selected must be an array');
  return selected
    .map((doc) => `<<<doc id="${doc.id}">>>\n${doc.text}\n<<<end doc id="${doc.id}">>>`)
    .join('\n\n');
}

/** Collect citation ids referenced by the plan, in first-seen order. */
export function collectCitations(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const seen = new Set();
  const out = [];
  for (const item of state.managementPlan) {
    for (const c of item.citations) {
      if (seen.has(c)) continue;
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

/** Report citations that do not resolve to any provided document id. */
export function unresolvedCitations(state, docIds) {
  if (!Array.isArray(docIds)) throw new TypeError('docIds must be an array');
  const known = new Set(docIds.map((d) => assertNonEmptyString(d, 'docId')));
  return collectCitations(state).filter((c) => !known.has(c));
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const budgetChars = config.documentBudgetChars === undefined ? 40000 : config.documentBudgetChars;
  if (!Number.isInteger(budgetChars) || budgetChars < 0) {
    throw new TypeError('config.documentBudgetChars must be a non-negative integer');
  }
  const order = config.order === undefined ? 40 : config.order;
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    throw new TypeError('config.order must be a finite number');
  }

  let state = createState(1);
  let documents = [];

  const service = {
    getState() {
      return state;
    },
    setState(next) {
      if (!isPlainObject(next)) throw new TypeError('state must be an object');
      state = applyPatch(createState(next.visit === undefined ? state.visit : next.visit), next, { mode: 'replace' });
      return state;
    },
    update(patch, options) {
      state = applyPatch(state, patch, options);
      return state;
    },
    setDocuments(docs) {
      if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
      documents = docs.map((doc) => {
        if (!isPlainObject(doc)) throw new TypeError('doc must be an object');
        return { id: assertNonEmptyString(doc.id, 'doc.id'), text: assertNonEmptyString(doc.text, 'doc.text') };
      });
      return documents.length;
    },
    getDocuments() {
      return documents.map((d) => ({ ...d }));
    },
    selection() {
      return selectDocuments(documents, budgetChars);
    },
    missing() {
      return missingFields(state);
    },
    citations() {
      return collectCitations(state);
    },
    unresolved() {
      return unresolvedCitations(state, documents.map((d) => d.id));
    },
    render() {
      return renderState(state);
    },
  };

  ctx.provide(`${PREFIX}State`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}.state`,
    order,
    text: () => {
      const body = renderState(state);
      const missing = missingFields(state);
      const gapLine = missing.length === 0 ? 'gaps: none' : `gaps: ${missing.join(', ')}`;
      return `[${PREFIX}] shared clinical management state (deterministic, not model-generated)\n${body}\n${gapLine}`;
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.documents`,
    order: order + 1,
    text: () => {
      const { selected, usedChars, dropped } = selectDocuments(documents, budgetChars);
      if (selected.length === 0) {
        return `[${PREFIX}] reference documents: none selected (budget ${budgetChars} chars)`;
      }
      return `[${PREFIX}] reference documents (${selected.length} selected, ${dropped} dropped, ${usedChars}/${budgetChars} chars)\n${renderDocuments(selected)}`;
    },
  });

  return service;
}
