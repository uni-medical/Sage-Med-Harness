// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'chatdrug-redf-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'chatdrugRedf';
const CONTEXT_NAME = `${PREFIX}:memory`;
const SECTION_NAME = `${PREFIX}:instructions`;

// ---------- pure logic: similarity ----------

const AA_ALPHABET = 'IVLFCMAGTSWYPHEQKRD';

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

// Levenshtein distance (iterative, O(min(n,m)) memory).
export function levenshtein(a, b) {
  assertNonEmptyString(a, 'a');
  assertNonEmptyString(b, 'b');
  if (a === b) return 0;
  const s = a.length <= b.length ? a : b;
  const t = a.length <= b.length ? b : a;
  let prev = new Array(s.length + 1);
  let curr = new Array(s.length + 1);
  for (let i = 0; i <= s.length; i += 1) prev[i] = i;
  for (let j = 1; j <= t.length; j += 1) {
    curr[0] = j;
    for (let i = 1; i <= s.length; i += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[i] = Math.min(prev[i] + 1, curr[i - 1] + 1, prev[i - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[s.length];
}

// Normalized Levenshtein similarity in [0,1].
export function levenshteinSimilarity(a, b) {
  assertNonEmptyString(a, 'a');
  assertNonEmptyString(b, 'b');
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

// Deterministic character n-gram fingerprint (bag of hashed n-grams).
// Not a chemical fingerprint; a stable structural proxy for SMILES strings.
export function ngramFingerprint(text, n = 3) {
  assertNonEmptyString(text, 'text');
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError('n must be a positive integer');
  }
  const grams = new Map();
  if (text.length < n) {
    grams.set(text, 1);
  } else {
    for (let i = 0; i + n <= text.length; i += 1) {
      const g = text.slice(i, i + n);
      grams.set(g, (grams.get(g) || 0) + 1);
    }
  }
  return grams;
}

// Tanimoto over n-gram count vectors: sum(min)/sum(max).
export function tanimotoSimilarity(a, b, n = 3) {
  assertNonEmptyString(a, 'a');
  assertNonEmptyString(b, 'b');
  const fa = ngramFingerprint(a, n);
  const fb = ngramFingerprint(b, n);
  let minSum = 0;
  let maxSum = 0;
  const keys = new Set([...fa.keys(), ...fb.keys()]);
  for (const k of keys) {
    const va = fa.get(k) || 0;
    const vb = fb.get(k) || 0;
    minSum += Math.min(va, vb);
    maxSum += Math.max(va, vb);
  }
  if (maxSum === 0) return 1;
  return minSum / maxSum;
}

// ---------- pure logic: retrieval ----------

// similarityFn(a, b) -> number in [0,1].
// feedbackFn(xIn, candidate, task) -> boolean.
// Returns {candidate, similarity} of the highest-similarity candidate that
// passes feedback, or null when none qualifies.
export function retrieveBest({ xIn, xCurrent, candidates, similarityFn, feedbackFn, task }) {
  assertNonEmptyString(xIn, 'xIn');
  assertNonEmptyString(xCurrent, 'xCurrent');
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  if (typeof similarityFn !== 'function') {
    throw new TypeError('similarityFn must be a function');
  }
  if (typeof feedbackFn !== 'function') {
    throw new TypeError('feedbackFn must be a function');
  }
  let best = null;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue;
    if (candidate === xCurrent) continue;
    let ok = false;
    try {
      ok = feedbackFn(xIn, candidate, task) === true;
    } catch {
      ok = false;
    }
    if (!ok) continue;
    const sim = similarityFn(xCurrent, candidate);
    if (typeof sim !== 'number' || Number.isNaN(sim)) continue;
    if (best === null || sim > best.similarity) {
      best = { candidate, similarity: sim };
    }
  }
  return best;
}

// ---------- pure logic: prompt rendering ----------

export function renderMemoryContext({ rounds, maxRounds = 2 }) {
  if (!Array.isArray(rounds)) {
    throw new TypeError('rounds must be an array');
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 0) {
    throw new RangeError('maxRounds must be a non-negative integer');
  }
  const recent = rounds.slice(-maxRounds);
  if (recent.length === 0) return '';
  const lines = [
    'Retrieval-and-domain-feedback memory (from prior conversation rounds):',
  ];
  for (const r of recent) {
    lines.push(
      `- Round ${r.round}: previous output "${r.xCurrent}" was rejected; ` +
        `a similar candidate satisfying the domain feedback is "${r.xRetrieved}" ` +
        `(similarity ${r.similarity.toFixed(3)}).`,
    );
  }
  lines.push(
    'Use these in-context pairs to propose a new candidate that is similar to the input and satisfies the task requirement.',
  );
  return lines.join('\n');
}

// ---------- plugin state ----------

function createState(config = {}) {
  const dataType = config.dataType === 'sequence' ? 'sequence' : 'molecule';
  const ngramSize = Number.isInteger(config.ngramSize) && config.ngramSize > 0 ? config.ngramSize : 3;
  const maxRounds = Number.isInteger(config.maxRounds) && config.maxRounds >= 0 ? config.maxRounds : 2;
  return {
    dataType,
    ngramSize,
    maxRounds,
    candidates: [],
    rounds: [],
    lastRetrieval: null,
  };
}

function similarityFor(state) {
  if (state.dataType === 'sequence') {
    return (a, b) => levenshteinSimilarity(a, b);
  }
  return (a, b) => tanimotoSimilarity(a, b, state.ngramSize);
}

function buildService(state) {
  return {
    get dataType() {
      return state.dataType;
    },
    setCandidates(list) {
      if (!Array.isArray(list)) throw new TypeError('candidates must be an array');
      state.candidates = list.filter((x) => typeof x === 'string' && x.length > 0);
      return state.candidates.length;
    },
    addCandidates(list) {
      if (!Array.isArray(list)) throw new TypeError('candidates must be an array');
      for (const x of list) {
        if (typeof x === 'string' && x.length > 0) state.candidates.push(x);
      }
      return state.candidates.length;
    },
    candidateCount() {
      return state.candidates.length;
    },
    retrieve({ xIn, xCurrent, feedbackFn, task }) {
      const result = retrieveBest({
        xIn,
        xCurrent,
        candidates: state.candidates,
        similarityFn: similarityFor(state),
        feedbackFn,
        task,
      });
      state.lastRetrieval = result;
      return result;
    },
    recordRound({ xCurrent, xRetrieved, similarity }) {
      assertNonEmptyString(xCurrent, 'xCurrent');
      assertNonEmptyString(xRetrieved, 'xRetrieved');
      if (typeof similarity !== 'number' || Number.isNaN(similarity)) {
        throw new TypeError('similarity must be a number');
      }
      state.rounds.push({
        round: state.rounds.length + 1,
        xCurrent,
        xRetrieved,
        similarity,
      });
      return state.rounds.length;
    },
    rounds() {
      return state.rounds.map((r) => ({ ...r }));
    },
    clearRounds() {
      state.rounds = [];
    },
    renderContext() {
      return renderMemoryContext({ rounds: state.rounds, maxRounds: state.maxRounds });
    },
  };
}

export function apply(ctx, config = {}) {
  const state = createState(config);
  const service = buildService(state);

  ctx.provide(`${PREFIX}Memory`, service);

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text:
      'Drug-editing context policy: when a prior candidate was rejected, prefer a new candidate that is similar to the input and satisfies the stated property requirement. Retrieved candidates are demonstrations, not ground truth.',
  });

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => service.renderContext(),
  });

  return service;
}
