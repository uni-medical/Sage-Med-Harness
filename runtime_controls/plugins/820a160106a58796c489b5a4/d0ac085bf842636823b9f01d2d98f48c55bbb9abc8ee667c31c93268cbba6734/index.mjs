// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'marag-orchestrator';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'maragOrchestrator';
const SECTION_NAME = 'marag-orchestrator/state';
const SECTION_ORDER = 640;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertFunction(value, label) {
  if (typeof value !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
}

/**
 * Normalize a candidate conclusion for consensus comparison.
 * Deterministic: trims, lowercases, collapses internal whitespace.
 */
export function normalizeConclusion(text) {
  if (typeof text !== 'string') {
    throw new TypeError('conclusion must be a string');
  }
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Extract the conclusion of a candidate. Accepts either a plain string or an
 * object with a `conclusion` field. Returns normalized string.
 */
export function conclusionOf(candidate) {
  if (candidate == null) {
    throw new TypeError('candidate must not be null');
  }
  if (typeof candidate === 'string') {
    return normalizeConclusion(candidate);
  }
  if (typeof candidate === 'object' && typeof candidate.conclusion === 'string') {
    return normalizeConclusion(candidate.conclusion);
  }
  throw new TypeError('candidate must be a string or an object with a string conclusion');
}

/**
 * True when every candidate shares the same normalized conclusion.
 * Empty candidate list is NOT considered converged (nothing to agree on).
 */
export function hasConsensus(candidates) {
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  if (candidates.length === 0) return false;
  const first = conclusionOf(candidates[0]);
  for (let i = 1; i < candidates.length; i += 1) {
    if (conclusionOf(candidates[i]) !== first) return false;
  }
  return true;
}

/**
 * Majority vote over candidates by normalized conclusion.
 * Ties broken deterministically by first appearance order.
 * Returns { conclusion, counts, total }.
 */
export function majorityVote(candidates) {
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  if (candidates.length === 0) {
    throw new TypeError('cannot vote over empty candidate list');
  }
  const counts = new Map();
  const order = [];
  for (const c of candidates) {
    const key = conclusionOf(c);
    if (!counts.has(key)) {
      counts.set(key, 0);
      order.push(key);
    }
    counts.set(key, counts.get(key) + 1);
  }
  let best = order[0];
  let bestCount = counts.get(best);
  for (const key of order) {
    const n = counts.get(key);
    if (n > bestCount) {
      best = key;
      bestCount = n;
    }
  }
  return {
    conclusion: best,
    counts: Object.fromEntries(counts),
    total: candidates.length,
  };
}

/**
 * Rank candidates by score descending. Stable for equal scores (original order).
 * scorer: async (candidate, index) => number
 */
export async function rankCandidates(candidates, scorer) {
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  assertFunction(scorer, 'scorer');
  const scored = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const raw = await scorer(candidates[i], i);
    const score = Number(raw);
    if (!Number.isFinite(score)) {
      throw new TypeError(`scorer returned non-finite score for index ${i}`);
    }
    scored.push({ candidate: candidates[i], score, index: i });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return scored.map((s) => ({ candidate: s.candidate, score: s.score }));
}

/**
 * Merge document lists, deduplicating by a stable key.
 * keyOf: (doc) => string, defaults to JSON.stringify.
 */
export function mergeDocuments(documentLists, keyOf) {
  if (!Array.isArray(documentLists)) {
    throw new TypeError('documentLists must be an array');
  }
  const keyFn = keyOf == null ? (d) => JSON.stringify(d) : keyOf;
  assertFunction(keyFn, 'keyOf');
  const seen = new Set();
  const out = [];
  for (const list of documentLists) {
    if (!Array.isArray(list)) {
      throw new TypeError('each document list must be an array');
    }
    for (const doc of list) {
      const key = keyFn(doc);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(doc);
    }
  }
  return out;
}

/**
 * Core refinement loop. Pure orchestration over injected async functions.
 *
 * options:
 *   instruction: string (I)
 *   query: string (q)
 *   maxRounds: positive int (T)
 *   candidateCount: positive int (N)
 *   queryCount: positive int (K)
 *   solver: async ({instruction, query, documents, history, round}) => candidate[]
 *   conflictQueries: async ({instruction, query, candidates, round}) => string[]
 *   retriever: async (queryText) => document[]
 *   scorer: async (candidate, index) => number
 *   documentKey: optional (doc) => string
 *   onRound: optional (snapshot) => void
 */
export async function runRefinementLoop(options) {
  if (options == null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const {
    instruction,
    query,
    maxRounds,
    candidateCount,
    queryCount,
    solver,
    conflictQueries,
    retriever,
    scorer,
    documentKey,
    onRound,
  } = options;

  assertNonEmptyString(instruction, 'instruction');
  assertNonEmptyString(query, 'query');
  assertPositiveInt(maxRounds, 'maxRounds');
  assertPositiveInt(candidateCount, 'candidateCount');
  assertPositiveInt(queryCount, 'queryCount');
  assertFunction(solver, 'solver');
  assertFunction(conflictQueries, 'conflictQueries');
  assertFunction(retriever, 'retriever');
  assertFunction(scorer, 'scorer');
  if (onRound != null) assertFunction(onRound, 'onRound');

  let documents = [];
  let history = [];
  let lastCandidates = [];
  let rounds = 0;
  let stopReason = 'max-rounds';

  for (let round = 1; round <= maxRounds; round += 1) {
    rounds = round;
    const candidates = await solver({
      instruction,
      query,
      documents,
      history,
      round,
    });
    if (!Array.isArray(candidates) || candidates.length === 0) {
      throw new TypeError(`solver returned no candidates at round ${round}`);
    }
    lastCandidates = candidates;

    if (hasConsensus(candidates)) {
      stopReason = 'consensus';
      if (onRound) {
        onRound({ round, candidates, documents, history, stopReason });
      }
      break;
    }

    const queries = await conflictQueries({
      instruction,
      query,
      candidates,
      round,
    });
    if (!Array.isArray(queries)) {
      throw new TypeError(`conflictQueries must return an array at round ${round}`);
    }
    const limitedQueries = queries.slice(0, queryCount);
    const retrieved = [];
    for (const q of limitedQueries) {
      assertNonEmptyString(q, 'retrieval query');
      const docs = await retriever(q);
      if (!Array.isArray(docs)) {
        throw new TypeError('retriever must return an array of documents');
      }
      retrieved.push(docs);
    }
    documents = mergeDocuments([documents, ...retrieved], documentKey);

    const ranked = await rankCandidates(candidates, scorer);
    history = ranked;

    if (onRound) {
      onRound({ round, candidates, documents, history, stopReason: null });
    }
  }

  const vote = majorityVote(lastCandidates);
  return {
    answer: vote.conclusion,
    vote,
    rounds,
    stopReason,
    documents,
    history,
    candidates: lastCandidates,
  };
}

/**
 * Build a short human-readable state summary for prompt injection.
 */
export function describeState(state) {
  if (state == null || typeof state !== 'object') {
    return 'marag-orchestrator: idle (no refinement run yet)';
  }
  const parts = [];
  parts.push(`rounds=${state.rounds ?? 0}`);
  parts.push(`stopReason=${state.stopReason ?? 'running'}`);
  parts.push(`documents=${Array.isArray(state.documents) ? state.documents.length : 0}`);
  parts.push(`history=${Array.isArray(state.history) ? state.history.length : 0}`);
  if (state.answer != null) parts.push(`answer=${state.answer}`);
  return `marag-orchestrator: ${parts.join(' ')}`;
}

export function apply(ctx, config = {}) {
  if (ctx == null || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const maxRounds = config.maxRounds ?? 4;
  const candidateCount = config.candidateCount ?? 4;
  const queryCount = config.queryCount ?? 4;
  assertPositiveInt(maxRounds, 'config.maxRounds');
  assertPositiveInt(candidateCount, 'config.candidateCount');
  assertPositiveInt(queryCount, 'config.queryCount');

  const state = {
    runId: null,
    rounds: 0,
    stopReason: null,
    documents: [],
    history: [],
    answer: null,
  };

  const service = {
    defaults: { maxRounds, candidateCount, queryCount },
    getState() {
      return {
        runId: state.runId,
        rounds: state.rounds,
        stopReason: state.stopReason,
        documents: state.documents.slice(),
        history: state.history.slice(),
        answer: state.answer,
      };
    },
    async run(overrides = {}) {
      const merged = {
        maxRounds,
        candidateCount,
        queryCount,
        ...overrides,
      };
      state.runId = randomUUID();
      state.rounds = 0;
      state.stopReason = null;
      state.documents = [];
      state.history = [];
      state.answer = null;
      const result = await runRefinementLoop({
        ...merged,
        onRound: (snapshot) => {
          state.rounds = snapshot.round;
          state.documents = snapshot.documents;
          state.history = snapshot.history;
          if (snapshot.stopReason) state.stopReason = snapshot.stopReason;
          if (typeof merged.onRound === 'function') merged.onRound(snapshot);
        },
      });
      state.rounds = result.rounds;
      state.stopReason = result.stopReason;
      state.documents = result.documents;
      state.history = result.history;
      state.answer = result.answer;
      return result;
    },
  };

  ctx.provide(SERVICE_KEY, service);

  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: () => describeState(service.getState()),
    }),
  );

  return service;
}