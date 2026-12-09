// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'emr-agent-schema-guideline-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'emrAgentSchemaMemory';
const MAX_GUIDELINE_SENTENCES = 15;
const MAX_DELTA_SENTENCES = 6;
const MAX_OBSERVATIONS = 200;
const MAX_CANDIDATES = 5000;
const MAX_SAMPLES_PER_COLUMN = 10;

function normSql(sql) {
  return String(sql == null ? '' : sql)
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),;=<>+\-*/])\s*/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/;+$/, '');
}

function splitSentences(text) {
  return String(text == null ? '' : text)
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function clampSentences(text, max) {
  const parts = splitSentences(text);
  if (parts.length <= max) return parts.join(' ');
  return parts.slice(0, max).join(' ');
}

function asArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function normColumnName(name) {
  return String(name).trim().toLowerCase();
}

function normalizeColumn(col) {
  if (col == null) return null;
  if (typeof col === 'string') return { name: col, samples: [] };
  if (typeof col !== 'object') return null;
  const colName = col.name ?? col.column ?? col.columnName;
  if (typeof colName !== 'string' || colName.length === 0) return null;
  const samples = asArray(col.samples ?? col.values ?? col.sampleValues)
    .filter((s) => s !== undefined && s !== null)
    .map((s) => String(s));
  return { name: colName, samples };
}

function normalizeTable(table) {
  if (table == null) return null;
  if (typeof table === 'string') return { name: table, columns: [] };
  if (typeof table !== 'object') return null;
  const tableName = table.name ?? table.table ?? table.tableName;
  if (typeof tableName !== 'string' || tableName.length === 0) return null;
  const columns = asArray(table.columns).map(normalizeColumn).filter(Boolean);
  return { name: tableName, columns };
}

function normalizeSchema(schema) {
  return asArray(schema).map(normalizeTable).filter(Boolean);
}

function schemaKey(tableName, columnName) {
  return `${tableName}.${columnName}`;
}

function schemaIndex(schema) {
  const map = new Map();
  for (const t of schema) {
    for (const c of t.columns) {
      map.set(schemaKey(t.name, c.name), { table: t.name, column: c.name, samples: c.samples });
    }
  }
  return map;
}

function serializeSchema(schema) {
  return schema
    .map((t) => {
      const cols = t.columns
        .map((c) => (c.samples.length ? `${c.name} [${c.samples.join(', ')}]` : c.name))
        .join(', ');
      return `${t.name}(${cols})`;
    })
    .join('; ');
}

function observationSignature(observation) {
  const sql = normSql(observation && observation.sql);
  const rows = asArray(observation && observation.rows);
  const rowText = rows
    .map((r) => (typeof r === 'object' && r !== null ? JSON.stringify(r) : String(r)))
    .join('|');
  return createHash('sha256').update(`${sql}\u0000${rowText}`).digest('hex');
}

function extractObservedValues(rows) {
  const values = new Set();
  for (const row of asArray(rows)) {
    if (row == null) continue;
    if (typeof row === 'object') {
      for (const v of Object.values(row)) {
        if (v !== null && v !== undefined && typeof v !== 'object') values.add(String(v));
      }
    } else {
      values.add(String(row));
    }
  }
  return values;
}

// Row observations expose bare column names ("sex"); the selected schema is keyed by
// the same bare names so Data Sufficiency Check compares one column-key space.
function extractObservedColumnValues(rows) {
  const columns = new Map();
  for (const row of asArray(rows)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    for (const [key, value] of Object.entries(row)) {
      const name = String(key);
      if (!columns.has(name)) columns.set(name, new Set());
      if (value !== null && value !== undefined && typeof value !== 'object') {
        columns.get(name).add(String(value));
      }
    }
  }
  return columns;
}

// Optional table metadata on an observation drives the paper's Schema Update step.
function observationTableName(observation) {
  if (!observation || typeof observation !== 'object') return null;
  const raw = observation.table ?? observation.tableName;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function classifyError(error) {
  const msg = String(error == null ? '' : error).toLowerCase();
  if (!msg) return null;
  if (/syntax|parse|unexpected token|near "/.test(msg)) return 'syntax';
  if (/does not exist|unknown column|unknown table|undefined column|no such/.test(msg)) return 'schema';
  return 'other';
}

function createMemory(config = {}) {
  const maxGuidelineSentences = Number.isInteger(config.maxGuidelineSentences)
    ? Math.max(1, Math.min(MAX_GUIDELINE_SENTENCES, config.maxGuidelineSentences))
    : MAX_GUIDELINE_SENTENCES;
  const maxDeltaSentences = Number.isInteger(config.maxDeltaSentences)
    ? Math.max(1, Math.min(MAX_DELTA_SENTENCES, config.maxDeltaSentences))
    : MAX_DELTA_SENTENCES;
  const similarityThreshold = Number.isFinite(config.similarityThreshold)
    ? config.similarityThreshold
    : 90;

  const state = {
    request: '',
    documents: [],
    schema: [],
    guideline: '',
    observations: [],
    observationSignatures: new Set(),
    knownValues: new Set(),
    knownColumns: new Set(),
    knownErrors: new Set(),
    candidates: [],
    rejectedObservations: 0,
    acceptedObservations: 0,
    duplicateObservations: 0,
    maxGuidelineSentences,
    maxDeltaSentences,
    similarityThreshold,
  };

  function setRequest(text) {
    state.request = String(text == null ? '' : text).trim();
    return state.request;
  }

  function addDocument(doc) {
    if (doc == null) return false;
    const text = typeof doc === 'string' ? doc : doc.text ?? doc.content;
    if (typeof text !== 'string' || text.trim().length === 0) return false;
    const label = typeof doc === 'object' && doc.name ? String(doc.name) : `doc${state.documents.length + 1}`;
    state.documents.push({ name: label, text: text.trim() });
    return true;
  }

  function setSchema(schema) {
    const normalized = normalizeSchema(schema);
    state.schema = normalized;
    const idx = schemaIndex(normalized);
    for (const [, entry] of idx) {
      state.knownColumns.add(normColumnName(entry.column));
      for (const s of entry.samples) state.knownValues.add(s);
    }
    return normalized.length;
  }

  function setGuideline(text) {
    state.guideline = clampSentences(text, state.maxGuidelineSentences);
    return state.guideline;
  }

  function hasObservation(sql) {
    return state.observationSignatures.has(normSql(sql));
  }

  // Bounded mutable guideline: a longer existing guideline is shortened from the front so
  // the newly accepted delta always stays model-visible instead of being clipped away.
  function mergeDelta(delta) {
    const limit = state.maxGuidelineSentences;
    const deltaParts = splitSentences(delta).slice(0, limit);
    if (deltaParts.length === 0) return;
    const existing = splitSentences(state.guideline);
    const room = Math.max(0, limit - deltaParts.length);
    const base = existing.length > room ? existing.slice(existing.length - room) : existing;
    state.guideline = [...base, ...deltaParts].join(' ');
  }

  function applySchemaUpdate(tableName, columnValues, observedColumns) {
    const result = { table: null, addedTable: false, addedColumns: [] };
    if (!tableName) return result;
    const key = normColumnName(tableName);
    let table = state.schema.find((t) => normColumnName(t.name) === key);
    if (!table) {
      table = { name: tableName, columns: [] };
      state.schema.push(table);
      result.addedTable = true;
    }
    result.table = table.name;
    for (const column of observedColumns) {
      const columnKey = normColumnName(column);
      const existing = table.columns.find((c) => normColumnName(c.name) === columnKey);
      if (existing) continue;
      const samples = [...(columnValues.get(column) ?? [])].slice(0, MAX_SAMPLES_PER_COLUMN);
      table.columns.push({ name: column, samples });
      result.addedColumns.push(column);
    }
    return result;
  }

  function recordObservation(observation) {
    if (observation == null || typeof observation !== 'object') {
      return { accepted: false, reason: 'invalid-observation' };
    }
    const sql = observation.sql;
    if (typeof sql !== 'string' || sql.trim().length === 0) {
      return { accepted: false, reason: 'missing-sql' };
    }
    const normalized = normSql(sql);
    if (state.observationSignatures.has(normalized)) {
      state.duplicateObservations += 1;
      return { accepted: false, reason: 'duplicate-observation' };
    }

    const errorClass = classifyError(observation.error);
    const rows = asArray(observation.rows);
    const observedValues = extractObservedValues(rows);
    const columnValues = extractObservedColumnValues(rows);
    const observedColumns = [...columnValues.keys()];
    const tableName = observationTableName(observation);
    const knownTable = tableName
      ? state.schema.some((t) => normColumnName(t.name) === normColumnName(tableName))
      : false;

    const newValues = [...observedValues].filter((v) => !state.knownValues.has(v));
    const newColumns = observedColumns.filter((c) => !state.knownColumns.has(normColumnName(c)));
    const newError = errorClass && !state.knownErrors.has(errorClass) ? errorClass : null;
    const newTable = tableName !== null && !knownTable;

    const informative = newValues.length > 0 || newColumns.length > 0 || newError !== null || newTable;

    state.observationSignatures.add(normalized);
    state.observations.push({
      sql: sql.trim(),
      normalized,
      signature: observationSignature(observation),
      informative,
      errorClass,
      table: tableName,
      rowCount: rows.length,
    });
    if (state.observations.length > MAX_OBSERVATIONS) {
      const dropped = state.observations.shift();
      if (dropped) state.observationSignatures.delete(dropped.normalized);
    }

    if (!informative) {
      state.rejectedObservations += 1;
      return { accepted: false, reason: 'no-new-information', delta: '' };
    }

    state.acceptedObservations += 1;
    for (const v of newValues) state.knownValues.add(v);
    for (const c of newColumns) state.knownColumns.add(normColumnName(c));
    if (newError) state.knownErrors.add(newError);

    const deltaParts = [];
    if (newTable) {
      deltaParts.push(`Observed table ${tableName} in the selected schema.`);
    }
    if (newColumns.length > 0) {
      deltaParts.push(`Observed columns: ${newColumns.slice(0, 8).join(', ')}.`);
    }
    if (newValues.length > 0) {
      deltaParts.push(`Observed values: ${newValues.slice(0, 8).join(', ')}.`);
    }
    if (newError) {
      deltaParts.push(`Observed ${newError} error class from query execution.`);
    }
    const delta = clampSentences(deltaParts.join(' '), state.maxDeltaSentences);

    // Schema Update: accepted discoveries are folded into the Selected Schema registry,
    // including columns that were previously unknown for the observed table.
    const schemaUpdate = applySchemaUpdate(tableName, columnValues, observedColumns);
    for (const column of schemaUpdate.addedColumns) {
      if (!state.knownColumns.has(normColumnName(column))) {
        state.knownColumns.add(normColumnName(column));
        for (const s of columnValues.get(column) ?? []) state.knownValues.add(s);
      }
    }

    if (delta) mergeDelta(delta);

    return {
      accepted: true,
      reason: 'new-information',
      delta,
      table: schemaUpdate.table,
      addedTable: schemaUpdate.addedTable,
      addedColumns: schemaUpdate.addedColumns,
    };
  }

  function previousObservations() {
    return state.observations.map((o) => o.sql);
  }

  function filterNewQueries(queries) {
    const out = [];
    for (const q of asArray(queries)) {
      if (typeof q !== 'string' || q.trim().length === 0) continue;
      if (state.observationSignatures.has(normSql(q))) continue;
      out.push(q.trim());
    }
    return out;
  }

  function addCandidates(rows) {
    const added = [];
    for (const row of asArray(rows)) {
      if (row == null) continue;
      const key = typeof row === 'object' ? JSON.stringify(row) : String(row);
      if (state.candidates.some((c) => c.key === key)) continue;
      const entry = { key, value: row };
      state.candidates.push(entry);
      added.push(entry);
      if (state.candidates.length >= MAX_CANDIDATES) break;
    }
    return added.length;
  }

  function filterCandidatesByScore(scored) {
    const out = [];
    for (const item of asArray(scored)) {
      if (!item || typeof item !== 'object') continue;
      const score = Number(item.score);
      if (!Number.isFinite(score)) continue;
      if (score < state.similarityThreshold) continue;
      out.push({ key: item.key ?? (typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value)), score });
    }
    return out;
  }

  function snapshot() {
    return {
      request: state.request,
      documents: state.documents.map((d) => ({ ...d })),
      schema: state.schema.map((t) => ({ name: t.name, columns: t.columns.map((c) => ({ name: c.name, samples: [...c.samples] })) })),
      guideline: state.guideline,
      observations: state.observations.map((o) => ({ ...o })),
      candidates: state.candidates.map((c) => ({ ...c })),
      stats: {
        acceptedObservations: state.acceptedObservations,
        rejectedObservations: state.rejectedObservations,
        duplicateObservations: state.duplicateObservations,
        knownValues: state.knownValues.size,
        knownColumns: state.knownColumns.size,
        knownErrors: [...state.knownErrors],
      },
      similarityThreshold: state.similarityThreshold,
    };
  }

  function renderContext() {
    const lines = [];
    lines.push(`Request: ${state.request || '(none)'}`);
    if (state.documents.length > 0) {
      lines.push('Documents:');
      for (const d of state.documents) {
        lines.push(`- ${d.name}: ${d.text}`);
      }
    }
    lines.push(`Selected schema: ${serializeSchema(state.schema) || '(none)'}`);
    lines.push(`Schema guideline: ${state.guideline || '(none)'}`);
    const prev = previousObservations();
    lines.push(`Previous observations (${prev.length}):`);
    for (const sql of prev.slice(-20)) {
      lines.push(`- ${sql}`);
    }
    if (state.candidates.length > 0) {
      lines.push(`Candidate memory (${state.candidates.length}):`);
      for (const c of state.candidates.slice(0, 20)) {
        lines.push(`- ${typeof c.value === 'object' ? JSON.stringify(c.value) : String(c.value)}`);
      }
    }
    return lines.join('\n');
  }

  return {
    setRequest,
    addDocument,
    setSchema,
    setGuideline,
    hasObservation,
    recordObservation,
    previousObservations,
    filterNewQueries,
    addCandidates,
    filterCandidatesByScore,
    snapshot,
    renderContext,
    mergeDelta,
  };
}

export function createSchemaGuidelineMemory(config) {
  return createMemory(config);
}

export function normalizeSql(sql) {
  return normSql(sql);
}

export function splitGuidelineSentences(text) {
  return splitSentences(text);
}

export function clampGuideline(text, max) {
  const limit = Number.isInteger(max) && max > 0 ? max : MAX_GUIDELINE_SENTENCES;
  return clampSentences(text, limit);
}

export function classifyObservationError(error) {
  return classifyError(error);
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt) {
    throw new Error('emr-agent-schema-guideline-memory requires ctx.systemPrompt');
  }
  const memory = createMemory(config);

  ctx.systemPrompt.context({
    name: `${PREFIX}.workingMemory`,
    order: 40,
    text: () => memory.renderContext(),
  });

  ctx.systemPrompt.section({
    name: `${PREFIX}.guideline`,
    order: 41,
    text: () => {
      const snap = memory.snapshot();
      if (!snap.guideline) return '';
      return `Schema guideline (working memory): ${snap.guideline}`;
    },
  });

  ctx.provide(`${PREFIX}.memory`, {
    setRequest: (text) => memory.setRequest(text),
    addDocument: (doc) => memory.addDocument(doc),
    setSchema: (schema) => memory.setSchema(schema),
    setGuideline: (text) => memory.setGuideline(text),
    hasObservation: (sql) => memory.hasObservation(sql),
    recordObservation: (obs) => memory.recordObservation(obs),
    previousObservations: () => memory.previousObservations(),
    filterNewQueries: (queries) => memory.filterNewQueries(queries),
    addCandidates: (rows) => memory.addCandidates(rows),
    filterCandidatesByScore: (scored) => memory.filterCandidatesByScore(scored),
    snapshot: () => memory.snapshot(),
  });
}