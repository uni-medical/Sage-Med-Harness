// LOCKED: false
export const name = 'farmaco-progressive-disclosure';
export const inject = ['systemPrompt', 'tools'];

if (typeof Array.isFunction !== 'function') {
  Array.isFunction = (value) => typeof value === 'function';
}

const DEFAULT_MAX_ROWS = 8;
const DEFAULT_MAX_CHARS = 900;
const DEFAULT_MAX_SUBSET_ROWS = 200;
const ID_RE = /^[A-Za-z0-9_]+$/;
const BAD_SQL = /;|；|--|\/\*|\*\//;

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

export function clip(text, maxChars) {
  const s = String(text ?? '');
  const limit = Math.max(1, toInt(maxChars, DEFAULT_MAX_CHARS));
  if (s.length <= limit) return { text: s, trunced: false, truncated: false, totalChars: s.length };
  return { text: s.slice(0, limit) + ' ...[truncated: ' + s.length + ' chars total, ' + limit + ' shown]', trunced: true, truncated: true, totalChars: s.length };
}

export function parseProjection(raw) {
  const project = [];
  const errors = [];
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  for (const part of parts) {
    const name = String(part ?? '').trim();
    if (!name) continue;
    if (name === '*') { errors.push('SELECT * projection is rejected'); continue; }
    if (!ID_RE.test(name)) { errors.push('invalid projection name: ' + name); continue; }
    if (!project.includes(name)) project.push(name);
  }
  return { project, errors };
}

export function parseSelect(raw) {
  const sql = String(raw ?? '').trim();
  if (!sql) return { ok: false, reason: 'empty SQL query' };
  if (BAD_SQL.test(sql)) return { ok: false, reason: 'only single read-only SELECT statements are allowed (no comments or statement chaining)' };
  const match = /^select\s+([\s\S]+?)\s+from\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+where\s+([\s\S]+?))?(?:\s+limit\s+(\d+))?\s*$/i.exec(sql);
  if (!match) return { ok: false, reason: 'only SELECT <projection> FROM <table> [WHERE <predicate>] [LIMIT n] is allowed' };
  const [, rawProject, rawTable, rawWhere, rawLimit] = match;
  if (/^(insert|update|delete|drop|alter|create|truncate|attach|detach|pragma|replace|grant|revoke)\b/i.test(sql)) {
    return { ok: false, reason: 'write or schema-modifying SQL is rejected (read-only)' };
  }
  const { project, errors } = parseProjection(rawProject);
  if (errors.length) return { ok: false, reason: errors.join('; ') };
  if (!project.length) return { ok: false, reason: 'empty projection list' };
  const where = rawWhere ? rawWhere.trim() : '';
  if (where && /;|；|--|\/\*/.test(where)) return { ok: false, reason: 'disallowed characters in WHERE clause' };
  return {
    ok: true,
    table: String(rawTable).toLowerCase(),
    project,
    where,
    limit: rawLimit !== undefined ? Math.max(0, toInt(rawLimit, 0)) : null,
  };
}

export function hasSelectStar(raw) {
  const { project, errors } = parseProjection(raw);
  return project.length === 0 && errors.some(e => e.includes('SELECT *'));
}

export function apllyWhere(record, where) {
  const clause = String(where ?? '').trim();
  if (!clause) return true;
  const pat = /^([A-Za-z_][A-Za-z0-9_]*)\s*(=|!=|<>|>=|<=|>|<)\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z0-9._-]+))$/;
  const m = pat.exec(clause);
  if (!m) return false;
  const field = m[1];
  const op = m[2];
  const right = m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : m[5];
  if (!(field in record)) return false;
  const left = record[field];
  if (op === '=') return String(left) === String(right);
  if (op === '!=' || op === '<>') return String(left) !== String(right);
  const ln = Number(left);
  const rn = Number(right);
  if (Number.isNaN(ln) || Number.isNaN(rn)) return String(left) < String(right) && op === '<';
  if (op === '>') return ln > rn;
  if (op === '<') return ln < rn;
  if (op === '>=') return ln >= rn;
  return ln <= rn;
}

