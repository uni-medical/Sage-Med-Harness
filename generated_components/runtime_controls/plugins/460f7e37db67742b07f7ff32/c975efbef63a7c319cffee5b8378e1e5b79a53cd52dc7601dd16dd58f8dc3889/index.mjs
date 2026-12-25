// LOCKED: false
export const name = 'medgraph-ctx-memory';
export const inject = ['systemPrompt'];
const DEFAULT_SESSION = '__default__';
const BASE = { enable: true, topUnits: 8, chainMaxFacts: 3, causalMax: 4, sourceWindowCount: 3, rrfK: 60, bm25K1: 1.2, bm25B: 0.75, denseDim: 256, charBudget: 1200, chainTypes: null };
function requireStore(store) {
  if (!store || typeof store !== 'object' || !Array.isArray(store.facts)) throw new TypeError('memory store must have a facts array');
}
export function createMemoryStore(options = {}) {
  return { facts: [], factById: {}, chainGroups: {}, causalLinks: [], sessions: [], latestSessionDate: null, nextSeq: 1, patientId: options?.patientId ?? 'patient' };
}
function normalizeDate(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return m[1] + '-' + m[2] + '-' + m[3];
}
function normalizeWindow(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const found = raw.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
    const dates = found.map(normalizeDate).filter(Boolean).sort();
    if (!dates.length) return null;
    return { start: dates[0], end: dates[dates.length - 1] };
  }
  if (Array.isArray(raw)) {
    const dates = raw.map(normalizeDate).filter(Boolean).sort();
    if (!dates.length) return null;
    return { start: dates[0], end: dates[dates.length - 1] };
  }
  if (typeof raw === 'object') {
    const a = normalizeDate(raw.start ?? raw.from ?? raw.begin ?? raw.date);
    const b = normalizeDate(raw.end ?? raw.to ?? raw.until ?? raw.date) ?? a;
    if (!a && !b) return null;
    if (a && b) return a <= b ? { start: a, end: b } : { start: b, end: a };
    return { start: a ?? b, end: b ?? a };
  }
  return null;
}
function parseDateWindow(query, options, queryText) {
  const q = query && typeof query === 'object' ? query : {};
  const one = normalizeDate(options.questionDate ?? q.questionDate ?? q.queryDate ?? q.date ?? null);
  if (one) return { start: one, end: one };
  const win = normalizeWindow(options.dateWindow ?? q.dateWindow ?? q.window ?? null);
  if (win) return win;
  const found = String(queryText ?? '').match(/\b\d{4}-\d{2}-\d{2}\b/g);
  if (found) {
    const dates = found.map(normalizeDate).filter(Boolean).sort();
    if (dates.length) return { start: dates[0], end: dates[dates.length - 1] };
  }
  return null;
}
function queryTextOf(query) {
  if (typeof query === 'string') return query;
  if (query && typeof query === 'object') {
    const v = query.text ?? query.query ?? query.question ?? query.content;
    if (typeof v === 'string') return v;
  }
  return '';
}
function patientIdFor(store, opts) {
  return String(opts?.patientId ?? opts?.subjectId ?? store?.patientId ?? 'patient');
}
function factSearchText(fact) {
  return [fact.entity, fact.content, fact.status].filter(v => v != null && v !== '').join(' ');
}
function tokenize(text) {
  return String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 0);
}
function normalizeContent(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}
function normalizeStatus(status) {
  if (status == null) return '';
  return String(status).trim().replace(/\s+/g, ' ').toLowerCase();
}
function isSafetyFact(fact, type) {
  if (fact && fact.isSafety === true) return true;
  return /^safety$/i.test(String(type ?? fact?.type ?? ''));
}
function shouldChain(type, options) {
  if (Array.isArray(options?.chainTypes)) return options.chainTypes.map(t => String(t).toLowerCase()).includes(String(type).toLowerCase());
  return /medic|condition/i.test(String(type ?? ''));
}
function isConditionType(type) { return /condition/i.test(String(type ?? '')); }
function isPreferenceType(type) { return /prefer/i.test(String(type ?? '')); }
function isStoppedStatus(status) {
  const s = String(status ?? '').toLowerCase();
  return s.includes('stop') || s.includes('inactiv') || s.includes('discontinu');
}
function isNumericVector(value) {
  return Array.isArray(value) && value.length > 0 && value.every(n => typeof n === 'number' && Number.isFinite(n));
}
function hashVector(text, dim) {
  const size = Number.isInteger(dim) && dim > 0 ? dim : 256;
  const vec = new Array(size).fill(0);
  const s = String(text ?? '').toLowerCase();
  if (!s) return vec;
  for (let i = 0; i < s.length; i++) {
    const a = s.charCodeAt(i);
    const b = s.charCodeAt(Math.min(i + 1, s.length - 1));
    const c = s.charCodeAt(Math.min(i + 2, s.length - 1));
    let h = 2166131;
    h = ((h * 31) + a) >>> 0;
    h = ((h * 31) + b) >>> 0;
    h = ((h * 31) + c) >>> 0;
    vec[Math.abs(h) % size] += 1;
  }
  const norm = Math.sqrt(vec.reduce((sum, val) => sum + val * val, 0));
  if (norm > 0) for (let i = 0; i < size; i++) vec[i] = vec[i] / norm;
  return vec;
}
function vectorSimilarity(a, b) {
  if (!isNumericVector(a) || !isNumericVector(b) || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}
function compareText(a, b) {
  const x = String(a);
  const y = String(b);
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}
function chainKeyFor(subject, type, entity) {
  return JSON.stringify([String(entity), String(subject), String(type).toLowerCase()]);
}
export function ingestSession(store, session, options = {}) {
  requireStore(store);
  if (!session || typeof session !== 'object') throw new TypeError('session must be an object');
  const inputFacts = session.facts == null ? [] : session.facts;
  if (!Array.isArray(inputFacts)) throw new TypeError('session.facts must be an array');
  const sessionDate = normalizeDate(session.date ?? session.sessionDate ?? null);
  const sessionId = String(session.id ?? session.sessionId ?? ('session_' + store.nextSeq));
  const sessionSubject = String(session.subject ?? store.patientId ?? 'patient');
  const turns = Array.isArray(session.turns) ? session.turns.slice() : [];
  store.sessions.push({ id: sessionId, date: sessionDate, subject: sessionSubject, turns });
  if (sessionDate && (!store.latestSessionDate || sessionDate > store.latestSessionDate)) store.latestSessionDate = sessionDate;
  const refMap = new Map();
  const events = [];
  for (let i = 0; i < inputFacts.length; i++) {
    const input = inputFacts[i];
    if (!input || typeof input !== 'object') throw new TypeError('each fact must be an object');
    const typeRaw = input.type != null ? String(input.type) : (input.isSafety ? 'safety' : 'fact');
    const type = typeRaw.trim();
    const safety = isSafetyFact(input, type) || type.toLowerCase() === 'safety';
    const subject = String(input.subject ?? sessionSubject);
    const entity = String(input.entity ?? input.name ?? '');
    const content = String(input.content ?? input.text ?? '');
    const status = safety ? null : (input.status != null ? String(input.status) : null);
    const eventDate = normalizeDate(input.eventDate ?? input.date ?? null);
    const sourceTurn = input.sourceTurn != null ? input.sourceTurn : (input.turn != null ? input.turn : null);
    const sourceSession = input.sourceSession != null ? String(input.sourceSession) : sessionId;
    const chainable = !safety && shouldChain(type, options);
    if (chainable) {
      const key = chainKeyFor(subject, type, entity);
      const group = store.chainGroups[key];
      if (group && group.factIds.length) {
        const tail = store.factById[group.factIds[group.factIds.length - 1]];
        if (tail && normalizeContent(tail.content) === normalizeContent(content) && normalizeStatus(tail.status) === normalizeStatus(status)) {
          tail.count = (tail.count ?? 1) + 1;
          tail.lastMentionDate = sessionDate ?? tail.lastMentionDate ?? null;
          tail.lastMentionSession = sessionId;
          tail.lastMentionTurn = sourceTurn;
          refMap.set(i, tail.id);
          if (input.id != null) refMap.set(String(input.id), tail.id);
          events.push({ inputIndex: i, action: 'repeated', factId: tail.id });
          continue;
        }
      }
    }
    const seq = store.nextSeq++;
    const id = input.id != null ? String(input.id) : ('f' + seq);
    const fact = {
      id, subject, type: type.toLowerCase(), entity, content, status, eventDate, sessionDate, sourceSession, sourceTurn,
      validFrom: null, validUntil: null, count: 1, lastMentionDate: sessionDate ?? null,
      lastMentionSession: sessionId, lastMentionTurn: sourceTurn,
      denseVector: isNumericVector(input.denseVector) ? input.denseVector.map(Number) : null, chainKey: null, chainPos: null, supersedes: null, safety
    };
    if (safety) fact.status = null;
    if (chainable) {
      const key = chainKeyFor(subject, type, entity);
      fact.chainKey = key;
      const group = store.chainGroups[key] ?? (store.chainGroups[key] = { factIds: [] });
      const prevId = group.factIds.length ? group.factIds[group.factIds.length - 1] : null;
      fact.validFrom = eventDate ?? sessionDate;
      if (prevId) {
        const prev = store.factById[prevId];
        fact.supersedes = prevId;
        fact.chainPos = group.factIds.length;
        if (prev) prev.validUntil = eventDate ?? sessionDate;
      } else {
        fact.chainPos = 0;
      }
      group.factIds.push(id);
    } else if (!safety) {
      fact.validFrom = eventDate ?? sessionDate;
    }
    store.facts.push(fact);
    store.factById[id] = fact;
    refMap.set(i, id);
    if (input.id != null) refMap.set(String(input.id), id);
    events.push({ inputIndex: i, action: 'added', factId: id });
  }
  const rawLinks = session.causalLinks ?? session.links ?? session.causal_links ?? [];
  if (Array.isArray(rawLinks)) {
    for (const link of rawLinks) {
      if (!link) continue;
      let fromRaw;
      let toRaw;
      if (Array.isArray(link)) { fromRaw = link[0]; toRaw = link[1]; } else { fromRaw = link.from ?? link.cause ?? link.source; toRaw = link.to ?? link.effect ?? link.target; }
      if (fromRaw == null || toRaw == null) continue;
      const resolve = (v) => {
        if (refMap.has(v)) return refMap.get(v);
        if (refMap.has(String(v))) return refMap.get(String(v));
        const s = String(v);
        return store.factById[s] ? s : null;
      };
      const from = resolve(fromRaw);
      const to = resolve(toRaw);
      if (from && to && from !== to) store.causalLinks.push({ from, to });
    }
  }
  return { sessionId, sessionDate, latestSessionDate: store.latestSessionDate, events };
}
export function collectCausalNeighbors(store, seedFacts, options = {}) {
  requireStore(store);
  const patientId = String(options.patientId ?? options.subjectId ?? store.patientId ?? 'patient');
  const cap = Number.isInteger(options.causalMax) && options.causalMax >= 0 ? options.causalMax : 4;
  const exclude = new Set();
  if (options.excludeIds) for (const id of options.excludeIds) exclude.add(String(id));
  const seedList = Array.isArray(seedFacts) ? seedFacts.filter(Boolean) : [];
  const seen = new Set(seedList.map(f => f.id));
  const out = [];
  if (cap === 0) return out;
  const links = Array.isArray(store.causalLinks) ? store.causalLinks : [];
  for (const seed of seedList) {
    for (const link of links) {
      let nid = null;
      if (link.from === seed.id) nid = link.to;
      else if (link.to === seed.id) nid = link.from;
      if (!nid || seen.has(nid) || exclude.has(nid)) continue;
      const nf = store.factById[nid];
      if (!nf || nf.subject !== patientId) continue;
      seen.add(nid);
      out.push(nf);
      if (out.length >= cap) return out;
    }
  }
  return out;
}
function computeFactScores(facts, query, opts) {
  const queryText = queryTextOf(query);
  const q = query && typeof query === 'object' ? query : {};
  const explicitQueryVector = isNumericVector(q.denseVector) ? q.denseVector : (isNumericVector(opts.denseVector) ? opts.denseVector : null);
  const queryVector = explicitQueryVector ? explicitQueryVector.map(Number) : hashVector(queryText, opts.denseDim);
  const queryTokens = tokenize(queryText);
  const docs = facts.map(f => tokenize(factSearchText(f)));
  const df = new Map();
  let totalLen = 0;
  for (const tokens of docs) {
    totalLen += tokens.length;
    const seen = new Set(tokens);
    for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const N = docs.length;
  const avgdl = N ? totalLen / N : 1;
  const k1 = Number.isFinite(opts.bm25K1) ? opts.bm25K1 : 1.2;
  const b = Number.isFinite(opts.bm25B) ? opts.bm25B : 0.75;
  const scores = new Map();
  for (let i = 0; i < facts.length; i++) {
    const fact = facts[i];
    const tokens = docs[i];
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    const dl = tokens.length || 1;
    for (const term of queryTokens) {
      const freq = tf.get(term) ?? 0;
      if (!freq) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + ((N - docFreq + 0.5) / (docFreq + 0.5)));
      const denom = freq + k1 * (1 - b + b * (dl / (avgdl || 1)));
      score += idf * ((freq * (k1 + 1)) / denom);
    }
    const rawVec = fact.denseVector;
    const fVec = isNumericVector(rawVec) && rawVec.length === queryVector.length ? rawVec.map(Number) : hashVector(factSearchText(fact), queryVector.length);
    scores.set(fact.id, { bm25: score, dense: vectorSimilarity(queryVector, fVec) });
  }
  return { queryText, queryTokens, queryVector, scores };
}
function emptyEvidenceResult(patientId, dateWindow, queryText) {
  return { query: queryText, patientId, dateWindow, selectedUnits: [], chainContexts: [], facts: [], causalNeighbors: [], dateChannel: [], sourceWindows: [] };
}
export function retrieveEvidence(store, query, options = {}) {
  requireStore(store);
  const opts = { ...BASE, ...(options ?? {}) };
  const queryText = queryTextOf(query);
  if (opts.enable === false) return emptyEvidenceResult(patientIdFor(store, opts), null, queryText);
  const dateWindow = parseDateWindow(query, opts, queryText);
  if (!queryText.trim()) return emptyEvidenceResult(patientIdFor(store, opts), dateWindow, '');
  const patientId = patientIdFor(store, opts);
  const patientFacts = store.facts.filter(f => f.subject === patientId);
  if (!patientFacts.length) return emptyEvidenceResult(patientId, dateWindow, queryText);
  const analysis = computeFactScores(patientFacts, query, opts);
  const unitMap = new Map();
  for (const fact of patientFacts) {
    const uid = fact.chainKey ? ('chain:' + fact.chainKey) : ('fact:' + fact.id);
    let unit = unitMap.get(uid);
    if (!unit) {
      unit = { id: uid, kind: fact.chainKey ? 'chain' : 'fact', facts: [] };
      unitMap.set(uid, unit);
    }
    unit.facts.push(fact);
  }
  const units = Array.from(unitMap.values());
  for (const unit of units) {
    if (unit.kind === 'chain') unit.facts.sort((a, b) => (a.chainPos ?? 0) - (b.chainPos ?? 0) || compareText(a.id, b.id));
    let bestFact = unit.facts[0];
    let bestScore = analysis.scores.get(bestFact.id) ?? { bm25: 0, dense: 0 };
    let maxBm = bestScore.bm25;
    let maxDense = bestScore.dense;
    for (let fi = 1; fi < unit.facts.length; fi++) {
      const f = unit.facts[fi];
      const sc = analysis.scores.get(f.id) ?? { bm25: 0, dense: 0 };
      if (sc.bm25 > maxBm) maxBm = sc.bm25;
      if (sc.dense > maxDense) maxDense = sc.dense;
      if (sc.bm25 > bestScore.bm25 || (sc.bm25 === bestScore.bm25 && sc.dense > bestScore.dense)) {
        bestFact = f;
        bestScore = sc;
      }
    }
    unit.bm25 = maxBm;
    unit.dense = maxDense;
    unit.matchedFact = bestFact;
  }
  const bmSorted = units.slice().sort((a, b) => b.bm25 - a.bm25 || compareText(a.id, b.id));
  const denseSorted = units.slice().sort((a, b) => b.dense - a.dense || compareText(a.id, b.id));
  const rrfMap = new Map();
  for (const u of units) rrfMap.set(u.id, 0);
  const rrfK = Number.isFinite(opts.rrfK) ? opts.rrfK : 60;
  bmSorted.forEach((u, i) => rrfMap.set(u.id, rrfMap.get(u.id) + 1 / (rrfK + i + 1)));
  denseSorted.forEach((u, i) => rrfMap.set(u.id, rrfMap.get(u.id) + 1 / (rrfK + i + 1)));
  for (const u of units) u.rrf = rrfMap.get(u.id);
  const ranked = units.slice().sort((a, b) => b.rrf - a.rrf || b.bm25 - a.bm25 || b.dense - a.dense || compareText(a.id, b.id));
  const topCount = Number.isInteger(opts.topUnits) && opts.topUnits >= 0 ? opts.topUnits : 8;
  const selected = ranked.slice(0, topCount);
  const direct = [];
  const directIds = new Set();
  const addDirect = (f) => { if (f && !directIds.has(f.id)) { directIds.add(f.id); direct.push(f); } };
  const chainContexts = [];
  const chainMax = Number.isInteger(opts.chainMaxFacts) && opts.chainMaxFacts >= 1 ? opts.chainMaxFacts : 3;
  const refDate = dateWindow ? dateWindow.end : null;
  for (let si = 0; si < selected.length; si++) {
    const unit = selected[si];
    if (unit.kind === 'chain') {
      const picked = [];
      const pickedIds = new Set();
      const addPick = (f) => { if (f && !pickedIds.has(f.id)) { pickedIds.add(f.id); picked.push(f); } };
      addPick(unit.matchedFact);
      let anchor = null;
      if (refDate) {
        for (const f of unit.facts) {
          const d = f.eventDate ?? f.sessionDate ?? null;
          if (d && d <= refDate) anchor = f;
        }
      } else {
        anchor = unit.facts.length ? unit.facts[unit.facts.length - 1] : null;
      }
      if (anchor) {
        addPick(anchor);
        const anchorIndex = unit.facts.findIndex(f => f.id === anchor.id);
        if (anchorIndex > 0) addPick(unit.facts[anchorIndex - 1]);
      }
      const limited = picked.slice(0, chainMax);
      chainContexts.push({ unitId: unit.id, rank: si + 1, matchedFactId: unit.matchedFact.id, anchorFactId: anchor ? anchor.id : null, facts: limited.map(f => f.id) });
      for (const f of limited) addDirect(f);
    } else {
      addDirect(unit.matchedFact);
    }
  }
  const orderIndex = new Map();
  patientFacts.forEach((f, i) => orderIndex.set(f.id, i));
  const dateChannel = dateWindow ? patientFacts.filter(f => f.eventDate && f.eventDate >= dateWindow.start && f.eventDate <= dateWindow.end).sort((a, b) => compareText(a.eventDate, b.eventDate) || (orderIndex.get(a.id) - orderIndex.get(b.id))) : [];
  const excludeIds = new Set();
  for (const f of direct) excludeIds.add(f.id);
  for (const f of dateChannel) excludeIds.add(f.id);
  const causalNeighbors = collectCausalNeighbors(store, direct, { patientId, causalMax: opts.causalMax, excludeIds });
  const sourceWindows = [];
  const sourceCount = Number.isInteger(opts.sourceWindowCount) && opts.sourceWindowCount >= 0 ? opts.sourceWindowCount : 3;
  const seenSource = new Set();
  for (const unit of selected) {
    if (sourceWindows.length >= sourceCount) break;
    const matched = unit.matchedFact;
    if (!matched || seenSource.has(matched.id)) continue;
    seenSource.add(matched.id);
    const win = buildSourceWindow(store, matched);
    if (win) sourceWindows.push(win);
  }
  const selectedUnits = selected.map((u, idx) => ({ id: u.id, kind: u.kind, rank: idx + 1, bm25: u.bm25, dense: u.dense, rrf: u.rrf, matchedFactId: u.matchedFact ? u.matchedFact.id : null, factIds: u.facts.map(f => f.id) }));
  return { query: queryText, patientId, dateWindow, selectedUnits, chainContexts, facts: direct, causalNeighbors, dateChannel, sourceWindows };
}
export function renderProfile(store, options = {}) {
  requireStore(store);
  const opts = { ...BASE, ...(options ?? {}) };
  if (opts.enable === false) return '';
  if (store.facts.length === 0 && store.sessions.length === 0) return '';
  const patientId = patientIdFor(store, opts);
  const patientFacts = store.facts.filter(f => f.subject === patientId);
  const safety = patientFacts.filter(f => isSafetyFact(f, f.type));
  const lines = ['[medgraph-ctx-memory profile]', 'memory_cut_date: ' + (store.latestSessionDate ?? 'unavailable')];
  if (safety.length) {
    lines.push('safety:');
    for (const f of safety) lines.push('- ' + f.content);
  }
  const conditionTails = [];
  const medTails = [];
  const stoppedTails = [];
  const preferences = [];
  for (const key of Object.keys(store.chainGroups)) {
    const group = store.chainGroups[key];
    if (!group || !group.factIds.length) continue;
    const tail = store.factById[group.factIds[group.factIds.length - 1]];
    if (!tail || tail.subject !== patientId || isSafetyFact(tail, tail.type)) continue;
    if (isConditionType(tail.type)) conditionTails.push(tail);
    else if (shouldChain(tail.type, opts)) {
      if (isStoppedStatus(tail.status)) stoppedTails.push(tail);
      else medTails.push(tail);
    }
  }
  for (const f of patientFacts) if (isPreferenceType(f.type)) preferences.push(f);
  const groups = [
    { label: 'condition_tails:', facts: conditionTails },
    { label: 'medication_tails:', facts: medTails },
    { label: 'stopped_meds:', facts: stoppedTails },
    { label: 'key_preferences:', facts: preferences }
  ];
  const budget = Number.isFinite(opts.charBudget) ? opts.charBudget : 1200;
  let used = 0;
  const includedGroups = [];
  let stop = false;
  for (const group of groups) {
    const included = [];
    for (const f of group.facts) {
      const line = '- ' + f.content + (f.status ? ' [status: ' + f.status + ']' : '');
      const cost = line.length + 1;
      if (used + cost > budget) { stop = true; break; }
      used += cost;
      included.push(line);
    }
    if (included.length) includedGroups.push({ label: group.label, lines: included });
    if (stop) break;
  }
  for (const group of includedGroups) {
    lines.push(group.label);
    for (const line of group.lines) lines.push(line);
  }
  return lines.join('\n');
}
function factPromptLine(f) {
  const meta = [f.type, f.status].filter(Boolean).join('/');
  const date = f.eventDate ?? f.sessionDate ?? '';
  return '- ' + f.id + ' [' + (meta || 'fact') + (date ? ' @' + date : '') + ']: ' + f.content;
}
function findTurnText(rawSession, sourceTurn) {
  const turns = rawSession?.turns;
  if (!Array.isArray(turns) || sourceTurn == null) return null;
  const token = String(sourceTurn);
  let turn = null;
  for (const t of turns) {
    if (t && typeof t === 'object' && (String(t.turn ?? '') === token || String(t.index ?? '') === token || String(t.turnIndex ?? '') === token)) { turn = t; break; }
  }
  const numeric = Number.isInteger(sourceTurn) ? sourceTurn : (Number.isInteger(Number(sourceTurn)) ? Number(sourceTurn) : null);
  if (!turn && numeric != null) {
    if (numeric === 0) turn = turns[0] ?? null;
    else turn = turns[numeric - 1] ?? turns[numeric] ?? null;
  }
  if (turn == null) return null;
  if (typeof turn === 'string') return turn;
  if (typeof turn === 'object') {
    if (typeof turn.text === 'string') return turn.text;
    if (typeof turn.content === 'string') return turn.content;
  }
  return null;
}
function buildSourceWindow(store, fact) {
  if (!fact || fact.sourceSession == null) return null;
  const raw = store.sessions.find(s => s.id === String(fact.sourceSession));
  if (!raw) return null;
  const text = findTurnText(raw, fact.sourceTurn);
  if (text == null) return null;
  return { factId: fact.id, sessionId: raw.id, sourceTurn: fact.sourceTurn ?? null, text };
}
export function assembleContext(store, query, options = {}) {
  requireStore(store);
  const opts = { ...BASE, ...(options ?? {}) };
  if (opts.enable === false) return '';
  const profile = renderProfile(store, opts);
  const ret = retrieveEvidence(store, query, opts);
  const hasEvidence = ret.selectedUnits.length > 0 || ret.dateChannel.length > 0;
  if (!profile && !hasEvidence) return '';
  const lines = [];
  if (profile) lines.push(profile);
  if (hasEvidence) {
    lines.push('[medgraph-ctx-memory evidence]');
    if (ret.facts.length) {
      lines.push('facts:');
      for (const f of ret.facts) lines.push(factPromptLine(f));
    }
    if (ret.causalNeighbors.length) {
      lines.push('causal_neighbors:');
      for (const f of ret.causalNeighbors) lines.push(factPromptLine(f));
    }
    if (ret.dateChannel.length) {
      lines.push('date_channel:');
      for (const f of ret.dateChannel) lines.push(factPromptLine(f));
    }
    if (ret.sourceWindows.length) {
      lines.push('source_windows:');
      for (const w of ret.sourceWindows) lines.push('- ' + w.factId + ' [' + w.sessionId + '#' + (w.sourceTurn ?? '?') + ']: ' + w.text);
    }
  }
  return lines.join('\n');
}
function contentToText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const part of value) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object') {
        if (typeof part.text === 'string') parts.push(part.text);
        else if (typeof part.content === 'string') parts.push(part.content);
      }
    }
    return parts.join('');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
  }
  return null;
}
function readSessionId(ac) {
  if (!ac || typeof ac !== 'object') return null;
  const raw = ac.sessionId ?? ac.session?.id ?? ac.agent?.session?.id ?? ac.context?.sessionId ?? null;
  return raw == null || raw === '' ? null : String(raw);
}
function readQuery(ac) {
  if (typeof ac === 'string') return ac;
  if (!ac || typeof ac !== 'object') return null;
  for (const key of ['query', 'question', 'userQuery', 'userInput', 'input', 'message']) {
    if (ac[key] != null) {
      const text = contentToText(ac[key]);
      if (text) return text;
    }
  }
  if (ac.variables && typeof ac.variables === 'object') {
    for (const key of ['query', 'question', 'userInput']) {
      if (ac.variables[key] != null) {
        const text = contentToText(ac.variables[key]);
        if (text) return text;
      }
    }
  }
  const messages = ac.messages ?? ac.history ?? null;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const item = messages[i];
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && typeof item.role === 'string' && item.role.toLowerCase() === 'user') {
        const text = contentToText(item.content ?? item.text ?? item.message);
        if (text) return text;
      }
    }
  }
  return null;
}
function readQuestionOptions(ac) {
  const out = {};
  if (!ac || typeof ac !== 'object') return out;
  const one = ac.questionDate ?? ac.queryDate ?? null;
  if (one != null) out.questionDate = one;
  const win = ac.dateWindow ?? ac.window ?? null;
  if (win != null) out.dateWindow = win;
  return out;
}
export function createContextMemory(config = {}) {
  const cfg = { ...BASE, ...(config ?? {}) };
  const buckets = new Map();
  const keyOf = (sessionId) => sessionId == null || sessionId === '' ? DEFAULT_SESSION : String(sessionId);
  const ensureBucket = (sessionId) => {
    const key = keyOf(sessionId);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { store: createMemoryStore({ patientId: cfg.patientId ?? 'patient' }), pendingQuery: null, pendingOptions: {} };
      buckets.set(key, bucket);
    }
    return bucket;
  };
  const ingestSessionInput = (input) => {
    if (!input || typeof input !== 'object') throw new TypeError('session input must be an object');
    const bucket = ensureBucket(input.sessionId);
    return ingestSession(bucket.store, input, cfg);
  };
  const setPendingQuery = (sessionIdOrQuery, queryMaybe, optionsMaybe) => {
    let sessionId = sessionIdOrQuery;
    let query = queryMaybe;
    let options = optionsMaybe;
    if (typeof query === 'undefined') {
      query = sessionIdOrQuery;
      sessionId = undefined;
      options = {};
    }
    const bucket = ensureBucket(sessionId);
    bucket.pendingQuery = query ?? null;
    bucket.pendingOptions = options && typeof options === 'object' ? { ...options } : {};
    return { sessionId: keyOf(sessionId), hasQuery: bucket.pendingQuery != null };
  };
  const clearPendingQuery = (sessionId) => {
    const bucket = buckets.get(keyOf(sessionId));
    if (bucket) { bucket.pendingQuery = null; bucket.pendingOptions = {}; }
    return true;
  };
  const clearSession = (sessionId) => buckets.delete(keyOf(sessionId));
  const retrieve = (sessionIdOrQuery, queryMaybe, optionsMaybe) => {
    let sessionId = sessionIdOrQuery;
    let query = queryMaybe;
    let options = optionsMaybe;
    if (typeof query === 'undefined') {
      query = sessionIdOrQuery;
      sessionId = undefined;
      options = {};
    }
    const bucket = buckets.get(keyOf(sessionId));
    const store = bucket ? bucket.store : createMemoryStore({ patientId: cfg.patientId ?? 'patient' });
    const extra = options && typeof options === 'object' ? options : {};
    return retrieveEvidence(store, query, { ...cfg, ...extra });
  };
  const renderProfileFor = (sessionId, options) => {
    if (sessionId && typeof sessionId === 'object' && options === undefined) {
      options = sessionId;
      sessionId = undefined;
    }
    const bucket = buckets.get(keyOf(sessionId));
    if (!bucket) return '';
    const extra = options && typeof options === 'object' ? options : {};
    return renderProfile(bucket.store, { ...cfg, ...extra });
  };
  const render = (assembleCtx) => {
    const sessionId = readSessionId(assembleCtx);
    const bucket = buckets.get(keyOf(sessionId));
    if (!bucket) return '';
    let query = readQuery(assembleCtx);
    let queryOptions = readQuestionOptions(assembleCtx);
    if (query == null) {
      query = bucket.pendingQuery;
      queryOptions = bucket.pendingOptions ?? {};
    }
    return assembleContext(bucket.store, query, { ...cfg, ...queryOptions });
  };
  return { ingestSession: ingestSessionInput, setQuery: setPendingQuery, clearQuery: clearPendingQuery, clearSession, retrieve, renderProfile: renderProfileFor, render };
}
export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  const engine = createContextMemory(cfg);
  ctx.provide('medgraphCtxMemory', engine);
  ctx.systemPrompt.section({ name: 'medgraph-ctx-memory:context', order: cfg.sectionOrder ?? 50, text: (assembleCtx) => engine.render(assembleCtx) });
}