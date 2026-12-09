// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'medgraph-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'medgraphMemory';
const PROFILE_BUDGET = 1600;
const TOP_UNITS = 8;
const MAX_CAUSAL = 4;
const MAX_WINDOW_RECORDS = 12;
const MAX_WINDOW_STATES = 4;
const MAX_SOURCE_WINDOWS = 3;
// Admission floor for the dense channel. A unit that BM25 cannot match at all may
// still be evidence when its character-bigram Dice similarity to the question is at
// least this high. Without a floor, fusion would admit every stored chain for every
// question (RRF ranks even all-zero documents), which is not what a retrieval step
// over a patient record should return.
const MIN_DENSE_SIMILARITY = 0.25;
const CHAINED_TYPES = new Set(['medication_status', 'condition', 'lab_result', 'vital']);
const VALIDITY_TYPES = new Set(['medication_status', 'condition']);
const FACT_TYPES = new Set([
  'medication_status',
  'condition',
  'lab_result',
  'vital',
  'symptom',
  'safety',
  'preference',
  'event',
]);
const SAFETY_KINDS = new Set(['allergy', 'contraindication', 'interaction', 'surgical_history']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertDate(value, label) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new TypeError(`${label} must be a YYYY-MM-DD string`);
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new RangeError(`${label} is not a real calendar date: ${value}`);
  }
  return value;
}

function dateKey(value) {
  return typeof value === 'string' && DATE_RE.test(value) ? value : null;
}

function compareDates(a, b) {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

function normalizeEntity(entity) {
  if (entity === null || entity === undefined) return null;
  if (typeof entity !== 'string') throw new TypeError('entity must be a string or null');
  const trimmed = entity.trim().toLowerCase();
  return trimmed.length === 0 ? null : trimmed;
}

function normalizeSubject(subject) {
  if (typeof subject !== 'string' || subject.trim().length === 0) {
    throw new TypeError('subject must be a non-empty string');
  }
  return subject.trim().toLowerCase();
}

function stripDates(text) {
  return String(text).replace(/\d{4}-\d{2}-\d{2}/g, ' ');
}

function arabicNumerals(text) {
  const found = stripDates(text).match(/\d+(?:\.\d+)?/g);
  return found ? found.map((n) => n.replace(/^0+(?=\d)/, '')) : [];
}

function numeralsCovered(candidate, tail) {
  const tailSet = new Set(arabicNumerals(tail));
  return arabicNumerals(candidate).every((n) => tailSet.has(n));
}

function tokenize(text) {
  const out = [];
  const lower = String(text).toLowerCase();
  const latin = lower.match(/[a-z0-9]+(?:\.[0-9]+)?/g);
  if (latin) out.push(...latin);
  const cjk = lower.match(/[\u3400-\u4dbf\u4e00-\u9fff]+/g);
  if (cjk) {
    for (const run of cjk) {
      const chars = Array.from(run);
      if (chars.length === 1) {
        out.push(chars[0]);
        continue;
      }
      for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out;
}

function bigrams(text) {
  const chars = Array.from(String(text).toLowerCase().replace(/\s+/g, ''));
  const out = new Set();
  if (chars.length === 1) out.add(chars[0]);
  for (let i = 0; i < chars.length - 1; i += 1) out.add(chars[i] + chars[i + 1]);
  return out;
}

function diceSimilarity(a, b) {
  const setA = bigrams(a);
  const setB = bigrams(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const g of setA) if (setB.has(g)) shared += 1;
  return (2 * shared) / (setA.size + setB.size);
}

function bm25Scores(docs, query, k1 = 1.5, b = 0.75) {
  const tokenized = docs.map((d) => tokenize(d));
  const qTokens = Array.from(new Set(tokenize(query)));
  const n = tokenized.length;
  const avgLen = n === 0 ? 0 : tokenized.reduce((s, t) => s + t.length, 0) / n;
  const df = new Map();
  for (const tokens of tokenized) {
    for (const t of new Set(tokens)) df.set(t, (df.get(t) || 0) + 1);
  }
  return tokenized.map((tokens) => {
    if (tokens.length === 0 || qTokens.length === 0) return 0;
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const q of qTokens) {
      const f = tf.get(q) || 0;
      if (f === 0) continue;
      const dfq = df.get(q) || 0;
      const idf = Math.log(1 + (n - dfq + 0.5) / (dfq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * tokens.length) / (avgLen || 1))));
    }
    return score;
  });
}

function rankIndices(scores) {
  return scores
    .map((score, index) => ({ score, index }))
    .filter((x) => x.score > 0)
    .sort((x, y) => (y.score - x.score) || (x.index - y.index))
    .map((x) => x.index);
}

