// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'vc-rvq-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'vcRvqCtx';
const CODEBOOK_LEVELS = 8;
const CODEBOOK_SIZE = 32;
const EPS = 1e-12;
const TOKEN_PROTOCOL =
  'token-protocol: 8x32 residual-quantization codes expand the vocabulary at fixed positions ' +
  'and share the text token sequence';

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertVector(vec, label) {
  if (!Array.isArray(vec) || vec.length === 0) {
    throw new TypeError(`${label} must be a non-empty array`);
  }
  for (let i = 0; i < vec.length; i += 1) assertFiniteNumber(vec[i], `${label}[${i}]`);
  return vec;
}

function l2norm(vec) {
  let s = 0;
  for (let i = 0; i < vec.length; i += 1) s += vec[i] * vec[i];
  return Math.sqrt(s);
}

function sub(a, b) {
  const out = new Array(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = a[i] - b[i];
  return out;
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

function cosine(a, b) {
  const na = l2norm(a);
  const nb = l2norm(b);
  if (na < EPS || nb < EPS) return 0;
  return dot(a, b) / (na * nb);
}

/**
 * Deterministic RVQ encode: residual vector quantization against fixed codebooks.
 * codebooks: array of length L, each an array of K vectors of dimension d.
 * Returns { codes: number[L], residualNorm, reconstructionNorm }.
 */
export function rvqEncode(vector, codebooks) {
  assertVector(vector, 'vector');
  if (!Array.isArray(codebooks) || codebooks.length === 0) {
    throw new TypeError('codebooks must be a non-empty array');
  }
  const dim = vector.length;
  const codes = [];
  let residual = vector.slice();
  for (let l = 0; l < codebooks.length; l += 1) {
    const book = codebooks[l];
    if (!Array.isArray(book) || book.length === 0) {
      throw new TypeError(`codebooks[${l}] must be a non-empty array`);
    }
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let k = 0; k < book.length; k += 1) {
      const entry = book[k];
      if (!Array.isArray(entry) || entry.length !== dim) {
        throw new TypeError(`codebooks[${l}][${k}] must have length ${dim}`);
      }
      let d = 0;
      for (let i = 0; i < dim; i += 1) {
        assertFiniteNumber(entry[i], `codebooks[${l}][${k}][${i}]`);
        const diff = residual[i] - entry[i];
        d += diff * diff;
      }
      if (d < bestDist) {
        bestDist = d;
        bestIdx = k;
      }
    }
    if (bestIdx < 0) throw new Error(`no codebook entry selected at level ${l}`);
    codes.push(bestIdx);
    residual = sub(residual, book[bestIdx]);
  }
  return {
    codes,
    residualNorm: l2norm(residual),
    reconstructionNorm: l2norm(sub(vector, residual)),
  };
}

/**
 * Group-level aggregation: majority vote per level across a set of cell code tuples.
 * Returns { codes, support } where support[l] is the fraction of cells agreeing.
 */
export function groupLevelCodes(cellCodes) {
  if (!Array.isArray(cellCodes) || cellCodes.length === 0) {
    throw new TypeError('cellCodes must be a non-empty array');
  }
  const levels = cellCodes[0].length;
  if (levels === 0) throw new TypeError('cellCodes entries must be non-empty');
  for (const tuple of cellCodes) {
    if (!Array.isArray(tuple) || tuple.length !== levels) {
      throw new TypeError('all cell code tuples must share the same length');
    }
    for (const c of tuple) {
      if (!Number.isInteger(c) || c < 0) throw new TypeError('codes must be non-negative integers');
    }
  }
  const codes = [];
  const support = [];
  for (let l = 0; l < levels; l += 1) {
    const counts = new Map();
    for (const tuple of cellCodes) {
      const c = tuple[l];
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    let bestCode = -1;
    let bestCount = -1;
    for (const [code, count] of [...counts.entries()].sort((a, b) => a[0] - b[0])) {
      if (count > bestCount) {
        bestCount = count;
        bestCode = code;
      }
    }
    codes.push(bestCode);
    support.push(bestCount / cellCodes.length);
  }
  return { codes, support };
}

/**
 * Balanced exemplar retrieval: rank candidates by cosine similarity to query,
 * then guarantee at least minMinority entries of the minority outcome label
 * before filling the remaining slots by similarity (paper Methods: top-6 balanced
 * strategy, at least two minority-class exemplars).
 *
 * The minority class is the one with fewer candidates. When both classes have the
 * same size the tie is resolved towards the class whose best candidate ranks lower,
 * because a pure similarity ranking is the one that would crowd that class out.
 */
export function balancedRetrieve(queryVec, candidates, options = {}) {
  assertVector(queryVec, 'queryVec');
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new TypeError('candidates must be a non-empty array');
  }
  const topK = options.topK === undefined ? 6 : options.topK;
  const minMinority = options.minMinority === undefined ? 2 : options.minMinority;
  if (!Number.isInteger(topK) || topK <= 0) throw new TypeError('topK must be a positive integer');
  if (!Number.isInteger(minMinority) || minMinority < 0) {
    throw new TypeError('minMinority must be a non-negative integer');
  }
  const scored = candidates.map((c, idx) => {
    if (!c || typeof c !== 'object') throw new TypeError(`candidates[${idx}] must be an object`);
    if (c.label !== 'BETTER' && c.label !== 'WORSE') {
      throw new TypeError(`candidates[${idx}].label must be BETTER or WORSE`);
    }
    assertVector(c.vector, `candidates[${idx}].vector`);
    if (c.vector.length !== queryVec.length) {
      throw new TypeError(`candidates[${idx}].vector length mismatch`);
    }
    return { idx, label: c.label, sim: cosine(queryVec, c.vector), ref: c };
  });
  scored.sort((a, b) => (b.sim - a.sim) || (a.idx - b.idx));

  const better = scored.filter((s) => s.label === 'BETTER');
  const worse = scored.filter((s) => s.label === 'WORSE');
  let minority;
  if (better.length !== worse.length) {
    minority = better.length < worse.length ? better : worse;
  } else {
    const bestBetter = better.length ? better[0].sim : -Infinity;
    const bestWorse = worse.length ? worse[0].sim : -Infinity;
    minority = bestWorse <= bestBetter ? worse : better;
  }
  const majority = minority === better ? worse : better;

  const limit = Math.min(topK, scored.length);
  const minorityQuota = Math.min(minMinority, minority.length, limit);
  const picked = [];
  const pickedIdx = new Set();
  const take = (list, n) => {
    let taken = 0;
    for (const s of list) {
      if (taken >= n) break;
      if (pickedIdx.has(s.idx)) continue;
      picked.push(s);
      pickedIdx.add(s.idx);
      taken += 1;
    }
    return taken;
  };
  take(minority, minorityQuota);
  take(scored, limit - picked.length);
  if (picked.length < limit) take(majority, limit - picked.length);
  picked.sort((a, b) => (b.sim - a.sim) || (a.idx - b.idx));
  return picked.map((s) => ({ label: s.label, similarity: s.sim, ref: s.ref }));
}

/**
 * Build a few-shot prompt skeleton from structured context parts.
 * Returns a deterministic string; no model call.
 */
export function buildFewShotPrompt(parts) {
  if (!parts || typeof parts !== 'object') throw new TypeError('parts must be an object');
  const {
    baselineGroupCodes,
    perturbationExemplars = [],
    drugTargets = [],
    drugPathways = [],
    contextCue = '',
    moduleGenes = [],
    moduleDirection = '',
    referenceCompounds = [],
  } = parts;
  if (!Array.isArray(baselineGroupCodes) || baselineGroupCodes.length === 0) {
    throw new TypeError('baselineGroupCodes must be a non-empty array');
  }
  for (const c of baselineGroupCodes) {
    if (!Number.isInteger(c) || c < 0) throw new TypeError('baselineGroupCodes must be non-negative integers');
  }
  if (moduleDirection !== 'aged-up' && moduleDirection !== 'aged-down') {
    throw new TypeError('moduleDirection must be aged-up or aged-down');
  }
  const lines = [];
  lines.push(`[baseline-cell] RVQ=${baselineGroupCodes.map((c) => `<rvq${c}>`).join('')}`);
  if (contextCue) lines.push(`[context] ${String(contextCue)}`);
  if (drugTargets.length) lines.push(`[targets] ${drugTargets.map(String).join(', ')}`);
  if (drugPathways.length) lines.push(`[pathways] ${drugPathways.map(String).join(', ')}`);
  lines.push(`[module] direction=${moduleDirection} genes=${moduleGenes.map(String).join(', ')}`);
  for (const ex of perturbationExemplars) {
    if (!ex || typeof ex !== 'object') throw new TypeError('perturbationExemplars entries must be objects');
    lines.push(`[exemplar] ${String(ex.name || 'unnamed')} -> ${String(ex.effect || 'unknown')}`);
  }
  for (const rc of referenceCompounds) {
    if (!rc || typeof rc !== 'object') throw new TypeError('referenceCompounds entries must be objects');
    if (rc.label !== 'BETTER' && rc.label !== 'WORSE') {
      throw new TypeError('referenceCompounds label must be BETTER or WORSE');
    }
    lines.push(`[reference] ${String(rc.name || 'unnamed')} label=${rc.label}`);
  }
  lines.push('[task] return decision (BETTER|WORSE), confidence 1-10, one-sentence rationale');
  return lines.join('\n');
}

/**
 * Parse a model reply of the form: DECISION: BETTER / CONFIDENCE: 7 / RATIONALE: ...
 * All three fields are mandatory; confidence must be within 1-10.
 */
export function parseDecision(reply) {
  if (typeof reply !== 'string' || reply.trim() === '') {
    throw new TypeError('reply must be a non-empty string');
  }
  const decisionMatch = reply.match(/DECISION\s*:\s*(BETTER|WORSE)/i);
  const confMatch = reply.match(/CONFIDENCE\s*:\s*(\d+(?:\.\d+)?)/i);
  const rationaleMatch = reply.match(/RATIONALE\s*:\s*([^\n]+)/i);
  if (!decisionMatch) throw new Error('missing DECISION field');
  if (!confMatch) throw new Error('missing CONFIDENCE field');
  const confidence = Number(confMatch[1]);
  if (!Number.isFinite(confidence) || confidence < 1 || confidence > 10) {
    throw new RangeError('confidence must be within 1-10');
  }
  if (!rationaleMatch || rationaleMatch[1].trim() === '') throw new Error('missing RATIONALE field');
  return {
    decision: decisionMatch[1].toUpperCase(),
    confidence,
    rationale: rationaleMatch[1].trim(),
  };
}

/**
 * Deterministic codebook construction from a seed string, so tests and runtime
 * checks can build reproducible codebooks without external files.
 */
export function buildDeterministicCodebooks(seed, levels, size, dim) {
  if (typeof seed !== 'string' || seed === '') throw new TypeError('seed must be a non-empty string');
  if (!Number.isInteger(levels) || levels <= 0) throw new TypeError('levels must be a positive integer');
  if (!Number.isInteger(size) || size <= 0) throw new TypeError('size must be a positive integer');
  if (!Number.isInteger(dim) || dim <= 0) throw new TypeError('dim must be a positive integer');
  const books = [];
  for (let l = 0; l < levels; l += 1) {
    const book = [];
    for (let k = 0; k < size; k += 1) {
      const digest = createHash('sha256').update(`${seed}|${l}|${k}`).digest();
      const vec = new Array(dim);
      for (let i = 0; i < dim; i += 1) {
        const byte = digest[i % digest.length];
        vec[i] = (byte / 255) * 2 - 1;
      }
      book.push(vec);
    }
    books.push(book);
  }
  return books;
}

/**
 * Summarize memory state for prompt injection.
 */
export function summarizeMemoryState(state) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  const {
    codebookLevels = CODEBOOK_LEVELS,
    codebookSize = CODEBOOK_SIZE,
    exemplarPoolSize = 0,
    lastPromptLines = 0,
    lastDecision = null,
  } = state;
  const parts = [
    `codebooks=${codebookLevels}x${codebookSize}`,
    `exemplarPool=${exemplarPoolSize}`,
    `lastPromptLines=${lastPromptLines}`,
  ];
  if (lastDecision) {
    parts.push(`lastDecision=${lastDecision.decision}@${lastDecision.confidence}`);
  }
  return parts.join(' ');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const state = {
    codebookLevels: config.codebookLevels || CODEBOOK_LEVELS,
    codebookSize: config.codebookSize || CODEBOOK_SIZE,
    exemplarPoolSize: 0,
    lastPromptLines: 0,
    lastDecision: null,
  };

  const service = {
    encode(vector, codebooks) {
      return rvqEncode(vector, codebooks);
    },
    groupCodes(cellCodes) {
      return groupLevelCodes(cellCodes);
    },
    retrieve(queryVec, candidates, options) {
      const picked = balancedRetrieve(queryVec, candidates, options);
      state.exemplarPoolSize = candidates.length;
      return picked;
    },
    buildPrompt(parts) {
      const prompt = buildFewShotPrompt(parts);
      state.lastPromptLines = prompt.split('\n').length;
      return prompt;
    },
    recordDecision(reply) {
      const parsed = parseDecision(reply);
      state.lastDecision = parsed;
      return parsed;
    },
    snapshot() {
      return { ...state, lastDecision: state.lastDecision ? { ...state.lastDecision } : null };
    },
  };

  ctx.provide(`${PREFIX}Memory`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}-state`,
    order: 40,
    text: () => `[vc-rvq-context-memory] ${summarizeMemoryState(state)} | ${TOKEN_PROTOCOL}`,
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}-protocol`,
    order: 41,
    required: true,
    text: () =>
      'Cell state is represented as 8 ordered residual-quantization codes (codebook size 32) ' +
      'sharing the token sequence with text. Few-shot prompts must include baseline group codes, ' +
      'retrieved perturbation exemplars, drug targets/pathways, module genes with aging direction, ' +
      'and class-balanced reference compounds carrying their observed better / worse outcome labels.',
  });

  return service;
}