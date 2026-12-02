// LOCKED: false
// LOCKED: false
// MedGraph-style two-stage orchestration extension service.
//
// Stage 1: ingestSession({sessionId, date, dialogue, facts}) folds one dialogue
// session into deterministic per-(subject, entity, type) chains.
// Stage 2: answerQuestion({question, askedAt?, subject?}) ranks only the
// requested subject's retrieval units, reads each chain at the asked time and
// renders a memory slot that can be pasted into an answer prompt.
//
// The service is a pure extension: it never touches ctx.agents, never replaces
// the native AgentFactory or the Agent loop, calls no model and uses no
// network. It only depends on Node.js builtins (none are required) so the
// generated install can import it.

const PREFIX = 'medgraph-pipeline';
const SERVICE_NAME = 'medgraphPipeline';
const CHAINED = new Set(['medication', 'condition', 'lab', 'vital']);
const SAFETY = 'safety';
const MAX_UNITS = 8;
const MAX_CAUSAL = 4;
const MAX_WINDOW_RECORDS = 12;
const MAX_WINDOW_STATES = 4;
const PROFILE_BUDGET = 1600;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

function norm(s) {
  return String(s == null ? '' : s).trim().toLowerCase();
}

function tokenize(text) {
  const out = [];
  const s = norm(text);
  const re = /[a-z0-9]+|[\u4e00-\u9fff]/g;
  let m;
  while ((m = re.exec(s)) !== null) out.push(m[0]);
  return out;
}

function bigrams(text) {
  const s = norm(text).replace(/\s+/g, '');
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  if (s.length === 1) set.add(s);
  return set;
}

function bigramOverlap(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / Math.max(A.size, B.size);
}

function numerals(text) {
  const m = String(text == null ? '' : text).match(/\d+(?:\.\d+)?/g);
  return m ? m.slice().sort().join(',') : '';
}

function stripDates(text) {
  return String(text == null ? '' : text).replace(/\d{4}-\d{2}-\d{2}/g, ' ');
}

function isDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function cmpDate(a, b) {
  if (a === b) return 0;
  if (!isDate(a)) return -1;
  if (!isDate(b)) return 1;
  return a < b ? -1 : 1;
}

function assertFact(fact, index) {
  const where = index == null ? 'fact' : 'fact[' + index + ']';
  if (!fact || typeof fact !== 'object') throw new TypeError(where + ' must be an object');
  if (typeof fact.type !== 'string' || fact.type.length === 0) throw new TypeError(where + '.type required');
  if (typeof fact.subject !== 'string' || fact.subject.length === 0) throw new TypeError(where + '.subject required');
  if (typeof fact.content !== 'string' || fact.content.length === 0) throw new TypeError(where + '.content required');
  if (fact.date != null && !isDate(fact.date)) throw new TypeError(where + '.date must be YYYY-MM-DD or null');
}

function chainKey(fact) {
  return [norm(fact.entity), norm(fact.subject), norm(fact.type)].join('\u0000');
}

function isRepeatedMention(tail, fact) {
  if (norm(tail.status) !== norm(fact.status)) return false;
  return numerals(stripDates(tail.content)) === numerals(stripDates(fact.content));
}

function createStore() {
  return { chains: new Map(), singles: [], safety: [], sessionFacts: new Map(), seq: 0 };
}

// Normalize a session's facts once so that causal indices can be resolved
// inside the session that declared them (the paper defines `causes` as indices
// into that session's own output facts, never into a global subject order).
function prepareFacts(session) {
  const facts = Array.isArray(session.facts) ? session.facts : [];
  const sessionDate = isDate(session.date) ? session.date : null;
  const prepared = [];
  for (let i = 0; i < facts.length; i += 1) {
    const raw = facts[i];
    assertFact(raw, i);
    prepared.push({
      type: norm(raw.type),
      subject: norm(raw.subject),
      entity: raw.entity == null ? null : norm(raw.entity),
      content: raw.content,
      value: raw.value == null ? null : raw.value,
      unit: raw.unit == null ? null : raw.unit,
      status: raw.status == null ? null : norm(raw.status),
      date: isDate(raw.date) ? raw.date : sessionDate,
      safetyKind: raw.safetyKind == null ? null : norm(raw.safetyKind),
      causes: Array.isArray(raw.causes) ? raw.causes.slice() : [],
      sessionId: session.sessionId,
      sessionIndex: i,
      seq: -1,
      mentionCount: 1,
      lastMentioned: sessionDate,
      supersedes: null,
      supersededBy: null,
      validUntil: null,
    });
  }
  return { prepared, sessionDate };
}

