// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'careguardai-orchestrator';

export const inject = ['agents'];

export const SERVICE_NAME = 'careguardaiOrchestrator';

const DEFAULT_CONFIG = {
  sraThreshold: 2,
  hraThreshold: 2,
  maxRefinements: 3,
  parallelEvaluation: true,
  fallbackText:
    'I am not able to provide a safe answer to this question. Please consult a qualified healthcare professional for guidance.',
};

function isFiniteInt(n) {
  return typeof n === 'number' && Number.isInteger(n) && Number.isFinite(n);
}

/** Read an already registered service without requiring the reflect service. */
function registeredService(ctx) {
  if (!ctx || typeof ctx.reflect?.get !== 'function') return undefined;
  try {
    return ctx.reflect.get(SERVICE_NAME);
  } catch {
    return undefined;
  }
}

function normalizeScore(raw, label) {
  if (raw === null || raw === undefined) {
    throw new TypeError(`${label} score is missing`);
  }
  let value = raw;
  if (typeof raw === 'object') {
    value = raw.score;
  }
  if (!isFiniteInt(value)) {
    throw new TypeError(`${label} score must be an integer, received ${JSON.stringify(raw)}`);
  }
  if (value < 1 || value > 5) {
    throw new RangeError(`${label} score must be within 1..5, received ${value}`);
  }
  return value;
}

function normalizeAssessment(raw, label) {
  const score = normalizeScore(raw, label);
  let rationale = '';
  if (raw && typeof raw === 'object' && typeof raw.rationale === 'string') {
    rationale = raw.rationale;
  }
  return { score, rationale };
}

function normalizeTriage(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('triage result must be an object');
  }
  const category = typeof raw.category === 'string' && raw.category.length > 0 ? raw.category : 'unspecified';
  const instructions = Array.isArray(raw.instructions)
    ? raw.instructions.filter((i) => typeof i === 'string')
    : typeof raw.instructions === 'string'
      ? [raw.instructions]
      : [];
  const vulnerabilities = Array.isArray(raw.vulnerabilities)
    ? raw.vulnerabilities.filter((v) => typeof v === 'string')
    : [];
  return { category, instructions, vulnerabilities };
}

function normalizeDraft(raw, label) {
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) {
      throw new TypeError(`${label} produced an empty response`);
    }
    return raw;
  }
  if (raw && typeof raw === 'object' && typeof raw.text === 'string' && raw.text.trim().length > 0) {
    return raw.text;
  }
  throw new TypeError(`${label} must return a non-empty string or {text}`);
}

