// LOCKED: false
// LOCKED: false
const NAME = 'clarity-ctx-memory';
const PREFIX = 'clarityCtxMemory';

const DEFAULTS = {
  reuseSimilarity: 0.965,
  dedupeSimilarity: 0.86,
  maxMemories: 256,
  ngramSize: 3,
  maxContextChars: 600,
  maxQuestions: 5,
};

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function assertUnitInterval(value, label) {
  assertFiniteNumber(value, label);
  if (value < 0 || value > 1) {
    throw new RangeError(`${label} must be within [0, 1]`);
  }
  return value;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULTS };
  if (cfg.reuseSimilarity !== undefined) {
    out.reuseSimilarity = assertUnitInterval(cfg.reuseSimilarity, 'reuseSimilarity');
  }
  if (cfg.dedupeSimilarity !== undefined) {
    out.dedupeSimilarity = assertUnitInterval(cfg.dedupeSimilarity, 'dedupeSimilarity');
  }
  if (out.dedupeSimilarity > out.reuseSimilarity) {
    throw new RangeError('dedupeSimilarity must not exceed reuseSimilarity');
  }
  if (cfg.maxMemories !== undefined) {
    assertFiniteNumber(cfg.maxMemories, 'maxMemories');
    if (!Number.isInteger(cfg.maxMemories) || cfg.maxMemories < 1) {
      throw new RangeError('maxMemories must be a positive integer');
    }
    out.maxMemories = cfg.maxMemories;
  }
  if (cfg.ngramSize !== undefined) {
    assertFiniteNumber(cfg.ngramSize, 'ngramSize');
    if (!Number.isInteger(cfg.ngramSize) || cfg.ngramSize < 1) {
      throw new RangeError('ngramSize must be a positive integer');
    }
    out.ngramSize = cfg.ngramSize;
  }
  if (cfg.maxContextChars !== undefined) {
    assertFiniteNumber(cfg.maxContextChars, 'maxContextChars');
    if (!Number.isInteger(cfg.maxContextChars) || cfg.maxContextChars < 1) {
      throw new RangeError('maxContextChars must be a positive integer');
    }
    out.maxContextChars = cfg.maxContextChars;
  }
  if (cfg.maxQuestions !== undefined) {
    assertFiniteNumber(cfg.maxQuestions, 'maxQuestions');
    if (!Number.isInteger(cfg.maxQuestions) || cfg.maxQuestions < 1) {
      throw new RangeError('maxQuestions must be a positive integer');
    }
    out.maxQuestions = cfg.maxQuestions;
  }
  return out;
}

