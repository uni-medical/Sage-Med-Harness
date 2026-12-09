// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'cassia-orchestration';
export const inject = ['systemPrompt'];

const PREFIX = 'cassiaPipeline';
const DEFAULT_MAX_VALIDATION_ITERATIONS = 3;
const DEFAULT_MAX_BOOST_ITERATIONS = 5;
const DEFAULT_LOW_QUALITY_THRESHOLD = 75;
const DEFAULT_MAX_MARKERS = 50;

export const STAGES = Object.freeze([
  'annotate',
  'validate',
  'format',
  'score',
  'report',
]);

export const BOOST_STAGES = Object.freeze(['hypothesize', 'query', 'verify']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer, received ${String(value)}`);
  }
}

function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer, received ${String(value)}`);
  }
}

function normalizeLabel(value) {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/s$/, '');
}

function singleLine(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

/**
 * Deterministic marker-list preparation.
 * Truncates to `maxMarkers`, drops empty/non-string entries, de-duplicates
 * case-insensitively while preserving first-seen order and original casing.
 */
export function prepareMarkerList(markers, maxMarkers = DEFAULT_MAX_MARKERS) {
  assertPositiveInteger(maxMarkers, 'maxMarkers');
  if (!Array.isArray(markers)) {
    throw new TypeError('markers must be an array of strings');
  }
  const seen = new Set();
  const out = [];
  for (const raw of markers) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxMarkers) break;
  }
  return out;
}

/**
 * Validator consistency check: every key marker claimed by the annotator must
 * appear in the provided marker list, and the annotation label must be non-empty.
 * Returns { ok, reasons }.
 */
