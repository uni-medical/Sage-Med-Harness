// LOCKED: false
// LOCKED: false
export const name = 'glean-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'glean-context';
const CONTEXT_NAME = `${PREFIX}:guideline-evidence`;
const SERVICE_NAME = 'gleanContextMemory';
const DEFAULT_TOP_K = 3;
const DEFAULT_MAX_STEPS = 64;

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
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

export function tokenizeTitle(title) {
  assertString(title, 'title');
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

export function keywordScore(title, query) {
  assertString(title, 'title');
  assertString(query, 'query');
  const titleTokens = new Set(tokenizeTitle(title));
  const queryTokens = tokenizeTitle(query);
  if (queryTokens.length === 0) {
    return 0;
  }
  const uniqueQuery = Array.from(new Set(queryTokens));
  let hits = 0;
  for (const token of uniqueQuery) {
    if (titleTokens.has(token)) {
      hits += 1;
    }
  }
  return hits / uniqueQuery.length;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('vectors must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('vectors must have equal length');
  }
  if (a.length === 0) {
    throw new RangeError('vectors must be non-empty');
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = assertFiniteNumber(a[i], `a[${i}]`);
    const y = assertFiniteNumber(b[i], `b[${i}]`);
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function normalizeGuideline(guideline, index) {
  if (guideline === null || typeof guideline !== 'object') {
    throw new TypeError(`guidelines[${index}] must be an object`);
  }
  const id = assertString(guideline.id, `guidelines[${index}].id`);
  const title = assertString(guideline.title, `guidelines[${index}].title`);
  const body = guideline.body === undefined ? '' : assertString(guideline.body, `guidelines[${index}].body`);
  const tags = guideline.tags === undefined ? [] : guideline.tags;
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) {
    throw new TypeError(`guidelines[${index}].tags must be a string array`);
  }
  let embedding = null;
  if (guideline.embedding !== undefined && guideline.embedding !== null) {
    if (!Array.isArray(guideline.embedding) || guideline.embedding.length === 0) {
      throw new TypeError(`guidelines[${index}].embedding must be a non-empty array`);
    }
    embedding = guideline.embedding.map((value, j) => assertFiniteNumber(value, `guidelines[${index}].embedding[${j}]`));
  }
  return { id, title, body, tags: tags.slice(), embedding };
}

export function rankGuidelines(guidelines, query, options = {}) {
  if (!Array.isArray(guidelines)) {
    throw new TypeError('guidelines must be an array');
  }
  assertString(query, 'query');
  const queryEmbedding = options.queryEmbedding === undefined ? null : options.queryEmbedding;
  if (queryEmbedding !== null && (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0)) {
    throw new TypeError('queryEmbedding must be a non-empty array when provided');
  }
  const normalized = guidelines.map(normalizeGuideline);
  const scored = normalized.map((guideline) => {
    const kw = keywordScore(guideline.title, query);
    let sim = null;
    if (queryEmbedding !== null && guideline.embedding !== null) {
      sim = cosineSimilarity(queryEmbedding, guideline.embedding);
    }
    return { guideline, keywordScore: kw, similarity: sim };
  });
  scored.sort((left, right) => {
    if (right.keywordScore !== left.keywordScore) {
      return right.keywordScore - left.keywordScore;
    }
    const leftSim = left.similarity === null ? -Infinity : left.similarity;
    const rightSim = right.similarity === null ? -Infinity : right.similarity;
    if (rightSim !== leftSim) {
      return rightSim - leftSim;
    }
    return left.guideline.id < right.guideline.id ? -1 : left.guideline.id > right.guideline.id ? 1 : 0;
  });
  return scored.map((entry) => ({
    id: entry.guideline.id,
    title: entry.guideline.title,
    body: entry.guideline.body,
    tags: entry.guideline.tags.slice(),
    keywordScore: entry.keywordScore,
    similarity: entry.similarity,
  }));
}

export function retrieveGuidelines(guidelines, query, options = {}) {
  if (!Array.isArray(guidelines)) {
    throw new TypeError('guidelines must be an array');
  }
  assertString(query, 'query');
  const topK = options.topK === undefined ? DEFAULT_TOP_K : assertPositiveInt(options.topK, 'topK');
  const ranked = rankGuidelines(guidelines, query, { queryEmbedding: options.queryEmbedding });
  return ranked.slice(0, topK);
}

export function buildStepContext(step, guidelines) {
  if (step === null || typeof step !== 'object') {
    throw new TypeError('step must be an object');
  }
  const index = step.index === undefined ? 0 : assertFiniteNumber(step.index, 'step.index');
  const observation = step.observation === undefined ? '' : assertString(step.observation, 'step.observation');
  const action = step.action === undefined ? '' : assertString(step.action, 'step.action');
  const history = step.history === undefined ? [] : step.history;
  if (!Array.isArray(history)) {
    throw new TypeError('step.history must be an array');
  }
  const historyLines = history.map((item, i) => {
    if (item === null || typeof item !== 'object') {
      throw new TypeError(`step.history[${i}] must be an object`);
    }
    const obs = item.observation === undefined ? '' : assertString(item.observation, `step.history[${i}].observation`);
    const act = item.action === undefined ? '' : assertString(item.action, `step.history[${i}].action`);
    return `- step ${i + 1}: observation=${obs || '(none)'} | action=${act || '(none)'}`;
  });
  if (!Array.isArray(guidelines)) {
    throw new TypeError('guidelines must be an array');
  }
  const guidelineLines = guidelines.map((guideline, i) => {
    if (guideline === null || typeof guideline !== 'object') {
      throw new TypeError(`guidelines[${i}] must be an object`);
    }
    const title = assertString(guideline.title, `guidelines[${i}].title`);
    const body = guideline.body === undefined ? '' : assertString(guideline.body, `guidelines[${i}].body`);
    return `### ${title}\n${body || '(no body provided)'}`;
  });
  const parts = [];
  parts.push(`Current step index: ${index}`);
  parts.push('Diagnosis so far (prior steps):');
  parts.push(historyLines.length > 0 ? historyLines.join('\n') : '- (no prior steps)');
  parts.push('Current step:');
  parts.push(`Observation(s): ${observation || '(none)'}`);
  parts.push(`Rationale & Action: ${action || '(none)'}`);
  parts.push('Reference guideline(s):');
  parts.push(guidelineLines.length > 0 ? guidelineLines.join('\n') : '(no guideline retrieved)');
  return parts.join('\n');
}

export function expandGuidelines(ranked, usedIds, count = 1) {
  if (!Array.isArray(ranked)) {
    throw new TypeError('ranked must be an array');
  }
  const used = new Set(Array.isArray(usedIds) ? usedIds.map((id) => assertString(id, 'usedIds[]')) : []);
  const limit = assertPositiveInt(count, 'count');
  const picked = [];
  for (const entry of ranked) {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('ranked entries must be objects');
    }
    const id = assertString(entry.id, 'ranked[].id');
    if (used.has(id)) {
      continue;
    }
    picked.push(entry);
    if (picked.length >= limit) {
      break;
    }
  }
  return picked;
}

export function normalizeLabel(value) {
  assertString(value, 'label');
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .join(' ');
}

/**
 * True when a diagnosis label denotes the same condition as a reference label.
 * Free-text answers ("acute diverticulitis") must match a disease tag
 * ("diverticulitis"), otherwise the answer's own guideline would be used as
 * counter-evidence (paper requires a competing outcome y' != y).
 */
export function labelMatches(label, reference) {
  const left = normalizeLabel(label);
  const right = normalizeLabel(reference);
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  if (left === right) {
    return true;
  }
  const leftTokens = left.split(' ');
  const rightTokens = right.split(' ');
  if (leftTokens.length === 1 && rightTokens.includes(left)) {
    return true;
  }
  if (rightTokens.length === 1 && leftTokens.includes(right)) {
    return true;
  }
  return false;
}

export function competitiveGuidelines(guidelines, answer, competitors, topK = 2) {
  if (!Array.isArray(guidelines)) {
    throw new TypeError('guidelines must be an array');
  }
  assertString(answer, 'answer');
  if (!Array.isArray(competitors)) {
    throw new TypeError('competitors must be an array');
  }
  const limit = assertPositiveInt(topK, 'topK');
  const normalizedAnswer = normalizeLabel(answer);
  const competitorSet = new Set(
    competitors
      .map((value, i) => normalizeLabel(assertString(value, `competitors[${i}]`)))
      .filter((value) => value.length > 0 && !labelMatches(value, normalizedAnswer)),
  );
  const picked = [];
  for (const raw of guidelines) {
    const guideline = normalizeGuideline(raw, picked.length);
    const tags = guideline.tags.map((tag) => normalizeLabel(tag)).filter((tag) => tag.length > 0);
    const matchesCompetitor = tags.some((tag) =>
      Array.from(competitorSet).some((competitor) => labelMatches(tag, competitor)),
    );
    const matchesAnswer = tags.some((tag) => labelMatches(tag, normalizedAnswer));
    if (matchesCompetitor && !matchesAnswer) {
      picked.push({ id: guideline.id, title: guideline.title, body: guideline.body, tags: guideline.tags.slice() });
      if (picked.length >= limit) {
        break;
      }
    }
  }
  return picked;
}

export function createContextMemoryService(options = {}) {
  const topK = options.topK === undefined ? DEFAULT_TOP_K : assertPositiveInt(options.topK, 'topK');
  const maxSteps = options.maxSteps === undefined ? DEFAULT_MAX_STEPS : assertPositiveInt(options.maxSteps, 'maxSteps');
  let guidelines = [];
  let answer = null;
  let rankedAll = [];
  let ranked = [];
  let steps = [];
  let usedIds = new Set();
  let expansions = [];
  let competitors = [];

  function registerGuidelines(list) {
    if (!Array.isArray(list)) {
      throw new TypeError('guidelines must be an array');
    }
    guidelines = list.map(normalizeGuideline);
    rankedAll = [];
    ranked = [];
    usedIds = new Set();
    expansions = [];
    return guidelines.length;
  }

  function recordAnswer(nextAnswer, queryEmbedding = null) {
    answer = assertString(nextAnswer, 'answer');
    // Keep the full library ranking: active verification (guideline expansion)
    // must reach guidelines ranked below the retrieved top-K.
    rankedAll = rankGuidelines(guidelines, answer, { queryEmbedding });
    ranked = rankedAll.slice(0, topK);
    usedIds = new Set(ranked.map((entry) => entry.id));
    expansions = [];
    return ranked.map((entry) => entry.id);
  }

  function recordStep(step) {
    if (step === null || typeof step !== 'object') {
      throw new TypeError('step must be an object');
    }
    if (steps.length >= maxSteps) {
      throw new RangeError(`step budget exceeded (maxSteps=${maxSteps})`);
    }
    const observation = step.observation === undefined ? '' : assertString(step.observation, 'step.observation');
    const action = step.action === undefined ? '' : assertString(step.action, 'step.action');
    const alignment = step.alignment === undefined ? null : assertUnitInterval(step.alignment, 'step.alignment');
    steps.push({ observation, action, alignment });
    return steps.length;
  }

  function setCompetitors(list) {
    if (!Array.isArray(list)) {
      throw new TypeError('competitors must be an array');
    }
    competitors = list.map((value, i) => assertString(value, `competitors[${i}]`));
    return competitors.slice();
  }

  function retrieveForAnswer(nextAnswer, queryEmbedding = null) {
    return recordAnswer(nextAnswer, queryEmbedding);
  }

  function stepContext(index) {
    const position = index === undefined ? steps.length - 1 : assertFiniteNumber(index, 'index');
    if (position < 0 || position >= steps.length) {
      throw new RangeError('step index out of range');
    }
    const current = steps[position];
    const history = steps.slice(0, position).map((entry) => ({ observation: entry.observation, action: entry.action }));
    return buildStepContext(
      { index: position, observation: current.observation, action: current.action, history },
      ranked,
    );
  }

  function expand(count = 1) {
    const picked = expandGuidelines(rankedAll, Array.from(usedIds), count);
    for (const entry of picked) {
      usedIds.add(entry.id);
      expansions.push(entry.id);
    }
    return picked.map((entry) => entry.id);
  }

  function competitive(topKCompetitive = 2) {
    if (answer === null) {
      throw new Error('answer must be recorded before competitive retrieval');
    }
    return competitiveGuidelines(guidelines, answer, competitors, topKCompetitive);
  }

  function snapshot() {
    return {
      answer,
      guidelineCount: guidelines.length,
      rankedIds: ranked.map((entry) => entry.id),
      usedIds: Array.from(usedIds),
      expansions: expansions.slice(),
      stepCount: steps.length,
      competitors: competitors.slice(),
    };
  }

  function renderContext() {
    const lines = [];
    lines.push('GLEAN guideline-grounded verification context (deterministic retrieval, no model calls).');
    if (answer === null) {
      lines.push('No final answer recorded yet; no guideline retrieved.');
    } else {
      lines.push(`Final answer under verification: ${answer}`);
      if (ranked.length === 0) {
        lines.push('Retrieved guidelines: (none)');
      } else {
        lines.push('Retrieved guidelines (ranked):');
        for (const entry of ranked) {
          lines.push(`- ${entry.id} | ${entry.title} | keywordScore=${entry.keywordScore.toFixed(3)}`);
        }
      }
      if (expansions.length > 0) {
        lines.push(`Expanded guideline ids: ${expansions.join(', ')}`);
      }
    }
    lines.push(`Recorded steps: ${steps.length}`);
    if (steps.length > 0) {
      const last = steps[steps.length - 1];
      lines.push(`Latest step observation: ${last.observation || '(none)'}`);
      lines.push(`Latest step action: ${last.action || '(none)'}`);
      if (last.alignment !== null) {
        lines.push(`Latest step alignment: ${last.alignment.toFixed(3)}`);
      }
    }
    return lines.join('\n');
  }

  return {
    registerGuidelines,
    recordAnswer,
    recordStep,
    setCompetitors,
    retrieveForAnswer,
    stepContext,
    expand,
    competitive,
    snapshot,
    renderContext,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  if (typeof ctx.systemPrompt !== 'object' || ctx.systemPrompt === null) {
    throw new Error('ctx.systemPrompt is required for contextMemory plugin');
  }
  if (typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('ctx.systemPrompt.context must be a function');
  }
  const service = createContextMemoryService(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => service.renderContext(),
  });
  return service;
}

export const __internal = {
  CONTEXT_NAME,
  SERVICE_NAME,
  DEFAULT_TOP_K,
  DEFAULT_MAX_STEPS,
};