function ingest(store, session) {
  if (!session || typeof session !== 'object') throw new TypeError('session must be an object');
  if (typeof session.sessionId !== 'string' || session.sessionId.length === 0) {
    throw new TypeError('session.sessionId required');
  }
  if (session.date != null && !isDate(session.date)) throw new TypeError('session.date must be YYYY-MM-DD');
  const { prepared, sessionDate } = prepareFacts(session);
  // Causal indices point into this session's output facts, including records
  // that later turn out to be repeated mentions.
  store.sessionFacts.set(session.sessionId, prepared);
  const added = [];
  for (const fact of prepared) {
    fact.seq = store.seq;
    store.seq += 1;
    if (fact.type === SAFETY) {
      store.safety.push(fact);
      added.push(fact);
      continue;
    }
    if (!CHAINED.has(fact.type) || fact.entity == null) {
      store.singles.push(fact);
      added.push(fact);
      continue;
    }
    const key = chainKey(fact);
    let chain = store.chains.get(key);
    if (!chain) {
      chain = [];
      store.chains.set(key, chain);
    }
    const tail = chain.length ? chain[chain.length - 1] : null;
    if (tail && isRepeatedMention(tail, fact)) {
      // Repeated mention: only bookkeeping changes, no new chain record.
      tail.mentionCount += 1;
      tail.lastMentioned = sessionDate || tail.lastMentioned;
      continue;
    }
    if (tail && (fact.type === 'medication' || fact.type === 'condition')) {
      fact.supersedes = tail.seq;
      tail.supersededBy = fact.seq;
      // Validity ends at the new record's event date (session date if absent).
      tail.validUntil = fact.date || sessionDate || null;
    }
    chain.push(fact);
    added.push(fact);
  }
  return added;
}

function allFacts(store) {
  const out = [];
  for (const chain of store.chains.values()) for (const f of chain) out.push(f);
  for (const f of store.singles) out.push(f);
  for (const f of store.safety) out.push(f);
  return out;
}

function subjectFacts(store, subject) {
  const s = norm(subject);
  return allFacts(store).filter((f) => f.subject === s);
}

function bm25Scores(docs, query) {
  const qTokens = tokenize(query);
  const docTokens = docs.map((d) => tokenize(d.text));
  const N = docs.length;
  const avgdl = docTokens.reduce((a, t) => a + t.length, 0) / (N || 1);
  const df = new Map();
  for (const toks of docTokens) {
    for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
  }
  return docTokens.map((toks) => {
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const q of qTokens) {
      const f = tf.get(q) || 0;
      if (f === 0) continue;
      const n = df.get(q) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (toks.length / (avgdl || 1)))));
    }
    return score;
  });
}

function denseScores(docs, query) {
  return docs.map((d) => bigramOverlap(query, d.text));
}

function rankOrder(scores) {
  return scores
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (b.s - a.s) || (a.i - b.i))
    .map((x) => x.i);
}

function rrf(orders, k = RRF_K) {
  const acc = new Map();
  for (const order of orders) {
    order.forEach((idx, rank) => {
      acc.set(idx, (acc.get(idx) || 0) + 1 / (k + rank + 1));
    });
  }
  return [...acc.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))
    .map(([idx]) => idx);
}

// Point-in-time read of one chain.
// medication/condition: the record whose stored validity interval covers the
// asked date (tail when no date is asked). lab/vital: the latest measurement by
// event date up to the asked date; every historical record is kept.
function anchorFor(chain, askedAt) {
  if (chain.length === 0) return null;
  const type = chain[0].type;
  if (type === 'lab' || type === 'vital') {
    const dated = chain.filter((f) => isDate(f.date));
    if (dated.length === 0) return chain[chain.length - 1];
    const byEventDate = dated.slice().sort((a, b) => cmpDate(a.date, b.date) || (a.seq - b.seq));
    if (!isDate(askedAt)) return byEventDate[byEventDate.length - 1];
    const upto = dated.filter((f) => cmpDate(f.date, askedAt) <= 0);
    if (upto.length === 0) return byEventDate[0];
    return upto.slice().sort((a, b) => cmpDate(a.date, b.date) || (a.seq - b.seq)).pop();
  }
  if (!isDate(askedAt)) return chain[chain.length - 1];
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const f = chain[i];
    if (!isDate(f.date)) continue;
    if (cmpDate(f.date, askedAt) <= 0 && (f.validUntil == null || cmpDate(askedAt, f.validUntil) < 0)) return f;
  }
  return chain[0];
}

