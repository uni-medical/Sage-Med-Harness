// LOCKED: false
export const name = 'relevance-gated-evidence';
export const inject = ['systemPrompt'];

const DEFAULT_TOP_K = 30;
const DEFAULT_SESSION_KEY = Symbol('rge-default-session');
const NL = String.fromCharCode(10);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeConfig(config = {}) {
  return {
    active: config?.active ?? true,
    topK: config?.topK ?? DEFAULT_TOP_K,
    minRelevanceScore: config?.minRelevanceScore ?? null,
  };
}

function validateConfig(cfg) {
  if (typeof cfg.active !== 'boolean') throw new Error('config.active must be a boolean');
  if (!Number.isInteger(cfg.topK) || cfg.topK < 1) throw new Error('config.topK must be a positive integer');
  if (cfg.minRelevanceScore !== null && (typeof cfg.minRelevanceScore !== 'number' || !Number.isFinite(cfg.minRelevanceScore))) {
    throw new Error('config.minRelevanceScore must be null or a finite number');
  }
}

function validateCandidates(candidates) {
  if (!Array.isArray(candidates)) throw new Error('candidates must be an array');
  const seen = new Set();
  const rows = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const item = candidates[index];
    if (!isObject(item)) throw new Error('candidate ' + index + ' must be an object');
    if (typeof item.id !== 'string' || item.id.length === 0) throw new Error('candidate ' + index + ' needs a non-empty string id');
    if (seen.has(item.id)) throw new Error('candidate id must be unique: ' + item.id);
    seen.add(item.id);
    if (typeof item.rank !== 'number' || !Number.isFinite(item.rank) || item.rank < 0) throw new Error('candidate ' + item.id + ' needs a finite non-negative rank');
    if (typeof item.text !== 'string') throw new Error('candidate ' + item.id + ' needs string text');
    rows.push({ id: item.id, rank: item.rank, text: item.text, index });
  }
  return rows;
}

function validateJudgments(judgments) {
  if (!Array.isArray(judgments)) throw new Error('judgments must be an array');
  const seen = new Set();
  const rows = [];
  for (let index = 0; index < judgments.length; index += 1) {
    const item = judgments[index];
    if (!isObject(item)) throw new Error('judgment ' + index + ' must be an object');
    if (typeof item.id !== 'string' || item.id.length === 0) throw new Error('judgment ' + index + ' needs a non-empty string id');
    if (seen.has(item.id)) throw new Error('judgment id must be unique: ' + item.id);
    seen.add(item.id);
    if (typeof item.relevant !== 'boolean') throw new Error('judgment ' + item.id + ' needs boolean relevant');
    if (item.score !== undefined && (typeof item.score !== 'number' || !Number.isFinite(item.score))) throw new Error('judgment ' + item.id + ' needs a finite numeric score when provided');
    if (item.summary !== undefined && typeof item.summary !== 'string') throw new Error('judgment ' + item.id + ' needs string summary when provided');
    rows.push({ id: item.id, relevant: item.relevant, score: item.score, summary: item.summary });
  }
  return rows;
}

function byRank(candidates) {
  return candidates.slice().sort((left, right) => {
    if (left.rank < right.rank) return -1;
    if (left.rank > right.rank) return 1;
    return left.index - right.index;
  });
}

function renderSelected(selected) {
  if (selected.length === 0) return '';
  const lines = selected.map((item, index) => {
    const scorePart = item.relevanceScore === null ? '' : ' | relevance=' + item.relevanceScore;
    return (index + 1) + '. [' + item.id + ' | rank=' + item.rank + scorePart + '] ' + item.summary;
  });
  return '[relevance-gated-evidence]' + NL + lines.join(NL) + NL + '[/relevance-gated-evidence]';
}

function renderRaw(candidates) {
  if (candidates.length === 0) return '';
  const lines = candidates.map((item, index) => (index + 1) + '. [' + item.id + ' | rank=' + item.rank + '] ' + item.text);
  return '[relevance-gated-evidence:disabled-raw]' + NL + lines.join(NL) + NL + '[/relevance-gated-evidence:disabled-raw]';
}