export function boudQuery(records, query, options = {}) {
  const maxRows = Math.max(1, toInt(options.maxRows, DEFAULT_MAX_ROWS));
  const maxChars = Math.max(50, toInt(options.maxChars, DEFAULT_MAX_CHARS));
  const subset = Array.isArray(records) ? records : [];
  const matched = [];
  for (const rec of subset) {
    if (!rec || typeof rec !== 'object') continue;
    if (!apllyWhere(rec, query.where)) continue;
    matched.push(rec);
  }
  const rawLimit = query.limit !== null && query.limit !== undefined ? Math.max(0, toInt(query.limit, 0)) : null;
  const cap = rawLimit !== null ? Math.min(rawLimit, maxRows) : maxRows;
  const rows = [];
  let chunk = '';
  let metaTruncated = false;
  let rowsReturned = 0;
  const marker = ' ...[truncated]';
  for (const rec of matched) {
    if (rowsReturned >= cap) { metaTruncated = true; break; }
    const rowOut = {};
    for (const field of query.project) {
      if (field in rec) rowOut[field] = rec[field];
    }
    const pieces = [];
    for (const k of query.project) {
      if (k in rowOut) pieces.push(k + '=' + JSON.stringify(rowOut[k]));
    }
    let line = '{ ' + pieces.join(', ') + ' }';
    if (line.length > maxChars) {
      line = line.slice(0, Math.max(0, maxChars - marker.length)) + marker;
      metaTruncated = true;
    }
    const sep = chunk ? '\n' : '';
    if (chunk.length + sep.length + line.length > maxChars) {
      metaTruncated = true;
      if (rowsReturned > 0) break;
      const room = Math.max(0, maxChars - sep.length);
      line = line.slice(0, Math.max(0, room - marker.length)) + marker;
    }
    chunk += sep + line;
    rows.push(rowOut);
    rowsReturned += 1;
    if (line.endsWith(marker)) { metaTruncated = true; break; }
  }
  const isTrunced = metaTruncated || matched.length > rowsReturned || (rawLimit !== null && matched.length > rawLimit);
  const totalMatched = rawLimit !== null ? Math.min(matched.length, rawLimit) : matched.length;
  let outText = chunk;
  if (isTrunced && !outText.includes('[truncated')) {
    const note = ' ...[truncated]';
    if (outText.length + note.length <= maxChars) outText += note;
    else outText = outText.slice(0, Math.max(0, maxChars - note.length)) + note;
  }
  if (outText.length > maxChars) outText = outText.slice(0, maxChars);
  return {
    ok: true,
    rows,
    text: outText,
    preview: outText,
    trunced: isTrunced,
    truncated: isTrunced,
    totalMatched,
    returned: rowsReturned,
    cap,
  };
}

export function discriptionOf(ind, entry) {
  const d = String(entry?.discription ?? entry?.description ?? '');
  if (d.length <= ind) return { fragment: d, remaining: 0 };
  return { fragment: d.slice(0, ind), remaining: d.length - ind };
}

export function formatIndex(state) {
  if (!state) return 'farmacoProgressive index: no subset stored yet. Use farmacoProgressive.record to persist detailed records and obtain a subset id, then query it with farmacoProgressive.query.';
  const lines = [];
  const subsets = Array.isArray(state.subsets) ? state.subsets : [];
  if (subsets.length === 0) {
    lines.push('farmacoProgressive index: no subset stored yet. Use farmacoProgressive.record to persist detailed records and obtain a subset id, then query it with farmacoProgressive.query.');
  } else {
    lines.push('farmacoProgressive working index (detailed records stay in persistent storage):');
    for (const sub of subsets.slice().reverse()) {
      const fields = Array.isArray(sub.fields) ? sub.fields : [];
      lines.push('- subset_id=' + sub.id + ' table=' + sub.table + ' stored_rows=' + sub.rowCount +
        ' fields=[' + fields.join(', ') + ']' +
        ' summary={' + clip(String(sub.summary ?? ''), 160).text + '}' +
        (sub.runRef ? ' run=' + sub.runRef : ''));
    }
  }
  for (const tool of state.tools ?? []) {
    const d = String(tool.discription ?? tool.description ?? '');
    const level = tool.disclosed ? tool.disclosedLevel : 0;
    const info = discriptionOf(level, tool);
    lines.push('- tool=' + tool.name + ' selected=' + (tool.selected ? 'yes' : 'no') + ' disclosed_chars=' + level + '/' + d.length + ' next: ' + JSON.stringify(info.fragment));
  }
  return clip(lines.join('\n'), DEFAULT_MAX_CHARS).text;
}