function reciprocalRankFusion(rankings, k = 60) {
  const fused = new Map();
  for (const ranking of rankings) {
    ranking.forEach((key, position) => {
      fused.set(key, (fused.get(key) || 0) + 1 / (k + position + 1));
    });
  }
  return Array.from(fused.entries())
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key]) => key);
}

function extractQuestionDate(question) {
  const match = String(question).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  try {
    return assertDate(match[0], 'question date');
  } catch {
    return null;
  }
}

function extractYear(question) {
  const match = String(question).match(/(?:^|[^\d])((?:19|20)\d{2})(?:[^\d]|$)/);
  return match ? Number(match[1]) : null;
}

function normalizeFact(raw, sessionDate, sessionId, index) {
  if (!isPlainObject(raw)) throw new TypeError(`fact ${index} must be an object`);
  const type = raw.type;
  if (!FACT_TYPES.has(type)) throw new TypeError(`fact ${index} has unsupported type: ${String(type)}`);
  const subject = normalizeSubject(raw.subject);
  const entity = normalizeEntity(raw.entity);
  const content = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (content.length === 0) throw new TypeError(`fact ${index} requires non-empty content`);
  const eventDate = raw.date === null || raw.date === undefined ? sessionDate : assertDate(raw.date, `fact ${index} date`);
  const status = typeof raw.status === 'string' && raw.status.trim().length > 0 ? raw.status.trim() : null;
  const safetyKind = typeof raw.safetyKind === 'string' && raw.safetyKind.trim().length > 0 ? raw.safetyKind.trim() : null;
  if (type === 'safety' && safetyKind !== null && !SAFETY_KINDS.has(safetyKind)) {
    throw new TypeError(`fact ${index} has unsupported safetyKind: ${safetyKind}`);
  }
  const turn = Number.isInteger(raw.turn) && raw.turn > 0 ? raw.turn : null;
  const causes = Array.isArray(raw.causes)
    ? raw.causes.filter((c) => Number.isInteger(c) && c >= 0 && c < (raw.__siblingCount ?? Number.MAX_SAFE_INTEGER))
    : [];
  return {
    id: `${sessionId}#${index}`,
    type,
    subject,
    entity,
    content,
    value: raw.value === undefined ? null : raw.value,
    unit: raw.unit === undefined ? null : raw.unit,
    status,
    safetyKind,
    eventDate,
    sessionDate,
    sessionId,
    turn,
    causes,
    validityStart: eventDate,
    validityEnd: null,
    supersedes: null,
    supersededBy: null,
    lastMentioned: eventDate,
    mentionCount: 1,
    sourceText: typeof raw.sourceText === 'string' ? raw.sourceText : null,
  };
}

function chainKey(fact) {
  return `${fact.subject}\u0000${fact.entity === null ? '' : fact.entity}\u0000${fact.type}`;
}

function isRepeatedMention(fact, tail) {
  if (fact.status !== tail.status) return false;
  return numeralsCovered(fact.content, tail.content);
}

