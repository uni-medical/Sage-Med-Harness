// LOCKED: false
export const name = 'med-context-memory';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_ID_FIELD = 'id';

function normalizeIdField(config) {
  if (config && typeof config.idField === 'string' && config.idField.trim().length > 0) {
    return config.idField;
  }
  return DEFAULT_ID_FIELD;
}

function readBankEntries(bank) {
  if (!bank || !Array.isArray(bank.entries)) {
    throw new Error('invalid memory bank');
  }
  return bank.entries;
}

function stableString(value) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return JSON.stringify(value);
  }
  if (kind === 'undefined') return 'null';
  if (kind !== 'object') return JSON.stringify(String(value));
  if (Array.isArray(value)) {
    return '[' + value.map((item) => stableString(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    const item = value[key];
    if (typeof item === 'undefined') continue;
    parts.push(JSON.stringify(key) + ':' + stableString(item));
  }
  return '{' + parts.join(',') + '}';
}

export function createMemoryBank() {
  return { entries: [] };
}

export function entryKey(entry, idField = DEFAULT_ID_FIELD) {
  const field = typeof idField === 'string' && idField.trim().length > 0 ? idField : DEFAULT_ID_FIELD;
  if (entry === null || typeof entry === 'undefined') {
    throw new Error('entry must not be null or undefined');
  }
  if (typeof entry === 'string') {
    const text = entry.trim();
    if (text.length === 0) throw new Error('entry string must not be empty');
    return text;
  }
  if (typeof entry === 'number' || typeof entry === 'boolean') {
    return String(entry);
  }
  if (typeof entry === 'object' && !Array.isArray(entry)) {
    const marker = entry[field];
    if (
      typeof marker !== 'undefined' &&
      marker !== null &&
      (typeof marker === 'string' || typeof marker === 'number' || typeof marker === 'boolean')
    ) {
      const text = String(marker).trim();
      if (text.length > 0) return text;
    }
  }
  return 'json:' + stableString(entry);
}

function entrySummary(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    if (typeof entry.summary === 'string' && entry.summary.trim().length > 0) {
      return entry.summary.trim();
    }
  }
  return stableString(entry);
}

export function recordEntries(bank, entries, config = {}) {
  const existing = readBankEntries(bank);
  if (!Array.isArray(entries)) {
    throw new Error('entries must be an array');
  }
  const idField = normalizeIdField(config);
  const nextEntries = [];
  const seen = new Set();
  for (const record of existing) {
    nextEntries.push(record);
    if (record && typeof record === 'object' && typeof record.id === 'string') {
      seen.add(record.id);
    }
  }
  const added = [];
  const dupKeys = [];
  for (const entry of entries) {
    const key = entryKey(entry, idField);
    if (seen.has(key)) {
      dupKeys.push(key);
      continue;
    }
    seen.add(key);
    const record = { id: key, summary: entrySummary(entry) };
    nextEntries.push(record);
    added.push(record);
  }
  return { bank: { entries: nextEntries }, added, dupKeys, total: nextEntries.length };
}

export function partitionCandidates(bank, candidates, config = {}) {
  const records = readBankEntries(bank);
  if (!Array.isArray(candidates)) {
    throw new Error('candidates must be an array');
  }
  const idField = normalizeIdField(config);
  const byId = new Map();
  for (const record of records) {
    if (record && typeof record === 'object' && typeof record.id === 'string') {
      byId.set(record.id, record);
    }
  }
  const fresh = [];
  const recorded = [];
  const seenRecorded = new Set();
  for (const candidate of candidates) {
    const key = entryKey(candidate, idField);
    const record = byId.get(key);
    if (!record) {
      fresh.push(candidate);
    } else if (!seenRecorded.has(key)) {
      seenRecorded.add(key);
      recorded.push(record);
    }
  }
  return { fresh, recorded };
}

export function renderMemoryContext(bank) {
  const entries = readBankEntries(bank);
  if (entries.length === 0) return '';
  const lines = [];
  for (let index = 0; index < entries.length; index += 1) {
    const record = entries[index];
    lines.push((index + 1) + '. [' + record.id + '] ' + record.summary);
  }
  const newline = String.fromCharCode(10);
  return 'Recorded memory bank entries (' + entries.length + '); reuse them and do not retrieve them again:' + newline + lines.join(newline);
}

export function parseEntryList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const list = JSON.parse(value);
    if (Array.isArray(list)) return list;
    throw new Error('entries JSON must decode to an array');
  }
  throw new Error('entries must be an array or a JSON array string');
}

function resolveRunKey(source) {
  const candidates = [
    source?.agent?.session?.id,
    source?.session?.id,
    typeof source?.session === 'string' ? source.session : null,
    source?.sessionId,
    source?.agent?.sessionId,
    source?.runId,
    source?.agent?.runId
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return '__default__';
}

export function apply(ctx, config = {}) {
  const banks = new Map();
  const idField = normalizeIdField(config);

  ctx.systemPrompt.section({
    name: 'med-context-memory/bank',
    order: 500,
    text: (assembleCtx) => renderMemoryContext(banks.get(resolveRunKey(assembleCtx)) || createMemoryBank())
  });

  ctx.tools.register({
    name: 'medCtxMemRecord',
    description: 'Record agent-server returned items into the current run memory bank, de-duplicating by the configured id field.',
    parameters: {
      type: 'object',
      properties: {
        entries: { type: ['array', 'string'], items: {} }
      },
      required: ['entries']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const entries = parseEntryList(args.entries);
      const key = resolveRunKey(exec?.agent);
      const current = banks.get(key) || createMemoryBank();
      const result = recordEntries(current, entries, { idField });
      banks.set(key, result.bank);
      return { added: result.added, dupKeys: result.dupKeys, total: result.total };
    }
  });

  ctx.tools.register({
    name: 'medCtxMemCheck',
    description: 'Check candidate retrieval items against the current run memory bank; returns unrecorded candidates and recorded entries to reuse.',
    parameters: {
      type: 'object',
      properties: {
        items: { type: ['array', 'string'], items: {} }
      },
      required: ['items']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const candidates = parseEntryList(args.items);
      const bank = banks.get(resolveRunKey(exec?.agent)) || createMemoryBank();
      const result = partitionCandidates(bank, candidates, { idField });
      return { fresh: result.fresh, recorded: result.recorded };
    }
  });

  ctx.tools.register({
    name: 'medCtxMemReset',
    description: 'Clear the current run memory bank.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (_args, exec) => {
      banks.delete(resolveRunKey(exec?.agent));
      return { reset: true };
    }
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      banks.clear();
    });
  }
}