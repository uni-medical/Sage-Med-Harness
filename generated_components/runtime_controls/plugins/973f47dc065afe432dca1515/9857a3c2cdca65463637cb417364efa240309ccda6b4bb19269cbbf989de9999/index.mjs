// LOCKED: false
// Single-file ESM plugin for contextMemory role.
// All helpers inlined; static imports limited to node: builtins.

export const name = 'med-context-memory';

export const inject = ['systemPrompt'];

const MAX_ROUNDS_DEFAULT = 64;
const MAX_FEEDBACK_ITEMS = 8;
const MAX_INJECT_ROUNDS_DEFAULT = 5;
const STATS_WINDOW_DEFAULT = 3;
const MAX_FEEDBACK_LEN = 4000;

function isFiniteNum(value){const n=Number(value);return typeof n === 'number' && Number.isFinite(n);}
function finiteNumber(value){const n=Number(value);return isFiniteNum(n)?n:null;}
function objectKeys(obj){
  if (!obj || typeof obj !== 'object') return [];
  return Object.keys(obj);
}
function objectEntries(obj){
  const keys = objectKeys(obj);
  return keys.map(function(k){ return [k, obj[k]]; });
}
function arrayIsArray(x){ return Array.isArray(x); }
function clampField(value, min, max, fallback) {
  const n = finiteNumber(value);
  if (n === null) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
function setIfNull(obj, key, fallback){
  let cur = obj[key];
  if (cur == null) obj[key] = fallback;
  return obj[key];
}

export function createMemory() {
  return {
    rounds: [],
    injectedRounds: 0,
    lastRoundAt: null,
  };
}

function normalizeFedbackItems(items) {
  if (!arrayIsArray(items)) return [];
  const out = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    if (it == null) continue;
    const s = String(it).trim().replace(/\s+/g, ' ');
    if (!s) continue;
    out.push(s.length > MAX_FEEDBACK_LEN ? s.slice(0, MAX_FEEDBACK_LEN) : s);
  }
  return out;
}

function normalizeStats(stats) {
  if (!stats || typeof stats !== 'object') return {};
  const out = {};
  const pairs = objectEntries(stats);
  for (let p = 0; p < pairs.length; p++) {
    const k = pairs[p][0];
    const v = pairs[p][1];
    if (v == null) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[String(k)] = v;
    else out[String(k)] = String(v);
  }
  return out;
}

function toBlock(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed ? trimmed : null;
}

export function recordRound(memory, round) {
  if (!memory || typeof memory !== 'object') throw new Error('memory must be an object');
  if (!Array.isArray(memory.rounds)) memory.rounds = [];
  if (!round || typeof round !== 'object') throw new Error('round must be an object');
  const rn = finiteNumber(round.roundNumber);
  const entry = {
    poemId: round.posalId ?? round.id ?? null,
    roundNumber: rn === null ? memory.rounds.length + 1 : rn,
    stats: normalizeStats(round.stats ?? null),
    feedback: normalizeFedbackItems(round.feedback ?? round.metaFeedback ?? []),
    openIssues: normalizeFedbackItems(round.openIssues ?? round.openIssuessue ?? round.unresolved ?? []),
    injected: false,
  };
  memory.rounds.push(entry);
  if (memory.rounds.length > MAX_ROUNDS_DEFAULT) {
    memory.rounds.splice(0, memory.rounds.length - MAX_ROUNDS_DEFAULT);
  }
  memory.lastRoundAt = entry.roundNumber;
  return entry;
}

function summezeStats(rounds, windowSize) {
  if (!Array.isArray(rounds) || rounds.length === 0) return {};
  const recent = rounds.slice(-windowSize);
  const numericSums = {};
  const numericCounts = {};
  const stringLast = {};
  for (let ri = 0; ri < recent.length; ri++) {
    const r = recent[ri];
    const stats = (r && r.stats) || {};
    const pairs = objectEntries(stats);
    for (let pi = 0; pi < pairs.length; pi++) {
      const k = pairs[pi][0];
      const v = pairs[pi][1];
      if (typeof v === 'number' && isFiniteNum(v)) {
        let curSum = numericSums[k];
        if (curSum == null) curSum = 0;
        numericSums[k] = curSum + v;
        let curCount = numericCounts[k];
        if (curCount == null) curCount = 0;
        numericCounts[k] = curCount + 1;
      } else {
        stringLast[k] = v;
      }
    }
  }
  const out = {};
  const nsPairs = objectEntries(numericSums);
  for (let a = 0; a < nsPairs.length; a++) {
    const sum = nsPairs[a][1];
    const cnt = numericCounts[nsPairs[a][0]];
    out[nsPairs[a][0]] = (cnt != null && cnt > 0) ? sum / cnt : sum;
  }
  const slPairs = objectEntries(stringLast);
  for (let b = 0; b < slPairs.length; b++) {
    const k = slPairs[b][0];
    if (!(k in out)) out[k] = slPairs[b][1];
  }
  return out;
}