function renderFact(f, marks) {
  const parts = [];
  parts.push(f.date ? `(${f.date})` : '(no date)');
  parts.push(`${f.type}${f.entity ? ':' + f.entity : ''}`);
  if (f.status) parts.push(`[${f.status}]`);
  parts.push(f.content);
  if (marks && marks.length) parts.push(`<${marks.join(',')}>`);
  return parts.join(' ');
}

function renderProfile(store, subject, cutoff) {
  const s = norm(subject);
  const safety = store.safety.filter((f) => f.subject === s);
  const lines = [];
  lines.push(`memory cutoff: ${cutoff || 'unknown'}`);
  lines.push('safety (never truncated):');
  for (const f of safety) {
    lines.push(`- ${f.date ? f.date + ' ' : ''}${f.safetyKind ? '[' + f.safetyKind + '] ' : ''}${f.entity ? f.entity + ': ' : ''}${f.content}`);
  }
  const meds = [];
  const stopped = [];
  const conds = [];
  for (const chain of store.chains.values()) {
    if (chain.length === 0) continue;
    const tail = chain[chain.length - 1];
    if (tail.subject !== s) continue;
    if (tail.type === 'medication') {
      if (tail.status === 'stopped') stopped.push(tail);
      else meds.push(tail);
    } else if (tail.type === 'condition') {
      conds.push(tail);
    }
  }
  const prefs = store.singles.filter((f) => f.subject === s && f.type === 'preference');
  const budgeted = [];
  budgeted.push('current medications:');
  for (const f of meds) budgeted.push(`- ${f.entity}: ${f.status || 'active'} ${f.content}`);
  budgeted.push('stopped medications:');
  for (const f of stopped) budgeted.push(`- ${f.entity}: ${f.status || 'stopped'} ${f.content}`);
  budgeted.push('conditions:');
  for (const f of conds) budgeted.push(`- ${f.entity}: ${f.status || ''} ${f.content}`);
  budgeted.push('preferences:');
  for (const f of prefs) budgeted.push(`- ${f.content}`);
  // Safety facts are rendered above the budget line and are never trimmed; only
  // the remaining profile sections compete for the ~1600 character budget.
  const safetyText = lines.join('\n');
  let rest = '';
  for (const line of budgeted) {
    if (safetyText.length + rest.length + line.length + 1 > PROFILE_BUDGET) break;
    rest += line + '\n';
  }
  return safetyText + '\n' + rest.trimEnd();
}