export function selectEvidence(candidates, judgments, config = {}) {
  const cfg = normalizeConfig(config);
  validateConfig(cfg);
  const rows = validateCandidates(candidates);
  const judgmentRows = validateJudgments(judgments);
  const byId = new Map();
  for (let index = 0; index < judgmentRows.length; index += 1) {
    byId.set(judgmentRows[index].id, judgmentRows[index]);
  }
  const ranked = byRank(rows);
  const top = ranked.slice(0, cfg.topK);
  const outside = ranked.slice(cfg.topK);
  const selected = [];
  const excluded = [];
  for (let index = 0; index < outside.length; index += 1) {
    excluded.push({ id: outside[index].id, rank: outside[index].rank, reason: 'outside-top-k' });
  }
  for (let index = 0; index < top.length; index += 1) {
    const candidate = top[index];
    const judgment = byId.get(candidate.id);
    if (!judgment) {
      excluded.push({ id: candidate.id, rank: candidate.rank, reason: 'no-judgment' });
      continue;
    }
    if (judgment.relevant !== true) {
      excluded.push({ id: candidate.id, rank: candidate.rank, reason: 'not-relevant' });
      continue;
    }
    if (cfg.minRelevanceScore !== null && (typeof judgment.score !== 'number' || judgment.score < cfg.minRelevanceScore)) {
      excluded.push({ id: candidate.id, rank: candidate.rank, reason: 'below-relevance-threshold' });
      continue;
    }
    if (typeof judgment.summary !== 'string' || judgment.summary.trim().length === 0) {
      excluded.push({ id: candidate.id, rank: candidate.rank, reason: 'missing-summary' });
      continue;
    }
    selected.push({
      id: candidate.id,
      rank: candidate.rank,
      summary: judgment.summary,
      relevanceScore: typeof judgment.score === 'number' ? judgment.score : null,
    });
  }
  return {
    topK: cfg.topK,
    selected,
    excluded,
    answerInput: renderSelected(selected),
  };
}

export function buildAnswerContext(state, config = {}) {
  if (!isObject(state)) throw new Error('state must be an object');
  const cfg = normalizeConfig(config);
  validateConfig(cfg);
  if (cfg.active) {
    const gated = selectEvidence(state.candidates, state.judgments, cfg);
    return {
      mode: 'gated',
      topK: gated.topK,
      selected: gated.selected,
      excluded: gated.excluded,
      answerInput: gated.answerInput,
    };
  }
  const ranked = byRank(validateCandidates(state.candidates)).slice(0, cfg.topK);
  return {
    mode: 'raw-passthrough',
    topK: cfg.topK,
    selected: [],
    excluded: [],
    answerInput: renderRaw(ranked),
  };
}

function sessionKeyFrom(reference) {
  if (typeof reference === 'string' && reference.length > 0) return 'session:' + reference;
  if (isObject(reference)) {
    if (typeof reference.id === 'string' && reference.id.length > 0) return 'session:' + reference.id;
    if (typeof reference.sessionId === 'string' && reference.sessionId.length > 0) return 'session:' + reference.sessionId;
    if (typeof reference.session === 'string' && reference.session.length > 0) return 'session:' + reference.session;
    if (isObject(reference.session)) return sessionKeyFrom(reference.session);
  }
  return DEFAULT_SESSION_KEY;
}

function sessionKeyFromAssemble(assembleCtx) {
  if (!isObject(assembleCtx)) return DEFAULT_SESSION_KEY;
  const reference = assembleCtx.sessionId ?? assembleCtx.session ?? assembleCtx.agent?.session ?? null;
  return sessionKeyFrom(reference);
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const sessions = new Map();
  const service = {
    update(input = {}) {
      if (!isObject(input)) throw new Error('update input must be an object');
      const reference = input.sessionId ?? input.session ?? input.agent?.session ?? null;
      const key = sessionKeyFrom(reference);
      const stored = {
        candidates: validateCandidates(input.candidates),
        judgments: validateJudgments(input.judgments),
      };
      sessions.set(key, stored);
      return buildAnswerContext(stored, cfg);
    },
    getAnswerInput(reference = null) {
      const key = sessionKeyFrom(reference);
      const stored = sessions.get(key);
      if (!stored) return '';
      return buildAnswerContext(stored, cfg).answerInput;
    },
    reset(reference = null) {
      sessions.delete(sessionKeyFrom(reference));
    },
  };
  ctx.provide('rgeGate', service);
  ctx.systemPrompt.section({
    name: 'rgeGate-evidence',
    order: 500,
    text: (assembleCtx) => {
      const stored = sessions.get(sessionKeyFromAssemble(assembleCtx));
      if (!stored) return '';
      return buildAnswerContext(stored, cfg).answerInput;
    },
  });
}