// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'protagents-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'protagents-memory';
const CONTEXT_NAME = `${PREFIX}:shared-context`;
const MAX_MESSAGES = 2000;
const MAX_RESULTS = 500;

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return value;
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

export function normalizeMessage(input) {
  const raw = assertPlainObject(input, 'message');
  const role = assertString(raw.role, 'message.role').trim();
  if (role.length === 0) {
    throw new TypeError('message.role must be non-empty');
  }
  const content = assertString(raw.content, 'message.content');
  const round = raw.round === undefined ? 0 : assertNonNegativeInteger(raw.round, 'message.round');
  const kind = raw.kind === undefined ? 'chat' : assertString(raw.kind, 'message.kind').trim();
  if (kind.length === 0) {
    throw new TypeError('message.kind must be non-empty');
  }
  return { role, content, round, kind };
}

export function formatTranscript(messages) {
  if (!Array.isArray(messages)) {
    throw new TypeError('messages must be an array');
  }
  if (messages.length === 0) {
    return '(no messages recorded)';
  }
  const lines = [];
  for (const message of messages) {
    const normalized = normalizeMessage(message);
    lines.push(`[round ${normalized.round}] ${normalized.role} (${normalized.kind}): ${normalized.content}`);
  }
  return lines.join('\n');
}

export function escapeCsvField(value) {
  const text = value === undefined || value === null ? '' : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function toCsv(records, columns) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  let header;
  if (columns === undefined) {
    const seen = [];
    const seenSet = new Set();
    for (const record of records) {
      const obj = assertPlainObject(record, 'record');
      for (const key of Object.keys(obj)) {
        if (!seenSet.has(key)) {
          seenSet.add(key);
          seen.push(key);
        }
      }
    }
    header = seen;
  } else {
    if (!Array.isArray(columns)) {
      throw new TypeError('columns must be an array');
    }
    header = columns.map((column) => assertString(column, 'column'));
  }
  const rows = [header.map(escapeCsvField).join(',')];
  for (const record of records) {
    const obj = assertPlainObject(record, 'record');
    rows.push(header.map((key) => escapeCsvField(obj[key])).join(','));
  }
  return rows.join('\n');
}

function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (inQuotes) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      current += char;
      index += 1;
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (char === ',') {
      fields.push(current);
      current = '';
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  if (inQuotes) {
    throw new SyntaxError('unterminated quoted field in CSV input');
  }
  fields.push(current);
  return fields;
}

export function parseCsv(text) {
  const source = assertString(text, 'csv text');
  if (source.length === 0) {
    return { columns: [], records: [] };
  }
  const lines = source.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) {
    return { columns: [], records: [] };
  }
  const columns = splitCsvLine(lines[0]);
  const records = [];
  for (let i = 1; i < lines.length; i += 1) {
    const fields = splitCsvLine(lines[i]);
    if (fields.length !== columns.length) {
      throw new SyntaxError(`CSV row ${i} has ${fields.length} fields, expected ${columns.length}`);
    }
    const record = {};
    for (let j = 0; j < columns.length; j += 1) {
      record[columns[j]] = fields[j];
    }
    records.push(record);
  }
  return { columns, records };
}

export function summarizeMemory(state) {
  const input = assertPlainObject(state, 'state');
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const results = input.results && typeof input.results === 'object' ? input.results : {};
  const rounds = new Set();
  for (const message of messages) {
    const normalized = normalizeMessage(message);
    rounds.add(normalized.round);
  }
  return {
    messageCount: messages.length,
    roundCount: rounds.size,
    resultKeys: Object.keys(results).sort(),
  };
}

function createMemoryStore() {
  const messages = [];
  const results = new Map();
  let droppedMessages = 0;
  let droppedResults = 0;

  function appendMessage(input) {
    const normalized = normalizeMessage(input);
    messages.push(normalized);
    while (messages.length > MAX_MESSAGES) {
      messages.shift();
      droppedMessages += 1;
    }
    return { ...normalized };
  }

  function putResult(key, value) {
    const name = assertString(key, 'result key').trim();
    if (name.length === 0) {
      throw new TypeError('result key must be non-empty');
    }
    let serialized;
    try {
      serialized = JSON.stringify(value);
    } catch (error) {
      throw new TypeError(`result value for ${name} is not JSON-serializable: ${error.message}`);
    }
    if (serialized === undefined) {
      throw new TypeError(`result value for ${name} is not JSON-serializable`);
    }
    if (!results.has(name) && results.size >= MAX_RESULTS) {
      const oldest = results.keys().next().value;
      results.delete(oldest);
      droppedResults += 1;
    }
    results.set(name, serialized);
    return name;
  }

  function getResult(key) {
    const name = assertString(key, 'result key');
    if (!results.has(name)) {
      return undefined;
    }
    return JSON.parse(results.get(name));
  }

  function listResultKeys() {
    return [...results.keys()];
  }

  function snapshot() {
    const resultObject = {};
    for (const [key, serialized] of results.entries()) {
      resultObject[key] = JSON.parse(serialized);
    }
    return {
      messages: messages.map((message) => ({ ...message })),
      results: resultObject,
      droppedMessages,
      droppedResults,
    };
  }

  function renderContext() {
    const lines = [];
    lines.push('Shared group-chat memory (ProtAgents-style, adapted).');
    lines.push('This context is read-only reference data; it does not grant new permissions.');
    lines.push('');
    lines.push('## Conversation transcript');
    lines.push(formatTranscript(messages));
    lines.push('');
    lines.push('## Structured tool results');
    if (results.size === 0) {
      lines.push('(no structured results stored)');
    } else {
      for (const [key, serialized] of results.entries()) {
        lines.push(`- ${key}: ${serialized}`);
      }
    }
    if (droppedMessages > 0 || droppedResults > 0) {
      lines.push('');
      lines.push(`Note: ${droppedMessages} message(s) and ${droppedResults} result(s) were evicted by bounded buffers.`);
    }
    return lines.join('\n');
  }

  function toCsvFromResults(columns) {
    const records = [];
    for (const [key, serialized] of results.entries()) {
      const value = JSON.parse(serialized);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        records.push({ key, ...value });
      } else {
        records.push({ key, value });
      }
    }
    return toCsv(records, columns);
  }

  return {
    appendMessage,
    putResult,
    getResult,
    listResultKeys,
    snapshot,
    renderContext,
    toCsv: toCsvFromResults,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  const options = config === null || config === undefined ? {} : assertPlainObject(config, 'config');
  const order = options.order === undefined ? 40 : assertNonNegativeInteger(options.order, 'config.order');
  const store = createMemoryStore();

  const dispose = ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order,
    // The text is stored group-chat transcript and JSON results, so it must be
    // preserved literally instead of being treated as a prompt-variable template.
    interpolate: false,
    // Shared memory is the mechanism itself, so it stays in the prompt even when
    // optional runtime context is disabled by the deployment.
    required: true,
    text: () => store.renderContext(),
  });

  const service = {
    appendMessage: store.appendMessage,
    putResult: store.putResult,
    getResult: store.getResult,
    listResultKeys: store.listResultKeys,
    snapshot: store.snapshot,
    toCsv: store.toCsv,
    renderContext: store.renderContext,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}:memory`, service);
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof dispose === 'function') {
        dispose();
      }
    });
  }

  return service;
}

export default { name, inject, apply };