export function validateAnnotation(annotation, markerList) {
  if (!isPlainObject(annotation)) {
    throw new TypeError('annotation must be an object');
  }
  if (!Array.isArray(markerList)) {
    throw new TypeError('markerList must be an array');
  }
  const reasons = [];
  const label = typeof annotation.label === 'string' ? annotation.label.trim() : '';
  if (label.length === 0) {
    reasons.push('missing annotation label');
  }
  const keyMarkers = Array.isArray(annotation.keyMarkers) ? annotation.keyMarkers : [];
  if (keyMarkers.length === 0) {
    reasons.push('no key markers cited');
  }
  const available = new Set(markerList.map((m) => String(m).toLowerCase()));
  const missing = keyMarkers.filter((m) => !available.has(String(m).toLowerCase()));
  if (missing.length > 0) {
    reasons.push(`key markers absent from input list: ${missing.join(', ')}`);
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Decide the next pipeline action given the current stage and iteration state.
 * Pure function; the service uses it to drive transitions.
 */
export function nextStage(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const stage = state.stage;
  if (!STAGES.includes(stage)) {
    throw new TypeError(`unknown stage: ${String(stage)}`);
  }
  const validationIterations = state.validationIterations ?? 0;
  assertNonNegativeInteger(validationIterations, 'validationIterations');
  const maxValidationIterations = state.maxValidationIterations ?? DEFAULT_MAX_VALIDATION_ITERATIONS;
  assertPositiveInteger(maxValidationIterations, 'maxValidationIterations');

  if (stage === 'annotate') return 'validate';
  if (stage === 'validate') {
    if (state.validationPassed === true) return 'format';
    if (validationIterations >= maxValidationIterations) return 'format';
    return 'annotate';
  }
  if (stage === 'format') return 'score';
  if (stage === 'score') return 'report';
  return 'done';
}

/**
 * Quality-score gate: annotations below the threshold are flagged low quality
 * and become eligible for the Annotation Boost loop.
 */
export function shouldBoost(score, threshold = DEFAULT_LOW_QUALITY_THRESHOLD) {
  if (typeof score !== 'number' || Number.isNaN(score)) {
    throw new TypeError('score must be a number');
  }
  if (score < 0 || score > 100) {
    throw new RangeError('score must be within 0..100');
  }
  if (typeof threshold !== 'number' || Number.isNaN(threshold)) {
    throw new TypeError('threshold must be a number');
  }
  return score < threshold;
}

/**
 * Annotation Boost loop control: breadth-first hypothesis generation followed by
 * depth-first verification, bounded by maxIterations.
 */
export function boostStep(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const phase = state.phase;
  if (!BOOST_STAGES.includes(phase)) {
    throw new TypeError(`unknown boost phase: ${String(phase)}`);
  }
  const iterations = state.iterations ?? 0;
  assertNonNegativeInteger(iterations, 'iterations');
  const maxIterations = state.maxIterations ?? DEFAULT_MAX_BOOST_ITERATIONS;
  assertPositiveInteger(maxIterations, 'maxIterations');

  if (state.converged === true) return 'done';
  if (iterations >= maxIterations) return 'done';
  if (phase === 'hypothesize') return 'query';
  if (phase === 'query') return 'verify';
  return 'hypothesize';
}

/**
 * Mixed-population detection from a set of candidate labels: a cluster is
 * flagged mixed when two or more distinct normalized labels are reported.
 */
export function detectMixed(candidateLabels) {
  if (!Array.isArray(candidateLabels)) {
    throw new TypeError('candidateLabels must be an array');
  }
  const distinct = new Set();
  for (const label of candidateLabels) {
    const norm = normalizeLabel(label);
    if (norm.length > 0) distinct.add(norm);
  }
  return { mixed: distinct.size >= 2, distinctCount: distinct.size };
}

/**
 * Consensus similarity over repeated runs, following the paper's CSCL form:
 * weighted agreement on general type and subtype, including type inversions.
 * Returns a value in 0..1.
 */
export function consensusSimilarity(runs, weights = {}) {
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new TypeError('runs must be a non-empty array');
  }
  const wg = weights.general ?? 1;
  const ws = weights.subtype ?? 1;
  if (typeof wg !== 'number' || wg < 0) throw new TypeError('weights.general must be a non-negative number');
  if (typeof ws !== 'number' || ws < 0) throw new TypeError('weights.subtype must be a non-negative number');
  if (wg + ws === 0) throw new RangeError('weights must not both be zero');

  const generalCounts = new Map();
  const subtypeCounts = new Map();
  for (const run of runs) {
    if (!isPlainObject(run)) throw new TypeError('each run must be an object');
    const g = normalizeLabel(run.general);
    const s = normalizeLabel(run.subtype);
    if (g) generalCounts.set(g, (generalCounts.get(g) ?? 0) + 1);
    if (s) subtypeCounts.set(s, (subtypeCounts.get(s) ?? 0) + 1);
  }
  const topKey = (map) => {
    let best = null;
    let bestCount = -1;
    for (const [key, count] of map) {
      if (count > bestCount) {
        best = key;
        bestCount = count;
      }
    }
    return best;
  };
  const gc = topKey(generalCounts);
  const sc = topKey(subtypeCounts);

  let total = 0;
  for (const run of runs) {
    const g = normalizeLabel(run.general);
    const s = normalizeLabel(run.subtype);
    const gMatch = gc !== null && g === gc ? 1 : 0;
    const sMatch = sc !== null && s === sc ? 1 : 0;
    const inversion =
      (gc !== null && s === gc ? 1 : 0) + (sc !== null && g === sc ? 1 : 0);
    total += wg * gMatch + ws * sMatch + wg * ws * inversion;
  }
  const denom = runs.length * (wg + ws);
  const score = total / denom;
  return Math.max(0, Math.min(1, score));
}

/**
 * Formatting stage: on success only the final validated exchange is kept;
 * on failure the full conversation is retained for diagnostics.
 */
export function selectFormattingHistory(conversation, validationPassed) {
  if (!Array.isArray(conversation)) {
    throw new TypeError('conversation must be an array');
  }
  if (validationPassed === true) {
    return conversation.slice(-1);
  }
  return conversation.slice();
}

/**
 * Formatting mode names the paper's two Formatting states so callers can tell
 * them apart at runtime.
 */
export function formattingMode(validationPassed) {
  return validationPassed === true ? 'validated-exchange' : 'full-conversation';
}

/**
 * Latest non-empty Validator feedback recorded for a run, or '' when none.
 */
export function latestFeedback(run) {
  if (!isPlainObject(run) || !Array.isArray(run.conversation)) return '';
  for (let index = run.conversation.length - 1; index >= 0; index -= 1) {
    const entry = run.conversation[index];
    if (entry && entry.role === 'validator' && typeof entry.feedback === 'string' && entry.feedback.trim().length > 0) {
      return entry.feedback;
    }
  }
  return '';
}

const POLICY_HEADER = 'Orchestration policy (CASSIA-style sequential multi-agent pipeline):';

/**
 * Static policy lines. They depend only on configuration, never on run state.
 */
function policyLines(config) {
  return [
    POLICY_HEADER,
    '1. Annotate: produce a label with explicit reasoning and cited key markers.',
    '2. Validate: check marker/cell-type consistency; on failure return feedback to the annotator.',
    `   Maximum validation iterations: ${config.maxValidationIterations}.`,
    '3. Format: on success keep only the final validated exchange; on failure keep the full conversation for diagnostics.',
    '4. Score: assign a 0-100 quality score from the complete conversation history.',
    `5. Report: summarize the whole process. Scores below ${config.lowQualityThreshold} are flagged low quality.`,
    `Optional Annotation Boost: breadth-first hypothesis generation then depth-first verification, at most ${config.maxBoostIterations} iterations.`,
    `Marker lists are truncated to at most ${config.maxMarkers} entries.`,
  ];
}

/**
 * Live pipeline lines rendered from the current run on every assembly.
 * The stage and iteration counter are read from the service state, so a round
 * that advanced the pipeline changes the next model request.
 */
function stateLines(run, config) {
  if (!run) {
    return ['Pipeline state: idle (no active run); the next run starts at the annotate stage.'];
  }
  const verdict = run.validationPassed === true
    ? 'passed'
    : run.validationIterations > 0
      ? 'failed'
      : 'pending';
  const lines = [
    `Pipeline run: ${run.id}`,
    `Pipeline stage: ${run.stage}`,
    `Validation iteration: ${run.validationIterations}/${config.maxValidationIterations}`,
    `Validation verdict: ${verdict}`,
    `Annotation markers supplied: ${run.markerList.length}/${config.maxMarkers}`,
  ];
  if (run.species || run.tissue) {
    lines.push(`Annotation context: species=${run.species || 'unspecified'}, tissue=${run.tissue || 'unspecified'}`);
  }
  // Failure feedback is returned to the annotator only while the run is back in
  // the annotate stage; a passing validation must not re-send stale feedback.
  const feedback = run.stage === 'annotate' ? latestFeedback(run) : '';
  if (feedback) lines.push(`Latest validator feedback: ${singleLine(feedback)}`);
  if (typeof run.score === 'number') lines.push(`Quality score: ${run.score}/100`);
  if (run.formatting) {
    lines.push(`Formatting history: ${run.formatting.mode}, ${run.formatting.historyLength} exchange(s)`);
  }
  if (run.boost) {
    lines.push(`Annotation boost: phase=${run.boost.phase}, iteration=${run.boost.iterations}/${config.maxBoostIterations}`);
  }
  return lines;
}

function createPipelineService(config = {}) {
  const maxValidationIterations =
    config.maxValidationIterations ?? DEFAULT_MAX_VALIDATION_ITERATIONS;
  const maxBoostIterations = config.maxBoostIterations ?? DEFAULT_MAX_BOOST_ITERATIONS;
  const lowQualityThreshold = config.lowQualityThreshold ?? DEFAULT_LOW_QUALITY_THRESHOLD;
  const maxMarkers = config.maxMarkers ?? DEFAULT_MAX_MARKERS;
  assertPositiveInteger(maxValidationIterations, 'maxValidationIterations');
  assertPositiveInteger(maxBoostIterations, 'maxBoostIterations');
  assertPositiveInteger(maxMarkers, 'maxMarkers');
  if (typeof lowQualityThreshold !== 'number' || lowQualityThreshold < 0 || lowQualityThreshold > 100) {
    throw new RangeError('lowQualityThreshold must be within 0..100');
  }

  const runs = new Map();
  // The run whose state the prompt reflects: the most recently started run.
  // An explicit activateRun() call can point at any existing run.
  let currentRunId = null;

  function startRun(input = {}) {
    if (!isPlainObject(input)) throw new TypeError('input must be an object');
    const id = randomUUID();
    const markerList = prepareMarkerList(input.markers ?? [], maxMarkers);
    const run = {
      id,
      species: typeof input.species === 'string' ? input.species : '',
      tissue: typeof input.tissue === 'string' ? input.tissue : '',
      markerList,
      stage: 'annotate',
      validationIterations: 0,
      validationPassed: false,
      conversation: [],
      formatting: null,
      score: null,
      boost: null,
      report: null,
      finished: false,
    };
    runs.set(id, run);
    currentRunId = id;
    return snapshot(run);
  }

  function snapshot(run) {
    return {
      id: run.id,
      stage: run.stage,
      validationIterations: run.validationIterations,
      validationPassed: run.validationPassed,
      score: run.score,
      finished: run.finished,
      markerCount: run.markerList.length,
      boost: run.boost ? { ...run.boost } : null,
      formatting: run.formatting ? { ...run.formatting } : null,
      current: run.id === currentRunId,
    };
  }

  function getRun(id) {
    const run = runs.get(id);
    if (!run) throw new Error(`unknown run: ${String(id)}`);
    return run;
  }

  function recordAnnotation(id, annotation) {
    const run = getRun(id);
    if (run.stage !== 'annotate') {
      throw new Error(`cannot record annotation at stage ${run.stage}`);
    }
    if (!isPlainObject(annotation)) throw new TypeError('annotation must be an object');
    run.conversation.push({ role: 'annotator', annotation });
    run.stage = 'validate';
    return snapshot(run);
  }

  function recordValidation(id, verdict) {
    const run = getRun(id);
    if (run.stage !== 'validate') {
      throw new Error(`cannot record validation at stage ${run.stage}`);
    }
    if (!isPlainObject(verdict)) throw new TypeError('verdict must be an object');
    const lastAnnotation = [...run.conversation].reverse().find((e) => e.role === 'annotator');
    const computed = lastAnnotation
      ? validateAnnotation(lastAnnotation.annotation, run.markerList)
      : { ok: false, reasons: ['no annotation recorded'] };
    const passed = verdict.passed === true && computed.ok;
    run.conversation.push({
      role: 'validator',
      passed,
      reasons: computed.reasons,
      feedback: typeof verdict.feedback === 'string' ? verdict.feedback : '',
    });
    run.validationPassed = passed;
    if (!passed) run.validationIterations += 1;
    run.stage = nextStage({
      stage: 'validate',
      validationPassed: passed,
      validationIterations: run.validationIterations,
      maxValidationIterations,
    });
    return snapshot(run);
  }

  function recordFormatting(id, formatted) {
    const run = getRun(id);
    if (run.stage !== 'format') {
      throw new Error(`cannot record formatting at stage ${run.stage}`);
    }
    const history = selectFormattingHistory(run.conversation, run.validationPassed);
    const mode = formattingMode(run.validationPassed);
    run.formatting = { mode, historyLength: history.length };
    run.conversation.push({
      role: 'formatter',
      formatted: isPlainObject(formatted) ? formatted : {},
      mode,
      historyLength: history.length,
    });
    run.stage = 'score';
    return snapshot(run);
  }

  function recordScore(id, score) {
    const run = getRun(id);
    if (run.stage !== 'score') {
      throw new Error(`cannot record score at stage ${run.stage}`);
    }
    if (typeof score !== 'number' || Number.isNaN(score) || score < 0 || score > 100) {
      throw new RangeError('score must be a number within 0..100');
    }
    run.score = score;
    run.conversation.push({ role: 'scorer', score });
    run.stage = 'report';
    return snapshot(run);
  }

  function recordReport(id, report) {
    const run = getRun(id);
    if (run.stage !== 'report') {
      throw new Error(`cannot record report at stage ${run.stage}`);
    }
    run.report = isPlainObject(report) ? report : {};
    run.conversation.push({ role: 'reporter', report: run.report });
    run.stage = 'done';
    run.finished = true;
    return snapshot(run);
  }

  function startBoost(id) {
    const run = getRun(id);
    if (run.score === null) {
      throw new Error('cannot start boost before scoring');
    }
    if (!shouldBoost(run.score, lowQualityThreshold)) {
      return { started: false, reason: 'score above low-quality threshold' };
    }
    run.boost = { phase: 'hypothesize', iterations: 0, converged: false, maxIterations: maxBoostIterations };
    return { started: true, phase: run.boost.phase };
  }

  function advanceBoost(id, outcome = {}) {
    const run = getRun(id);
    if (!run.boost) throw new Error('boost loop not started');
    if (!isPlainObject(outcome)) throw new TypeError('outcome must be an object');
    if (outcome.converged === true) run.boost.converged = true;
    const next = boostStep(run.boost);
    if (next === 'done') {
      run.boost.phase = 'done';
      return { phase: 'done', iterations: run.boost.iterations };
    }
    if (run.boost.phase === 'verify') run.boost.iterations += 1;
    run.boost.phase = next;
    return { phase: run.boost.phase, iterations: run.boost.iterations };
  }

  function describe(id) {
    const run = getRun(id);
    return {
      ...snapshot(run),
      species: run.species,
      tissue: run.tissue,
      conversationLength: run.conversation.length,
    };
  }

  /** The run the prompt currently reports, or null before any run exists. */
  function current() {
    const run = currentRunId === null ? undefined : runs.get(currentRunId);
    return run ? describe(run.id) : null;
  }

  /** Point the prompt at an existing run (e.g. the run a session is working on). */
  function activateRun(id) {
    const run = getRun(id);
    currentRunId = run.id;
    return snapshot(run);
  }

  /**
   * Render the injected orchestration context from live service state.
   * Evaluated on every assembly, so stage/iteration/feedback follow the run.
   */
  function renderPromptSection() {
    const run = currentRunId === null ? undefined : runs.get(currentRunId);
    return [
      ...policyLines({
        maxValidationIterations,
        maxBoostIterations,
        lowQualityThreshold,
        maxMarkers,
      }),
      ...stateLines(run, { maxValidationIterations, maxBoostIterations, maxMarkers }),
    ].join('\n');
  }

  return {
    startRun,
    recordAnnotation,
    recordValidation,
    recordFormatting,
    recordScore,
    recordReport,
    startBoost,
    advanceBoost,
    describe,
    current,
    activateRun,
    renderPromptSection,
    getRun: (id) => snapshot(getRun(id)),
    config: Object.freeze({
      maxValidationIterations,
      maxBoostIterations,
      lowQualityThreshold,
      maxMarkers,
    }),
  };
}

/** The prompt section name must be unique per plugin instance. */
export const PROMPT_SECTION_NAME = `${PREFIX}.workflow`;

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const service = createPipelineService(config);

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION_NAME,
      order: 40,
      // A provider (not a fixed string): every assembly re-reads the run state.
      text: () => service.renderPromptSection(),
    });
  }

  return service;
}

export default { name, inject, apply };