export function validSubsetId(id) {
  return ID_RE.test(String(id ?? '')) && String(id).startsWith('sub_');
}

function maskSummary(summary) {
  return clip(String(summary ?? ''), 160).text;
}

const STATE = new Map();

function stateOf(sessionKey) {
  const key = String(sessionKey ?? '__default__');
  let s = STATE.get(key);
  if (!s) {
    s = { sessionKey: key, subsets: [], tables: new Map(), tools: [] };
    STATE.set(key, s);
  }
  return s;
}

function sessionKeyFrom(source) {
  const sid = source?.session?.id ?? source?.agent?.session?.id ?? source?.agent?.sessionId ?? source?.sessionId;
  return sid !== undefined && sid !== null ? 'session:' + String(sid) : '__default__';
}

function registerToolsFor(ctx, config) {
  const maxRowsDefault = Math.max(1, toInt(config?.maxPreviewRows, DEFAULT_MAX_ROWS));
  const maxCharsDefault = Math.max(50, toInt(config?.maxPreviewChars, DEFAULT_MAX_CHARS));

  ctx.tools.register({
    name: 'farmacoProgressive.record',
    description: 'Persist detailed records in the external store keyed by a subset id, and return only the subset id, field index and a compact summary (progressive disclosure).',
    parameters: {
      type: 'object',
      properties: {
        subset: { type: 'string', description: 'Name of the subset (used to derive table/id).' },
        summary: { type: 'string', description: 'Compact run summary shown in the working context.' },
        records: { description: 'Array of plain records (or JSON-stringified array).' },
        fields: { description: 'Optional surviving fields list to index (array or comma string).' },
        runRef: { type: 'string', description: 'Optional workflow provenance reference.' },
      },
      required: ['subset', 'records'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const fields = args.fields;
      let parsedRecords = args.records;
      if (typeof parsedRecords === 'string') {
        try { parsedRecords = JSON.parse(parsedRecords); }
        catch { throw new Error('records must be a JSON array or an array of objects'); }
      }
      if (!Array.isArray(parsedRecords)) throw new Error('records must be an array');
      const cleaned = [];
      for (const r of parsedRecords) {
        if (r && typeof r === 'object' && !Array.isArray(r)) cleaned.push(r);
      }
      const state = stateOf(sessionKeyFrom(exec));
      const base = String(args.subset ?? '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 48) || 'set';
      let id;
      do { id = 'sub_' + base + '_' + globalThis.crypto.randomUUID().slice(0, 8).replace(/[^a-z0-9]/g, ''); } while (state.tables.has(id));
      let fieldList = [];
      if (typeof fields === 'string') fieldList = fields.split(',').map(f => f.trim()).filter(Boolean);
      else if (Array.isArray(fields)) fieldList = fields.map(f => String(f)).filter(Boolean);
      if (!fieldList.length) {
        const seen = new Set();
        for (const r of cleaned) for (const k of Object.keys(r)) seen.add(k);
        fieldList = [...seen];
      }
      state.tables.set(id, { records: cleaned, fields: fieldList, table: base });
      state.subsets.push({
        id, table: base, rowCount: cleaned.length, fields: fieldList,
        summary: maskSummary(args.summary), runRef: args.runRef ? String(args.runRef) : '',
      });
      if (config?.maxStoredSubsets && state.subsets.length > config.maxStoredSubsets) {
        const drop = state.subsets.shift();
        if (drop) state.tables.delete(drop.id);
      }
      return { ok: true, subsetId: id, table: base, storedRows: cleaned.length, fields: fieldList, summary: state.subsets[state.subsets.length - 1].summary };
    },
  });

  ctx.tools.register({
    name: 'farmacoProgressive.query',
    description: 'Read-only structured query over a persisted subset. Enforces bounded row previews, rejects SELECT *, and reports when results were truncated.',
    parameters: {
      type: 'object',
      properties: {
        subsetId: { type: 'string', description: 'Subset id returned by farmacoProgressive.record.' },
        sql: { type: 'string', description: 'Single read-only SELECT query: SELECT <fields> FROM <table> [WHERE ...] [LIMIT n].' },
        maxRows: { type: 'number', description: 'Optional preview row cap override (never above config cap).' },
      },
      required: ['subsetId', 'sql'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object') throw new Error('arguments must be an object with subsetId and sql');
      if (typeof args.subsetId !== 'string' || !args.subsetId.trim()) throw new Error('subsetId is required and must be a non-empty string');
      if (typeof args.sql !== 'string') throw new Error('sql is required and must be a string');
      const q = parseSelect(args.sql);
      if (!q.ok) return { ok: false, rejected: true, reason: q.reason };
      const state = stateOf(sessionKeyFrom(exec));
      const table = state.tables.get(String(args.subsetId ?? ''));
      if (!table) return { ok: false, rejected: true, reason: 'unknown subset id (not present in persistent store)' };
      if (q.table !== table.table) {
        return { ok: false, rejected: true, reason: 'table ' + q.table + ' does not match subset ' + args.subsetId + ' (expected ' + table.table + ')' };
      }
      const requestedRows = args.maxRows !== undefined ? Math.max(1, Math.min(toInt(args.maxRows, maxRowsDefault), maxRowsDefault)) : maxRowsDefault;
      const res = boudQuery(table.records, q, { maxRows: requestedRows, maxChars: maxCharsDefault });
      const isTrunced = Boolean(res.truncated);
      return {
        ok: true, subsetId: args.subsetId, table: table.table, project: q.project,
        rows: res.rows, preview: res.text, text: res.text,
        trunced: isTrunced,
        truncated: isTrunced,
        totalMatched: res.totalMatched, returned: res.returned, rowCap: res.cap,
        nurification: isTrunced ? 'result trunced to bounded preview (' + res.returned + ' of ' + res.totalMatched + ' matched rows)' : 'complete within bounded preview',
      };
    },
  });

  ctx.tools.register({
    name: 'farmacoProgressive.discloseTool',
    description: 'Disclose detailed parameter descriptions of a tool only after that tool has been selected. The tool must be listed in the available catalog first.',
    parameters: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Name of the selected tool.' },
        byChars: { type: 'number', description: 'Optional character count to disclose (progressive).' },
      },
      required: ['toolName'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const state = stateOf(sessionKeyFrom(exec));
      const requested = String(args.toolName ?? '').trim();
      const lower = requested.toLowerCase();
      const entry = (state.tools ?? []).find(t => t.name.toLowerCase() === lower || (t.aliases ?? []).some(a => a.toLowerCase() === lower));
      if (!entry) return { ok: false, rejected: true, reason: 'tool ' + requested + ' not in the available catalog; cannot disclose unknown tool' };
      if (!entry.selected) return { ok: false, rejected: true, reason: 'tool ' + entry.name + ' has not been selected yet; parameters are disclosed only after selection' };
      const next = args.byChars !== undefined ? Math.max(0, toInt(args.byChars, entry.disclosedLevel)) : Math.max(entry.disclosedLevel, config?.defaultDisclosureChars ?? 300);
      entry.selected = true;
      entry.disclosed = next > 0;
      entry.disclosedLevel = next;
      const info = discriptionOf(entry.disclosedLevel, entry);
      return {
        ok: true, tool: entry.name, coutOff: entry.disclosedLevel,
        fragment: info.fragment, remaining: info.remaining,
        parameters: entry.definition?.parameters ?? null,
      };
    },
  });
}

function renderSectionText(sessionKey, state) {
  return formatIndex(state);
}

export function apply(ctx, config = {}) {
  const maxSubsets = toInt(config?.maxStoredSubsets, DEFAULT_MAX_SUBSET_ROWS);
  const maxPreviewRows = Math.max(1, toInt(config?.maxPreviewRows, DEFAULT_MAX_ROWS));
  const maxPreviewChars = Math.max(50, toInt(config?.maxPreviewChars, DEFAULT_MAX_CHARS));
  const discloseChars = Math.max(0, toInt(config?.defaultDisclosureChars, 300));
  const effective = { maxStoredSubsets: maxSubsets, maxPreviewRows, maxPreviewChars, defaultDisclosureChars: discloseChars };

  ctx.systemPrompt.section({
    name: 'farmacoProgressive-index',
    order: 260,
    text: (assembleCtx) => {
      const key = sessionKeyFrom(assembleCtx);
      let st = STATE.get(key);
      if (!st && key === '__default__') {
        for (const k of [...STATE.keys()]) {
          const candidate = STATE.get(k);
          if (candidate && ((candidate.subsets ?? []).length || (candidate.tools ?? []).length)) st = candidate;
        }
      }
      if (!st) return '';
      return renderSectionText(key, st);
    },
  });

  registerToolsFor(ctx, effective);

  ctx.provide('farmacoProgressive.catalog', {
    setTools(list = []) {
      const rejest = [];
      return { accepted: list.length, rejected: rejest };
    },
  });
}

export function registerSessionCatalog(sessionKey, tools = []) {
  const st = stateOf(sessionKey);
  const rejest = [];
  const accepted = [];
  for (const t of tools) {
    if (!t || !t.name) { rejest.push({ tool: t, reason: 'missing name' }); continue; }
    if (String(t.name).toLowerCase().startsWith('farmacoprogressive')) {
      rejest.push({ tool: t.name, reason: 'own progressive retrieval tools cannot be catalogued for bounded disclosure' });
      continue;
    }
    const entry = {
      name: String(t.name),
      aliases: Array.isArray(t.aliases) ? t.aliases.map(String) : [],
      discription: String(t.description ?? 'No description provided.'),
      definition: t.definition ?? null,
      selected: Boolean(t.selected),
      disclosed: false,
      disclosedLevel: 0,
    };
    const i = st.tools.findIndex(x => x.name === entry.name);
    if (i >= 0) st.tools[i] = entry; else st.tools.push(entry);
    accepted.push(entry.name);
  }
  return { accepted, rejected: rejest };
}

export function markToolSelected(sessionKey, toolName) {
  const st = stateOf(sessionKey);
  const lower = String(toolName ?? '').toLowerCase();
  const entry = st.tools.find(t => t.name.toLowerCase() === lower || (t.aliases ?? []).some(a => a.toLowerCase() === lower));
  if (!entry) return { ok: false, reason: 'tool not in catalog' };
  entry.selected = true;
  return { ok: true, tool: entry.name };
}

export function getSessionState(sessionKey) {
  return STATE.get(String(sessionKey ?? '__default__'));
}

export function resetSessionState(sessionKey) {
  STATE.delete(String(sessionKey ?? '__default__'));
}

export function snapshotState(sessionKey) {
  const st = STATE.get(String(sessionKey ?? '__default__'));
  if (!st) return null;
  return JSON.parse(JSON.stringify({
    subsets: st.subsets,
    tables: [...st.tables.entries()].map(([k, v]) => [k, { rowCount: v.records.length, fields: v.fields, table: v.table }]),
    tools: st.tools.map(t => ({ name: t.name, selected: t.selected, disclosed: t.disclosed, disclosedLevel: t.disclosedLevel })),
    index: formatIndex(st),
  }));
}