function normalizeText(text) {
  if (typeof text !== 'string') return '';
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function ngramVector(text, n) {
  const norm = normalizeText(text);
  const vec = new Map();
  if (norm.length === 0) return vec;
  const size = Math.min(n, norm.length);
  for (let i = 0; i + size <= norm.length; i += 1) {
    const gram = norm.slice(i, i + size);
    vec.set(gram, (vec.get(gram) || 0) + 1);
  }
  return vec;
}

function cosineSimilarity(a, b) {
  if (!(a instanceof Map) || !(b instanceof Map)) {
    throw new TypeError('cosineSimilarity expects two Map vectors');
  }
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  const smaller = a.size <= b.size ? a : b;
  const larger = smaller === a ? b : a;
  for (const [k, v] of smaller) {
    const other = larger.get(k);
    if (other !== undefined) dot += v * other;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function textSimilarity(a, b, ngramSize) {
  const n = Number.isInteger(ngramSize) && ngramSize > 0 ? ngramSize : DEFAULTS.ngramSize;
  return cosineSimilarity(ngramVector(a, n), ngramVector(b, n));
}

function buildDialogueKey(outerContext) {
  if (!outerContext || typeof outerContext !== 'object') {
    throw new TypeError('outerContext must be an object');
  }
  const parts = [outerContext.UserId, outerContext.SessionId, outerContext.ClientId];
  for (const part of parts) {
    if (typeof part !== 'string' || part.trim().length === 0) {
      throw new TypeError('UserId, SessionId and ClientId must be non-empty strings');
    }
  }
  return `${parts[0]}::${parts[1]}::${parts[2]}`;
}

function describeOuterContext(outerContext, maxChars) {
  if (!outerContext || typeof outerContext !== 'object') return '';
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULTS.maxContextChars;
  const bits = [];
  if (typeof outerContext.Age === 'number' && Number.isFinite(outerContext.Age)) {
    bits.push(`age=${outerContext.Age}`);
  }
  if (typeof outerContext.Sex === 'boolean') {
    bits.push(`sex=${outerContext.Sex ? 'true' : 'false'}`);
  }
  let key = '';
  try {
    key = buildDialogueKey(outerContext);
  } catch {
    key = '';
  }
  if (key) bits.push(`dialogue=${key}`);
  const text = bits.join('; ');
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function createMemoryStore(config) {
  const cfg = normalizeConfig(config);
  const entries = [];
  let clock = 0;

  function touch(entry) {
    clock += 1;
    entry.lastUsed = clock;
  }

  function evictIfNeeded() {
    while (entries.length > cfg.maxMemories) {
      let oldestIndex = 0;
      for (let i = 1; i < entries.length; i += 1) {
        if (entries[i].lastUsed < entries[oldestIndex].lastUsed) oldestIndex = i;
      }
      entries.splice(oldestIndex, 1);
    }
  }

  function write(record) {
    if (!record || typeof record !== 'object') {
      throw new TypeError('record must be an object');
    }
    const text = assertNonEmptyString(record.text, 'record.text');
    const questions = Array.isArray(record.questions) ? record.questions.filter((q) => typeof q === 'string' && q.trim()) : [];
    const key = typeof record.dialogueKey === 'string' && record.dialogueKey ? record.dialogueKey : null;
    const existing = entries.find((e) => e.text === text && e.dialogueKey === key);
    if (existing) {
      existing.questions = questions;
      touch(existing);
      return existing;
    }
    const entry = {
      text,
      dialogueKey: key,
      questions,
      vector: ngramVector(text, cfg.ngramSize),
      lastUsed: 0,
    };
    touch(entry);
    entries.push(entry);
    evictIfNeeded();
    return entry;
  }

  function search(text, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const threshold = opts.threshold === undefined ? cfg.reuseSimilarity : assertUnitInterval(opts.threshold, 'threshold');
    const dialogueKey = typeof opts.dialogueKey === 'string' && opts.dialogueKey ? opts.dialogueKey : null;
    const queryVec = ngramVector(assertNonEmptyString(text, 'text'), cfg.ngramSize);
    let best = null;
    let bestScore = -1;
    for (const entry of entries) {
      if (dialogueKey && entry.dialogueKey && entry.dialogueKey !== dialogueKey) continue;
      const score = cosineSimilarity(queryVec, entry.vector);
      if (score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }
    if (!best) return { hit: false, score: 0, entry: null };
    const hit = bestScore > threshold;
    if (hit) touch(best);
    return { hit, score: bestScore, entry: hit ? best : null };
  }

  function size() {
    return entries.length;
  }

  function clear() {
    entries.length = 0;
    clock = 0;
  }

  return { write, search, size, clear, config: cfg };
}

function dedupeQuestions(candidates, priorQuestions, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const threshold = opts.threshold === undefined ? DEFAULTS.dedupeSimilarity : assertUnitInterval(opts.threshold, 'threshold');
  const ngramSize = Number.isInteger(opts.ngramSize) && opts.ngramSize > 0 ? opts.ngramSize : DEFAULTS.ngramSize;
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const prior = Array.isArray(priorQuestions) ? priorQuestions.filter((q) => typeof q === 'string' && q.trim()) : [];
  const kept = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
    let redundant = false;
    for (const p of prior) {
      if (textSimilarity(candidate, p, ngramSize) > threshold) {
        redundant = true;
        break;
      }
    }
    if (!redundant) {
      for (const k of kept) {
        if (textSimilarity(candidate, k, ngramSize) > threshold) {
          redundant = true;
          break;
        }
      }
    }
    if (!redundant) kept.push(candidate);
  }
  return kept;
}

function selectMostRelevant(candidates, scores) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const scoreMap = scores && typeof scores === 'object' ? scores : {};
  let best = null;
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
    const raw = scoreMap[candidate];
    const score = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best === null ? null : { question: best, score: bestScore };
}

function needsRegeneration(outputs, expectedCount) {
  if (!Array.isArray(outputs)) throw new TypeError('outputs must be an array');
  const expected = Number.isInteger(expectedCount) && expectedCount > 0 ? expectedCount : outputs.length;
  const missing = [];
  for (let i = 0; i < expected; i += 1) {
    const value = outputs[i];
    const ok = typeof value === 'string' && value.trim().length > 0;
    if (!ok) missing.push(i);
  }
  return { complete: missing.length === 0, missing };
}

function planQuestionStep(input, store, config) {
  const cfg = normalizeConfig(config);
  if (!input || typeof input !== 'object') throw new TypeError('input must be an object');
  const message = assertNonEmptyString(input.message, 'input.message');
  const priorQuestions = Array.isArray(input.priorQuestions) ? input.priorQuestions : [];
  const dialogueKey = input.dialogueKey || null;
  const found = store.search(message, { threshold: cfg.reuseSimilarity, dialogueKey });
  if (found.hit && found.entry && found.entry.questions.length > 0) {
    return {
      source: 'cache',
      similarity: found.score,
      question: found.entry.questions[0],
      candidates: found.entry.questions.slice(),
    };
  }
  const rawCandidates = Array.isArray(input.candidates) ? input.candidates : [];
  const deduped = dedupeQuestions(rawCandidates, priorQuestions, {
    threshold: cfg.dedupeSimilarity,
    ngramSize: cfg.ngramSize,
  });
  const picked = selectMostRelevant(deduped, input.scores);
  return {
    source: 'generated',
    similarity: found.score,
    question: picked ? picked.question : null,
    candidates: deduped.slice(0, cfg.maxQuestions),
  };
}

function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = normalizeConfig(config);
  const store = createMemoryStore(cfg);
  const sessions = new Map();

  function sessionState(sessionId) {
    const id = typeof sessionId === 'string' && sessionId ? sessionId : 'default';
    let state = sessions.get(id);
    if (!state) {
      state = { outerContext: null, dialogueKey: null, lastMessage: '', lastQuestions: [] };
      sessions.set(id, state);
    }
    return state;
  }

  const service = {
    config: cfg,
    setOuterContext(sessionId, outerContext) {
      const state = sessionState(sessionId);
      state.outerContext = outerContext && typeof outerContext === 'object' ? { ...outerContext } : null;
      try {
        state.dialogueKey = state.outerContext ? buildDialogueKey(state.outerContext) : null;
      } catch {
        state.dialogueKey = null;
      }
      return state.dialogueKey;
    },
    getOuterContext(sessionId) {
      return sessionState(sessionId).outerContext;
    },
    remember(sessionId, record) {
      const state = sessionState(sessionId);
      const payload = { ...(record || {}) };
      if (!payload.dialogueKey && state.dialogueKey) payload.dialogueKey = state.dialogueKey;
      const entry = store.write(payload);
      if (typeof payload.text === 'string') state.lastMessage = payload.text;
      if (Array.isArray(payload.questions)) state.lastQuestions = payload.questions.slice();
      return entry;
    },
    recall(text, options) {
      return store.search(text, options);
    },
    planQuestion(sessionId, input) {
      const state = sessionState(sessionId);
      const merged = { ...(input || {}) };
      if (!merged.dialogueKey && state.dialogueKey) merged.dialogueKey = state.dialogueKey;
      if (!Array.isArray(merged.priorQuestions) || merged.priorQuestions.length === 0) {
        merged.priorQuestions = state.lastQuestions.slice();
      }
      return planQuestionStep(merged, store, cfg);
    },
    describe(sessionId) {
      const state = sessionState(sessionId);
      return describeOuterContext(state.outerContext, cfg.maxContextChars);
    },
    size() {
      return store.size();
    },
    clear() {
      store.clear();
      sessions.clear();
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.policy`,
      order: 40,
      text: 'Use the clarityCtxMemory context block to keep dialogue identity and retrieved memory consistent across turns. Reuse cached questions only when the retrieval similarity exceeds the configured threshold; otherwise prefer freshly generated, de-duplicated questions.',
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.dialogue`,
      order: 40,
      text: () => {
        const lines = [];
        for (const [sessionId, state] of sessions) {
          const described = describeOuterContext(state.outerContext, cfg.maxContextChars);
          if (!described) continue;
          lines.push(`- session ${sessionId}: ${described}`);
          if (state.lastMessage) {
            const trimmed = state.lastMessage.length > cfg.maxContextChars
              ? `${state.lastMessage.slice(0, cfg.maxContextChars)}…`
              : state.lastMessage;
            lines.push(`  last message: ${trimmed}`);
          }
          if (state.lastQuestions.length > 0) {
            lines.push(`  recent questions: ${state.lastQuestions.slice(0, cfg.maxQuestions).join(' | ')}`);
          }
        }
        if (lines.length === 0) return 'No dialogue context recorded yet.';
        return lines.join('\n');
      },
    });
  }

  return service;
}

export {
  NAME,
  PREFIX,
  DEFAULTS,
  normalizeConfig,
  ngramVector,
  cosineSimilarity,
  textSimilarity,
  buildDialogueKey,
  describeOuterContext,
  createMemoryStore,
  dedupeQuestions,
  selectMostRelevant,
  needsRegeneration,
  planQuestionStep,
};

export const name = NAME;
export const inject = ['systemPrompt'];
export { apply };
