// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'deeprare-memory-bank';
export const inject = ['systemPrompt'];

const PREFIX = 'deeprare-memory-bank';
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_SUMMARY_CHARS = 4000;
const VALID_KINDS = new Set(['evidence', 'case', 'tool', 'genotype', 'diagnosis']);
const KIND_PRIORITY = { diagnosis: 5, genotype: 4, tool: 3, case: 2, evidence: 1 };

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

/**
 * Deterministic dedupe key for a memory entry.
 * Key = kind + ':' + sha256(source + '\u0000' + normalized content)
 */
export function entryKey(entry) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError('entry must be an object');
  }
  const kind = entry.kind;
  if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) {
    throw new TypeError('entry.kind must be one of ' + [...VALID_KINDS].join(', '));
  }
  const source = normalizeText(entry.source);
  const content = normalizeText(entry.content);
  if (content.length === 0) {
    throw new TypeError('entry.content must be a non-empty string');
  }
  const hash = createHash('sha256').update(source + '\u0000' + content, 'utf8').digest('hex');
  return kind + ':' + hash;
}

/**
 * Pure memory bank model. No I/O, no timers.
 */
export function createMemoryBank(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : DEFAULT_MAX_ENTRIES;
  const maxSummaryChars = Number.isInteger(options.maxSummaryChars) && options.maxSummaryChars > 0
    ? options.maxSummaryChars
    : DEFAULT_MAX_SUMMARY_CHARS;

  const entries = new Map();
  let seq = 0;
  let dropped = 0;

  function evictIfNeeded() {
    while (entries.size > maxEntries) {
      let victimKey = null;
      let victimRank = Infinity;
      for (const [key, rec] of entries) {
        const rank = (KIND_PRIORITY[rec.kind] || 0) * 1e9 + rec.seq;
        if (rank < victimRank) {
          victimRank = rank;
          victimKey = key;
        }
      }
      if (victimKey === null) break;
      entries.delete(victimKey);
      dropped += 1;
    }
  }

  return {
    get size() {
      return entries.size;
    },
    get droppedCount() {
      return dropped;
    },
    get maxEntries() {
      return maxEntries;
    },
    has(entry) {
      return entries.has(entryKey(entry));
    },
    /**
     * Append an entry. Returns {added:boolean, key:string, reason?:string}.
     * Duplicate keys are skipped (this is the "check memory before retrieving" primitive).
     */
    add(entry) {
      const key = entryKey(entry);
      if (entries.has(key)) {
        return { added: false, key, reason: 'duplicate' };
      }
      seq += 1;
      entries.set(key, {
        key,
        kind: entry.kind,
        source: normalizeText(entry.source),
        content: normalizeText(entry.content),
        meta: entry.meta && typeof entry.meta === 'object' ? { ...entry.meta } : undefined,
        seq,
      });
      evictIfNeeded();
      return { added: true, key };
    },
    /**
     * Filter a candidate list of entries, returning only those not already recorded.
     */
    filterNew(candidates) {
      if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
      const fresh = [];
      const skipped = [];
      for (const candidate of candidates) {
        const key = entryKey(candidate);
        if (entries.has(key)) skipped.push(key);
        else fresh.push(candidate);
      }
      return { fresh, skipped };
    },
    list() {
      return [...entries.values()].sort((a, b) => a.seq - b.seq).map((r) => ({ ...r }));
    },
    clear() {
      entries.clear();
      seq = 0;
      dropped = 0;
    },
    /**
     * Deterministic compact summary for prompt injection.
     */
    summarize() {
      const ordered = [...entries.values()].sort((a, b) => a.seq - b.seq);
      if (ordered.length === 0) return '';
      const lines = [];
      let used = 0;
      for (const rec of ordered) {
        const line = '- [' + rec.kind + '] ' + (rec.source ? rec.source + ': ' : '') + rec.content;
        if (used + line.length + 1 > maxSummaryChars) break;
        lines.push(line);
        used += line.length + 1;
      }
      return lines.join('\n');
    },
  };
}

/**
 * Build a prompt section text from a bank snapshot.
 */
export function renderMemorySection(bank) {
  if (!bank || typeof bank.summarize !== 'function') {
    throw new TypeError('bank must be a memory bank');
  }
  const body = bank.summarize();
  if (!body) {
    return 'Memory bank is empty. No prior evidence has been recorded for this session.';
  }
  return 'Recorded evidence (do not re-retrieve items already listed here):\n' + body;
}

/**
 * Resolve the owning session from a real host assembly context.
 * The runtime assembles with `{ agent, scope: agent }` (see `assembleContextFor`),
 * so the session lives on the agent/scope — not on the assembly context itself.
 */
function resolveSession(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return undefined;
  for (const owner of [assembleContext.agent, assembleContext.scope]) {
    if (owner && owner.session && owner.session.id) return owner.session;
  }
  if (assembleContext.session && assembleContext.session.id) return assembleContext.session;
  return undefined;
}

export function apply(ctx, config = {}) {
  const maxEntries = Number.isInteger(config.maxEntries) && config.maxEntries > 0
    ? config.maxEntries
    : DEFAULT_MAX_ENTRIES;
  const maxSummaryChars = Number.isInteger(config.maxSummaryChars) && config.maxSummaryChars > 0
    ? config.maxSummaryChars
    : DEFAULT_MAX_SUMMARY_CHARS;

  const banks = new Map();

  function bankFor(session) {
    const id = session && session.id ? String(session.id) : '__default__';
    let bank = banks.get(id);
    if (!bank) {
      bank = createMemoryBank({ maxEntries, maxSummaryChars });
      banks.set(id, bank);
    }
    return bank;
  }

  ctx.systemPrompt.section({
    name: PREFIX + ':bank',
    order: 40,
    text: (assembleContext) => renderMemorySection(bankFor(resolveSession(assembleContext))),
  });

  const service = {
    forSession(session) {
      return bankFor(session);
    },
    add(session, entry) {
      return bankFor(session).add(entry);
    },
    has(session, entry) {
      return bankFor(session).has(entry);
    },
    filterNew(session, candidates) {
      return bankFor(session).filterNew(candidates);
    },
    list(session) {
      return bankFor(session).list();
    },
    clear(session) {
      bankFor(session).clear();
    },
    render(session) {
      return renderMemorySection(bankFor(session));
    },
  };

  ctx.provide(PREFIX, service);
  return service;
}