export function sumarizeStats(rounds, config = {}) {
  const windowSize = clampField(config?.statsWindowItens ?? STATS_WINDOW_DEFAULT, 1, MAX_ROUNDS_DEFAULT, STATS_WINDOW_DEFAULT);
  const agregate = summezeStats(rounds, windowSize);
  const totalRounds = arrayIsArray(rounds) ? rounds.length : 0;
  if (totalRounds === 0) return { totalRounds: 0, agregate: {} };
  const latest = rounds[rounds.length - 1];
  return {
    totalRounds,
    lastRoundNumber: latest?.roundNumber ?? totalRounds,
    windowSize,
    agregate,
    latestStats: latest?.stats ?? {},
  };
}

function flatMapRounds(rounds, field) {
  const out = [];
  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    const arr = r && arrayIsArray(r[field]) ? r[field] : [];
    for (let j = 0; j < arr.length; j++) out.push(arr[j]);
  }
  return out;
}

function uniqePreservingOrder(items) {
  const seen = new Set();
  const out = [];
  for (let si = 0; si < items.length; si++) {
    const s = items[si];
    if (!seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

export function feedbackForState(memory, config = {}) {
  if (!memory || !arrayIsArray(memory.rounds) || memory.rounds.length === 0) {
    return { statsText: '', feedbackText: '', openIssuesText: '', hasContent: false };
  }
  return feedbackForState0(memory, config);
}

function feedbackForState0(memory, config = {}) {
  if (!memory || !arrayIsArray(memory.rounds) || memory.rounds.length === 0) {
    return { statsText: '', feedbackText: '', openIssuesText: '', hasContent: false };
  }
  const maxIms = clampField(config?.maxFeebackItems ?? MAX_FEEDBACK_ITEMS, 1, 32, MAX_FEEDBACK_ITEMS);
  const maxInjected = clampField(config?.maxInjectRounds ?? MAX_INJECT_ROUNDS_DEFAULT, 0, 100, MAX_INJECT_ROUNDS_DEFAULT);
  let injectedRounds = finiteNumber(memory.injectedRounds);
  if (injectedRounds == null) injectedRounds = 0;
  if (injectedRounds >= maxInjected) {
    return { statsText: '', feedbackText: '', openIssuesText: '', hasContent: false };
  }
  const sum = sumarizeStats(memory.rounds, config);
  const roundText = `totalRounds=${sum.totalRounds} last=${sum.lastRoundNumber}`;
  const agregateText = objectEntries(sum.agregate).length > 0 ? JSON.stringify(sum.agregate) : '{}';
  const statsText = `[med-context-memory:stats] ${roundText} agregate=${agregateText}`;

  const allFedback = uniqePreservingOrder(flatMapRounds(memory.rounds, 'feedback'));
  const allIissues = uniqePreservingOrder(flatMapRounds(memory.rounds, 'openIssues'));

  const feedback = allFedback.slice(-maxIms);
  const openIssues = allIissues.slice(-maxIms);

  const feedbackText = feedback.length > 0
    ? `[med-context-memory:feedback] ${feedback.map(function(s, i){ return `${i + 1}. ${s}`; }).join(' | ')}`
    : '';
  const openIssuesText = openIssues.length > 0
    ? `[med-context-memory:open-issues] ${openIssues.map(function(s, i){ return `${i + 1}. ${s}`; }).join(' | ')}`
    : '';

  return {
    statsText: toBlock(statsText) || '',
    feedbackText: toBlock(feedbackText) || '',
    openIssuesText: toBlock(openIssuesText) || '',
    hasContent: Boolean(statsText || feedbackText || openIssuesText),
  };
}

function purgeMemory(memory) {
  if (!memory) return;
  memory.rounds = [];
  memory.injectedRounds = 0;
  memory.lastRoundAt = null;
}

export function apply(ctx, config = {}) {
  const prefix = 'medContextMemory-';
  const maxInjectRound = clampField(config?.maxInjectRounds, 0, 100, MAX_INJECT_ROUNDS_DEFAULT);
  const stateStore = new Map();
  let activeSessionKey = 'default';

  function keyOf(assembleCtx) {
    let sid = null;
    try {
      sid = assembleCtx.session.id;
    } catch (e) { sid = null; }
    if (sid == null) {
      try { sid = assembleCtx.agent.session.id; } catch (e2) { sid = null; }
    }
    if (sid) return `session:${sid}`;
    const active = activeSessionKey || 'default';
    return active;
  }

  function memoryFor(key) {
    if (!stateStore.has(key)) stateStore.set(key, createMemory());
    return stateStore.get(key);
  }

  function lastRecordedMemory() {
    let best = null;
    let bestAt = -1;
    stateStore.forEach(function(mem){ if (mem && mem.lastRoundAt != null && mem.lastRoundAt > bestAt) { best = mem; bestAt = mem.lastRoundAt; } });
    return best;
  }

  function sessionOf(assembleCtx) {
    let sid = null;
    try { if (assembleCtx.session && typeof assembleCtx.session === 'string') sid = assembleCtx.session; } catch (e) { sid = null; }
    if (sid == null) {
      try { if (assembleCtx.session && assembleCtx.session.id != null) sid = assembleCtx.session.id; } catch (e1) { sid = null; }
    }
    if (sid == null) {
      try { if (assembleCtx.agent && assembleCtx.agent.session && assembleCtx.agent.session.id != null) sid = assembleCtx.agent.session.id; } catch (e2) { sid = null; }
    }
    return sid == null ? null : String(sid);
  }

  function resolveMemory(assembleCtx) {
    const sid = sessionOf(assembleCtx);
    if (sid) {
      const bySession = stateStore.get(`session:${sid}`);
      if (bySession) return bySession;
    }
    if (activeSessionKey && activeSessionKey !== 'default') {
      const active = stateStore.get(activeSessionKey);
      if (active) return active;
    }
    const lastRecorded = lastRecordedMemory();
    if (lastRecorded) return lastRecorded;
    return stateStore.get(activeSessionKey || 'default') || null;
  }

  ctx.systemPrompt.section({
    name: `${prefix}stats`,
    order: 60,
    text: (assembleCtx) => {
      const mem = resolveMemory(assembleCtx);
      if (!mem || mem.rounds.length === 0) return '';
      const out = feedbackForState(mem, { maxInjectRounds: maxInjectRound, maxFeebackItems: config?.maxFeebackItems });
      return out.statsText ? `${prefix}stats ${out.statsText}` : '';
    },
  });

  ctx.systemPrompt.section({
    name: `${prefix}feedback`,
    order: 61,
    text: (assembleCtx) => {
      const mem = resolveMemory(assembleCtx);
      if (!mem || mem.rounds.length === 0) return '';
      const out = feedbackForState(mem, { maxInjectRounds: maxInjectRound, maxFeebackItems: config?.maxFeebackItems });
      return out.feedbackText ? `${prefix}feedback ${out.feedbackText}` : '';
    },
  });

  ctx.systemPrompt.section({
    name: `${prefix}open-issues`,
    order: 62,
    text: (assembleCtx) => {
      const mem = resolveMemory(assembleCtx);
      if (!mem || mem.rounds.length === 0) return '';
      const out = feedbackForState(mem, { maxInjectRounds: maxInjectRound, maxFeebackItems: config?.maxFeebackItems });
      return out.openIssuesText ? `${prefix}open-issues ${out.openIssuesText}` : '';
    },
  });

  ctx.provide(`${prefix}memory`, {
    recordRound(round, sessionKey) {
      const targetKey = sessionKey ? `session:${sessionKey}` : (activeSessionKey ?? 'default');
      activeSessionKey = targetKey;
      const mem = memoryFor(targetKey);
      const entry = recordRound(mem, round);
      if (!isFiniteNum(mem.injectedRounds)) mem.injectedRounds = Number(mem.injectedRounds ?? 0);
      if (mem.lastRoundAt == null) mem.lastRoundAt = entry.roundNumber;
      mem.lastRoundAt = entry.roundNumber;
      return entry;
    },
    selectSession(sessionKey) {
      activeSessionKey = sessionKey ? `session:${sessionKey}` : 'default';
      if (sessionKey && !stateStore.has(activeSessionKey)) stateStore.set(activeSessionKey, createMemory());
    },
    getView(sessionKey) {
      const k = sessionKey ? `session:${sessionKey}` : (activeSessionKey ?? 'default');
      const mem = stateStore.get(k);
      if (!mem) return { hasMemory: false, view: { statsText: '', feedbackText: '', openIssuesText: '', hasContent: false } };
      return { hasMemory: true, view: feedbackForState(mem, { maxInjectRounds: maxInjectRound, maxFeebackItems: config?.maxFeebackItems }) };
    },
    markInjected(sessionKey) {
      const k = sessionKey ? `session:${sessionKey}` : (activeSessionKey ?? 'default');
      const mem = stateStore.get(k);
      if (mem) { const cur = Number(mem.injectedRounds ?? 0); mem.injectedRounds = isFiniteNum(cur) ? cur + 1 : 0; }
    },
    reset(sessionKey) {
      const k = sessionKey ? `session:${sessionKey}` : (activeSessionKey ?? 'default');
      purgeMemory(stateStore.get(k));
    },
    clearAll() { stateStore.clear(); },
  });

  return void 0;
}