function retrieve(store, opts) {
  if (!opts || typeof opts !== 'object') throw new TypeError('question required');
  const question = typeof opts.question === 'string' ? opts.question.trim() : '';
  if (question.length === 0) throw new TypeError('question required');
  const subject = norm(opts.subject || 'patient');
  const askedAt = isDate(opts.askedAt) ? opts.askedAt : null;
  const facts = subjectFacts(store, subject);
  const units = [];
  const seenChain = new Set();
  for (const f of facts) {
    if (CHAINED.has(f.type) && f.entity != null) {
      const key = chainKey(f);
      if (seenChain.has(key)) continue;
      seenChain.add(key);
      const chain = store.chains.get(key) || [];
      units.push({ kind: 'chain', key, chain, text: chain.map((x) => `${x.entity} ${x.content} ${x.status || ''}`).join(' ') });
    } else {
      units.push({ kind: 'fact', fact: f, text: `${f.entity || ''} ${f.content} ${f.status || ''}` });
    }
  }
  const bm = bm25Scores(units, question);
  const dn = denseScores(units, question);
  const fused = rrf([rankOrder(bm), rankOrder(dn)]);
  const top = fused.slice(0, MAX_UNITS).map((i) => units[i]);
  const lines = [];
  const matchedFacts = [];
  for (const u of top) {
    if (u.kind === 'chain') {
      const anchor = anchorFor(u.chain, askedAt);
      const matched = u.chain[u.chain.length - 1];
      matchedFacts.push(matched);
      const marks = ['matched'];
      if (anchor && matched && anchor.seq === matched.seq) marks.push('current');
      lines.push(`[${u.chain[0].type} chain: ${u.chain[0].entity}] ${renderFact(matched, marks)}`);
      if (anchor && matched && anchor.seq !== matched.seq) {
        lines.push(`  state at ${askedAt || 'latest'}: ${renderFact(anchor, ['anchor'])}`);
      }
      if (anchor && anchor.supersedes != null) {
        const prev = u.chain.find((x) => x.seq === anchor.supersedes);
        if (prev) lines.push(`  replaced: ${renderFact(prev, ['superseded'])}`);
      }
    } else {
      matchedFacts.push(u.fact);
      lines.push(renderFact(u.fact, ['matched']));
    }
  }
  // Causal neighbours: indices into the matched fact's own session output, at
  // most four, restricted to the same subject.
  const causal = [];
  for (const f of matchedFacts) {
    if (causal.length >= MAX_CAUSAL) break;
    const local = store.sessionFacts.get(f.sessionId) || [];
    for (const idx of f.causes) {
      if (causal.length >= MAX_CAUSAL) break;
      if (!Number.isInteger(idx) || idx < 0 || idx >= local.length) continue;
      const target = local[idx];
      if (!target || target === f) continue;
      if (target.subject !== f.subject) continue;
      if (causal.includes(target)) continue;
      causal.push(target);
    }
  }
  for (const f of causal) lines.push(`causal: ${renderFact(f, ['causal'])}`);
  // Explicit full date in the question: records of exactly that day plus the
  // medication/condition states in force on that day (no year-only matching).
  const dateMatch = question.match(DATE_RE);
  if (dateMatch && isDate(dateMatch[1])) {
    const day = dateMatch[1];
    const window = facts.filter((f) => f.date === day).slice(0, MAX_WINDOW_RECORDS);
    for (const f of window) lines.push(`date-window: ${renderFact(f, ['window'])}`);
    const states = [];
    for (const chain of store.chains.values()) {
      if (states.length >= MAX_WINDOW_STATES) break;
      if (chain.length === 0) continue;
      const head = chain[0];
      if (head.subject !== subject) continue;
      if (head.type !== 'medication' && head.type !== 'condition') continue;
      const a = anchorFor(chain, day);
      if (!a || !isDate(a.date)) continue;
      if (cmpDate(a.date, day) <= 0 && (a.validUntil == null || cmpDate(day, a.validUntil) < 0)) states.push(a);
    }
    for (const f of states) lines.push(`in-force: ${renderFact(f, ['in-force'])}`);
  }
  const cutoff = facts.reduce((acc, f) => (f.date && (!acc || cmpDate(f.date, acc) > 0) ? f.date : acc), null);
  const profile = renderProfile(store, subject, cutoff);
  const evidence = lines.join('\n');
  return {
    subject,
    askedAt,
    units: top.length,
    evidence,
    profile,
    memorySlot: `[patient profile]\n${profile}\n\n[evidence]\n${evidence}`,
  };
}

function createPipeline() {
  const store = createStore();
  return {
    ingestSession(session) {
      return ingest(store, session).map((f) => ({
        seq: f.seq,
        type: f.type,
        subject: f.subject,
        entity: f.entity,
        date: f.date,
        status: f.status,
        supersedes: f.supersedes,
      }));
    },
    answerQuestion(opts) {
      return retrieve(store, opts);
    },
    snapshot() {
      return {
        chains: [...store.chains.entries()].map(([k, v]) => ({ key: k, length: v.length })),
        singles: store.singles.length,
        safety: store.safety.length,
        sessions: store.sessionFacts.size,
      };
    },
  };
}

function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const pipeline = createPipeline();
  if (typeof ctx.provide === 'function') {
    if (typeof ctx.effect === 'function') ctx.effect(() => ctx.provide(SERVICE_NAME, pipeline));
    else ctx.provide(SERVICE_NAME, pipeline);
  }
  return pipeline;
}

export const name = 'medgraph-pipeline';
export const inject = [];
export { PREFIX, SERVICE_NAME };
export { createPipeline, ingest, retrieve, renderProfile, anchorFor, bigramOverlap, numerals, isRepeatedMention, subjectFacts };
export { apply };