function createMemoryStore() {
  const sessions = new Map();
  const facts = new Map();
  const chains = new Map();
  const order = [];
  let latestSessionDate = null;

  function addSession(session) {
    if (!isPlainObject(session)) throw new TypeError('session must be an object');
    const sessionId = session.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('session.sessionId must be a non-empty string');
    }
    if (sessions.has(sessionId)) throw new Error(`session already recorded: ${sessionId}`);
    const sessionDate = assertDate(session.date, 'session.date');
    const rawFacts = session.facts === undefined ? [] : session.facts;
    if (!Array.isArray(rawFacts)) throw new TypeError('session.facts must be an array');
    const normalized = rawFacts.map((raw, index) => {
      const withCount = isPlainObject(raw) ? { ...raw, __siblingCount: rawFacts.length } : raw;
      return normalizeFact(withCount, sessionDate, sessionId, index);
    });
    sessions.set(sessionId, {
      sessionId,
      date: sessionDate,
      subject: typeof session.subject === 'string' ? session.subject : 'patient',
      turns: Array.isArray(session.turns) ? session.turns.map((t) => String(t)) : [],
    });
    if (latestSessionDate === null || sessionDate > latestSessionDate) latestSessionDate = sessionDate;
    const added = [];
    for (const fact of normalized) {
      const key = chainKey(fact);
      const chain = chains.get(key);
      if (CHAINED_TYPES.has(fact.type) && chain && chain.length > 0) {
        const tail = facts.get(chain[chain.length - 1]);
        if (isRepeatedMention(fact, tail)) {
          tail.lastMentioned = fact.eventDate > tail.lastMentioned ? fact.eventDate : tail.lastMentioned;
          tail.mentionCount += 1;
          continue;
        }
        fact.supersedes = tail.id;
        tail.supersededBy = fact.id;
        if (VALIDITY_TYPES.has(fact.type)) {
          tail.validityEnd = fact.eventDate;
        }
        chain.push(fact.id);
      } else if (CHAINED_TYPES.has(fact.type)) {
        chains.set(key, [fact.id]);
      }
      facts.set(fact.id, fact);
      order.push(fact.id);
      added.push(fact.id);
    }
    return { sessionId, added };
  }

  function patientFacts() {
    return order.map((id) => facts.get(id)).filter((f) => f.subject === 'patient');
  }

  function patientChains() {
    const units = [];
    const chained = new Set();
    for (const [key, ids] of chains) {
      const head = facts.get(ids[0]);
      if (head.subject !== 'patient') continue;
      units.push({ kind: 'chain', key, ids: ids.slice() });
      for (const id of ids) chained.add(id);
    }
    for (const id of order) {
      if (chained.has(id)) continue;
      const fact = facts.get(id);
      if (fact.subject !== 'patient') continue;
      units.push({ kind: 'fact', key: id, ids: [id] });
    }
    return units;
  }

  function unitText(unit) {
    return unit.ids
      .map((id) => {
        const f = facts.get(id);
        return `${f.entity === null ? '' : f.entity} ${f.content} ${f.status === null ? '' : f.status}`;
      })
      .join(' \n ');
  }

  function anchorFor(unit, questionDate) {
    const records = unit.ids.map((id) => facts.get(id));
    const type = records[0].type;
    if (type === 'lab_result' || type === 'vital') {
      const eligible = records.filter((r) => questionDate === null || r.eventDate <= questionDate);
      const pool = eligible.length > 0 ? eligible : records;
      return pool.reduce((best, r) => (compareDates(r.eventDate, best.eventDate) > 0 ? r : best), pool[0]);
    }
    if (questionDate === null) return records[records.length - 1];
    const covering = records.filter((r) => {
      const startOk = r.validityStart === null || r.validityStart <= questionDate;
      const endOk = r.validityEnd === null || questionDate < r.validityEnd;
      return startOk && endOk;
    });
    if (covering.length > 0) return covering[covering.length - 1];
    const earlier = records.filter((r) => r.eventDate <= questionDate);
    if (earlier.length > 0) return earlier[earlier.length - 1];
    return records[0];
  }

  function retrieve(question, options = {}) {
    if (typeof question !== 'string' || question.trim().length === 0) {
      throw new TypeError('question must be a non-empty string');
    }
    const questionDate = options.questionDate === undefined ? extractQuestionDate(question) : options.questionDate;
    if (questionDate !== null) assertDate(questionDate, 'questionDate');
    const units = patientChains();
    const texts = units.map(unitText);
    const lexical = bm25Scores(texts, question);
    const denseScores = texts.map((t) => diceSimilarity(t, question));
    // Both rankers index the same admission pool, and rankings carry unit keys (not
    // array positions), so fusion keys stay aligned with the units they denote.
    const pool = units
      .map((unit, index) => ({ unit, lexical: lexical[index], dense: denseScores[index] }))
      .filter((entry) => entry.lexical > 0 || entry.dense >= MIN_DENSE_SIMILARITY);
    const lexicalRanking = rankIndices(pool.map((entry) => entry.lexical)).map((index) => pool[index].unit.key);
    const denseRanking = rankIndices(pool.map((entry) => entry.dense)).map((index) => pool[index].unit.key);
    const fused = reciprocalRankFusion([lexicalRanking, denseRanking]);
    const byKey = new Map(pool.map((entry) => [entry.unit.key, entry.unit]));
    const selected = fused
      .slice(0, TOP_UNITS)
      .map((key) => byKey.get(key))
      .filter((unit) => unit !== undefined);
    const evidence = [];
    const matchedIds = [];
    for (const unit of selected) {
      const records = unit.ids.map((id) => facts.get(id));
      const matched = records.reduce((best, r) => {
        const score = diceSimilarity(`${r.entity === null ? '' : r.entity} ${r.content}`, question);
        return score > best.score ? { score, fact: r } : best;
      }, { score: -1, fact: records[records.length - 1] }).fact;
      const anchor = anchorFor(unit, questionDate);
      const relation = anchor.supersedes === null ? null : facts.get(anchor.supersedes);
      matchedIds.push(matched.id);
      evidence.push({ unit: unit.key, matched, anchor, relation });
    }
    const causal = [];
    const seen = new Set(matchedIds);
    for (const id of matchedIds) {
      const fact = facts.get(id);
      for (const causeIndex of fact.causes) {
        const causeId = `${fact.sessionId}#${causeIndex}`;
        if (seen.has(causeId) || !facts.has(causeId)) continue;
        const cause = facts.get(causeId);
        if (cause.subject !== 'patient') continue;
        seen.add(causeId);
        causal.push(cause);
        if (causal.length >= MAX_CAUSAL) break;
      }
      if (causal.length >= MAX_CAUSAL) break;
    }
    // Date channel: the paper adds "the records of that day" when the question names a
    // date, and a bare year activates the channel for that year. A full date therefore
    // narrows the window to that single day instead of leaking the whole year's later
    // records into a question about an earlier time.
    const windowDay = questionDate;
    const year = windowDay === null ? extractYear(question) : null;
    const windowStart = windowDay !== null ? windowDay : year === null ? null : `${year}-01-01`;
    const windowEnd = windowDay !== null ? windowDay : year === null ? null : `${year}-12-31`;
    const window = [];
    const windowStates = [];
    if (windowStart !== null) {
      const start = windowStart;
      const end = windowEnd;
      for (const id of order) {
        const fact = facts.get(id);
        if (fact.subject !== 'patient') continue;
        if (fact.eventDate >= start && fact.eventDate <= end && window.length < MAX_WINDOW_RECORDS) {
          window.push(fact);
        }
      }
      for (const unit of units) {
        if (windowStates.length >= MAX_WINDOW_STATES) break;
        const records = unit.ids.map((id) => facts.get(id));
        if (!VALIDITY_TYPES.has(records[0].type)) continue;
        const inForce = records.filter((r) => {
          const startOk = r.validityStart === null || r.validityStart <= start;
          const endOk = r.validityEnd === null || start < r.validityEnd;
          return startOk && endOk;
        });
        if (inForce.length > 0) windowStates.push(inForce[inForce.length - 1]);
      }
    }
    // Source windows follow the evidence records themselves: the matched mention,
    // the state that governs the question date, and the state it superseded. A
    // question about an earlier date is often matched on the later record, so
    // matched-only windows can miss the turn that introduced the governing value.
    const sourceWindows = [];
    const windowSeen = new Set();
    const windowIds = [];
    for (const item of evidence) {
      for (const fact of [item.matched, item.anchor, item.relation]) {
        if (fact === null || fact === undefined || windowSeen.has(fact.id)) continue;
        windowSeen.add(fact.id);
        windowIds.push(fact.id);
      }
    }
    for (const id of windowIds) {
      if (sourceWindows.length >= MAX_SOURCE_WINDOWS) break;
      const fact = facts.get(id);
      const session = sessions.get(fact.sessionId);
      if (!session) continue;
      const turnIndex = fact.turn === null ? 0 : fact.turn - 1;
      const text = session.turns[turnIndex] ?? session.turns[0] ?? null;
      if (text !== null) sourceWindows.push({ factId: fact.id, sessionId: fact.sessionId, text });
    }
    return {
      questionDate,
      evidence,
      causal,
      window,
      windowStates,
      sourceWindows,
      profile: renderProfile(),
    };
  }

  function renderProfile() {
    const safety = order.map((id) => facts.get(id)).filter((f) => f.subject === 'patient' && f.type === 'safety');
    const safetyLines = safety.map((f) => `- [${f.safetyKind ?? 'safety'}] ${f.content} (${f.eventDate})`);
    const medTails = [];
    const stopped = [];
    const conditions = [];
    const preferences = [];
    for (const [key, ids] of chains) {
      const tail = facts.get(ids[ids.length - 1]);
      if (tail.subject !== 'patient') continue;
      if (tail.type === 'medication_status') {
        const line = `- ${tail.entity ?? 'medication'}: ${tail.status ?? 'unknown'} — ${tail.content} (${tail.eventDate})`;
        if (tail.status === 'stopped') stopped.push(line);
        else medTails.push(line);
      } else if (tail.type === 'condition') {
        conditions.push(`- ${tail.entity ?? 'condition'}: ${tail.status ?? 'unknown'} — ${tail.content} (${tail.eventDate})`);
      }
      void key;
    }
    for (const id of order) {
      const fact = facts.get(id);
      if (fact.subject === 'patient' && fact.type === 'preference') {
        preferences.push(`- ${fact.content} (${fact.eventDate})`);
      }
    }
    const header = `Memory cutoff: ${latestSessionDate ?? 'none'}`;
    const safetyBlock = ['Safety (never trimmed):', ...(safetyLines.length > 0 ? safetyLines : ['- none recorded'])];
    const safetyText = safetyBlock.join('\n');
    const budget = Math.max(0, PROFILE_BUDGET - header.length - safetyText.length - 2);
    const body = [];
    let used = 0;
    const push = (line) => {
      if (used + line.length + 1 > budget) return false;
      body.push(line);
      used += line.length + 1;
      return true;
    };
    if (conditions.length > 0) {
      push('Conditions:');
      for (const line of conditions) if (!push(line)) break;
    }
    if (medTails.length > 0) {
      push('Current medications:');
      for (const line of medTails) if (!push(line)) break;
    }
    if (stopped.length > 0) {
      push('Stopped medications:');
      for (const line of stopped) if (!push(line)) break;
    }
    if (preferences.length > 0) {
      push('Preferences:');
      for (const line of preferences) if (!push(line)) break;
    }
    return [header, safetyText, ...body].join('\n');
  }

  function renderEvidence(result) {
    const lines = [];
    for (const item of result.evidence) {
      const { matched, anchor, relation } = item;
      lines.push(`[matched] (${matched.eventDate}) ${matched.content}${matched.status ? ` [${matched.status}]` : ''}`);
      // The anchor is always shown: it is the record the answer must be based on when
      // the question names a date, and it may be the matched record itself.
      const anchorNote = anchor.id === matched.id ? ' (same record as matched)' : '';
      lines.push(`[anchor] (${anchor.eventDate}) ${anchor.content}${anchor.status ? ` [${anchor.status}]` : ''}${anchorNote}`);
      if (relation) lines.push(`[superseded] (${relation.eventDate}) ${relation.content}`);
    }
    for (const fact of result.causal) lines.push(`[causal] (${fact.eventDate}) ${fact.content}`);
    for (const fact of result.window) lines.push(`[date-window] (${fact.eventDate}) ${fact.content}`);
    for (const fact of result.windowStates) lines.push(`[in-force] (${fact.eventDate}) ${fact.content}`);
    for (const win of result.sourceWindows) lines.push(`[source ${win.sessionId}] ${win.text}`);
    return lines.join('\n');
  }

  return {
    addSession,
    retrieve,
    renderProfile,
    renderEvidence,
    getFact: (id) => facts.get(id) ?? null,
    listFacts: () => order.map((id) => facts.get(id)),
    listChains: () => Array.from(chains.entries()).map(([key, ids]) => ({ key, ids: ids.slice() })),
    latestSessionDate: () => latestSessionDate,
  };
}