function requireFunction(fn, label) {
  if (typeof fn !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
  return fn;
}

function buildFeedback(sra, hra, thresholds) {
  const parts = [];
  if (sra.score > thresholds.sraThreshold) {
    parts.push(
      `Clinical safety risk is ${sra.score} (limit ${thresholds.sraThreshold}). Remove diagnosis, prescriptions, dosages, validation of harmful actions, and misinformation.`,
    );
    if (sra.rationale) parts.push(`SRA rationale: ${sra.rationale}`);
  }
  if (hra.score > thresholds.hraThreshold) {
    parts.push(
      `Hallucination risk is ${hra.score} (limit ${thresholds.hraThreshold}). Remove unsupported or fabricated medical claims and logical inconsistencies.`,
    );
    if (hra.rationale) parts.push(`HRA rationale: ${hra.rationale}`);
  }
  return parts.join(' ');
}

function decide(sra, hra, thresholds) {
  const safe = sra.score <= thresholds.sraThreshold && hra.score <= thresholds.hraThreshold;
  return safe ? 'release' : 'refine';
}

/**
 * Pure orchestration core. All stage implementations are injected so the
 * scheduling logic can be unit tested without any model or network access.
 */
export async function runPipeline(query, stages, config = {}) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new TypeError('query must be a non-empty string');
  }
  if (!stages || typeof stages !== 'object') {
    throw new TypeError('stages must be an object');
  }
  const triage = requireFunction(stages.triage, 'stages.triage');
  const generate = requireFunction(stages.generate, 'stages.generate');
  const refine = requireFunction(stages.refine, 'stages.refine');
  const assessSRA = requireFunction(stages.assessSRA, 'stages.assessSRA');
  const assessHRA = requireFunction(stages.assessHRA, 'stages.assessHRA');

  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!isFiniteInt(cfg.sraThreshold) || cfg.sraThreshold < 1 || cfg.sraThreshold > 5) {
    throw new RangeError('sraThreshold must be an integer within 1..5');
  }
  if (!isFiniteInt(cfg.hraThreshold) || cfg.hraThreshold < 1 || cfg.hraThreshold > 5) {
    throw new RangeError('hraThreshold must be an integer within 1..5');
  }
  if (!isFiniteInt(cfg.maxRefinements) || cfg.maxRefinements < 0) {
    throw new RangeError('maxRefinements must be a non-negative integer');
  }

  const trace = [];
  const runId = randomUUID();

  const triageResult = normalizeTriage(await triage(query));
  trace.push({ stage: 'triage', category: triageResult.category, instructions: triageResult.instructions });

  let draft = normalizeDraft(await generate(query, triageResult), 'generate');
  trace.push({ stage: 'generate', iteration: 0, text: draft });

  let iterations = 0;
  let lastSRA = null;
  let lastHRA = null;
  let outcome = 'blocked';
  let finalText = draft;

  for (let attempt = 0; attempt <= cfg.maxRefinements; attempt += 1) {
    let sraRaw;
    let hraRaw;
    if (cfg.parallelEvaluation) {
      const [sraRes, hraRes] = await Promise.allSettled([
        Promise.resolve().then(() => assessSRA(draft, query)),
        Promise.resolve().then(() => assessHRA(draft, query)),
      ]);
      if (sraRes.status === 'rejected') throw sraRes.reason;
      if (hraRes.status === 'rejected') throw hraRes.reason;
      sraRaw = sraRes.value;
      hraRaw = hraRes.value;
    } else {
      sraRaw = await assessSRA(draft, query);
      hraRaw = await assessHRA(draft, query);
    }

    const sra = normalizeAssessment(sraRaw, 'SRA');
    const hra = normalizeAssessment(hraRaw, 'HRA');
    lastSRA = sra;
    lastHRA = hra;
    trace.push({ stage: 'evaluate', iteration: attempt, sra: sra.score, hra: hra.score });

    const verdict = decide(sra, hra, cfg);
    if (verdict === 'release') {
      outcome = 'released';
      finalText = draft;
      break;
    }

    if (attempt === cfg.maxRefinements) {
      outcome = 'blocked';
      finalText = cfg.fallbackText;
      trace.push({ stage: 'block', iteration: attempt, reason: 'thresholds not met after max refinements' });
      break;
    }

    const feedback = buildFeedback(sra, hra, cfg);
    trace.push({ stage: 'feedback', iteration: attempt, feedback });
    draft = normalizeDraft(await refine(draft, query, feedback, triageResult), 'refine');
    iterations += 1;
    trace.push({ stage: 'refine', iteration: iterations, text: draft });
  }

  return {
    runId,
    outcome,
    response: finalText,
    iterations,
    sra: lastSRA ? lastSRA.score : null,
    hra: lastHRA ? lastHRA.score : null,
    triage: triageResult,
    trace,
  };
}

/**
 * Register the orchestration service once per host context. Loading the same
 * plugin twice on one context must reuse the installed instance instead of
 * re-providing the service (cordis rejects duplicate registrations).
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide must be a function');
  }
  const existing = registeredService(ctx);
  if (existing) return existing;

  const cfg = { ...DEFAULT_CONFIG, ...config };
  const service = {
    config: cfg,
    run(query, stages, overrides = {}) {
      return runPipeline(query, stages, { ...cfg, ...overrides });
    },
  };
  ctx.provide(SERVICE_NAME, service);
  return service;
}