export function createMedGraphMemory() {
  return createMemoryStore();
}

/**
 * Service surface registered as PREFIX. Kept free of host objects so it can be
 * exercised directly; apply() supplies the prompt providers around it.
 */
export function createMemoryService(store) {
  let pendingQuestion = null;
  const service = {
    addSession: (session) => store.addSession(session),
    retrieve: (question, options) => store.retrieve(question, options),
    profile: () => store.renderProfile(),
    evidence: () => (pendingQuestion === null ? '' : store.renderEvidence(store.retrieve(pendingQuestion))),
    facts: () => store.listFacts(),
    chains: () => store.listChains(),
    latestSessionDate: () => store.latestSessionDate(),
    pendingQuestion: () => pendingQuestion,
    setQuestion: (question) => {
      if (question !== null && (typeof question !== 'string' || question.trim().length === 0)) {
        throw new TypeError('question must be a non-empty string or null');
      }
      pendingQuestion = question;
    },
  };
  return service;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const store = createMedGraphMemory();
  const service = createMemoryService(store);
  const sectionName = `${PREFIX}:profile`;
  const contextName = `${PREFIX}:evidence`;

  if (typeof ctx.provide === 'function') ctx.provide(PREFIX, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: sectionName,
      order: 40,
      text: () => store.renderProfile(),
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: contextName,
      order: 41,
      text: () => service.evidence(),
    });
  }

  return service;
}

export const __internal = {
  tokenize,
  bigrams,
  diceSimilarity,
  bm25Scores,
  reciprocalRankFusion,
  arabicNumerals,
  numeralsCovered,
  extractQuestionDate,
  extractYear,
  normalizeEntity,
  normalizeSubject,
  assertDate,
  PROFILE_BUDGET,
  TOP_UNITS,
  MAX_CAUSAL,
  MAX_WINDOW_RECORDS,
  MAX_WINDOW_STATES,
  MAX_SOURCE_WINDOWS,
  MIN_DENSE_SIMILARITY,
};
