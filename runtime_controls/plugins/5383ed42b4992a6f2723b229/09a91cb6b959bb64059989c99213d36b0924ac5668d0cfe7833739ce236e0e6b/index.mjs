// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'medrsi-evaluation-feedback';
export const inject = ['tools'];

const SERVICE_KEY = 'medrsiEvalFeedback';
const MAX_GRADE = 4;
const DEFAULT_LAMBDA = 2;
const DEFAULT_K = 3;
const DEFAULT_DELTA = 0.005;
const DEFAULT_TOLERANCE = 5;

const PRIORITY_TOOL = 'medrsi_prioritize_failures';
const REGISTRATION_TOOL = 'medrsi_registration_decision';

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertGrade(v, label) {
  if (!Number.isInteger(v) || v < 0 || v > MAX_GRADE) {
    throw new TypeError(`${label} must be an integer in [0, ${MAX_GRADE}]`);
  }
}

function assertLambda(lambda) {
  if (!isFiniteNumber(lambda) || lambda < 0) {
    throw new TypeError('lambda must be a finite number >= 0');
  }
}

function assertPositiveInteger(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertFiniteNumber(v, label) {
  if (!isFiniteNumber(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function hashOf(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

/** Render a number without float noise, keeping meaningful decimals. */
function formatNumber(value) {
  if (!isFiniteNumber(value)) return String(value);
  return String(Number(value.toFixed(4)));
}

/**
 * Normalize an ordinal consequence grade into [0, 1].
 * ci = si / 4
 */
export function normalizeConsequence(grade) {
  assertGrade(grade, 'grade');
  return grade / MAX_GRADE;
}

/**
 * Failure priority qi = ei * (1 + lambda * ci).
 * Correct predictions receive zero priority.
 */
export function failurePriority({ correct, grade, lambda = DEFAULT_LAMBDA }) {
  if (typeof correct !== 'boolean') {
    throw new TypeError('correct must be a boolean');
  }
  assertLambda(lambda);
  if (correct) {
    return 0;
  }
  const ci = normalizeConsequence(grade);
  return 1 + lambda * ci;
}

/**
 * Cohort-level clinical cost per patient: C = (1/n) * sum(ei * ci).
 * Returns { cost, per100, severeRate, n, errors, severe }.
 */
export function clinicalCost(cases) {
  if (!Array.isArray(cases)) {
    throw new TypeError('cases must be an array');
  }
  if (cases.length === 0) {
    throw new TypeError('cases must not be empty');
  }
  let sum = 0;
  let errors = 0;
  let severe = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    assertPlainObject(c, `cases[${i}]`);
    if (typeof c.correct !== 'boolean') {
      throw new TypeError(`cases[${i}].correct must be a boolean`);
    }
    if (!c.correct) {
      assertGrade(c.grade, `cases[${i}].grade`);
      const ci = normalizeConsequence(c.grade);
      sum += ci;
      errors += 1;
      if (c.grade >= 3) {
        severe += 1;
      }
    }
  }
  const n = cases.length;
  const cost = sum / n;
  return {
    n,
    errors,
    severe,
    cost,
    per100: cost * 100,
    severeRate: severe / n,
  };
}

/**
 * Group failures by capability gap and select a bounded reflection buffer.
 * Within each cluster, cases are ordered by descending priority; the selector
 * takes the highest-priority representative from each cluster before
 * returning to lower-ranked cases (round-robin over clusters).
 */
export function selectReflectionBuffer(failures, { budget, lambda = DEFAULT_LAMBDA } = {}) {
  if (!Array.isArray(failures)) {
    throw new TypeError('failures must be an array');
  }
  assertPositiveInteger(budget, 'budget');
  assertLambda(lambda);

  const clusters = new Map();
  for (let i = 0; i < failures.length; i += 1) {
    const f = failures[i];
    assertPlainObject(f, `failures[${i}]`);
    assertNonEmptyString(f.id, `failures[${i}].id`);
    assertNonEmptyString(f.cluster, `failures[${i}].cluster`);
    if (typeof f.correct !== 'boolean') {
      throw new TypeError(`failures[${i}].correct must be a boolean`);
    }
    if (f.correct) {
      continue;
    }
    assertGrade(f.grade, `failures[${i}].grade`);
    const priority = failurePriority({ correct: false, grade: f.grade, lambda });
    const entry = {
      id: f.id,
      cluster: f.cluster,
      grade: f.grade,
      consequence: normalizeConsequence(f.grade),
      priority,
      evidence: f.evidence === undefined ? null : f.evidence,
    };
    if (!clusters.has(f.cluster)) {
      clusters.set(f.cluster, []);
    }
    clusters.get(f.cluster).push(entry);
  }

  const ordered = [];
  for (const [clusterId, list] of clusters) {
    list.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    ordered.push({ clusterId, list });
  }
  ordered.sort((a, b) => (a.clusterId < b.clusterId ? -1 : a.clusterId > b.clusterId ? 1 : 0));

  const selected = [];
  let round = 0;
  let progressed = true;
  while (selected.length < budget && progressed) {
    progressed = false;
    for (const group of ordered) {
      if (selected.length >= budget) break;
      if (round < group.list.length) {
        selected.push(group.list[round]);
        progressed = true;
      }
    }
    round += 1;
  }

  return {
    selected,
    clusters: ordered.map((g) => ({ clusterId: g.clusterId, size: g.list.length })),
    considered: failures.filter((f) => f && f.correct === false).length,
  };
}

/**
 * Paired trial evaluation for one candidate across K cohorts.
 * Each cohort provides paired per-case outcomes for the reference agent and
 * the candidate-augmented agent. Performance is a higher-is-better score.
 */
export function evaluateCandidateTrials(candidate, { k = DEFAULT_K, delta = DEFAULT_DELTA } = {}) {
  assertPlainObject(candidate, 'candidate');
  assertNonEmptyString(candidate.id, 'candidate.id');
  assertNonEmptyString(candidate.versionHash, 'candidate.versionHash');
  assertNonEmptyString(candidate.referenceRegistryHash, 'candidate.referenceRegistryHash');
  assertPositiveInteger(k, 'k');
  assertFiniteNumber(delta, 'delta');
  if (!Array.isArray(candidate.cohorts)) {
    throw new TypeError('candidate.cohorts must be an array');
  }
  if (candidate.cohorts.length !== k) {
    throw new TypeError(`candidate.cohorts must contain exactly ${k} cohorts`);
  }

  const perCohort = [];
  for (let i = 0; i < candidate.cohorts.length; i += 1) {
    const cohort = candidate.cohorts[i];
    assertPlainObject(cohort, `cohorts[${i}]`);
    assertNonEmptyString(cohort.cohortId, `cohorts[${i}].cohortId`);
    if (!Array.isArray(cohort.cases) || cohort.cases.length === 0) {
      throw new TypeError(`cohorts[${i}].cases must be a non-empty array`);
    }
    let refSum = 0;
    let candSum = 0;
    const refCases = [];
    const candCases = [];
    for (let j = 0; j < cohort.cases.length; j += 1) {
      const c = cohort.cases[j];
      assertPlainObject(c, `cohorts[${i}].cases[${j}]`);
      assertFiniteNumber(c.referenceScore, `cohorts[${i}].cases[${j}].referenceScore`);
      assertFiniteNumber(c.candidateScore, `cohorts[${i}].cases[${j}].candidateScore`);
      if (typeof c.referenceCorrect !== 'boolean') {
        throw new TypeError(`cohorts[${i}].cases[${j}].referenceCorrect must be a boolean`);
      }
      if (typeof c.candidateCorrect !== 'boolean') {
        throw new TypeError(`cohorts[${i}].cases[${j}].candidateCorrect must be a boolean`);
      }
      refSum += c.referenceScore;
      candSum += c.candidateScore;
      refCases.push({ correct: c.referenceCorrect, grade: c.referenceGrade });
      candCases.push({ correct: c.candidateCorrect, grade: c.candidateGrade });
    }
    const n = cohort.cases.length;
    const refPerf = refSum / n;
    const candPerf = candSum / n;
    const refCost = clinicalCost(refCases);
    const candCost = clinicalCost(candCases);
    perCohort.push({
      cohortId: cohort.cohortId,
      n,
      deltaPerformance: candPerf - refPerf,
      deltaCost: candCost.cost - refCost.cost,
    });
  }

  const meanDeltaPerformance =
    perCohort.reduce((acc, c) => acc + c.deltaPerformance, 0) / perCohort.length;
  const meanDeltaCost = perCohort.reduce((acc, c) => acc + c.deltaCost, 0) / perCohort.length;

  const performanceOk = meanDeltaPerformance > delta;
  const costOk = meanDeltaCost <= 0;

  return {
    candidateId: candidate.id,
    versionHash: candidate.versionHash,
    referenceRegistryHash: candidate.referenceRegistryHash,
    k,
    delta,
    perCohort,
    meanDeltaPerformance,
    meanDeltaCost,
    performanceOk,
    costOk,
    eligible: performanceOk && costOk,
  };
}

/**
 * Registration decision. A candidate whose reference registry hash no longer
 * matches the current stable registry must be re-evaluated in the new context.
 */
export function registrationDecision(trialResult, { currentRegistryHash } = {}) {
  assertPlainObject(trialResult, 'trialResult');
  assertNonEmptyString(currentRegistryHash, 'currentRegistryHash');
  if (trialResult.referenceRegistryHash !== currentRegistryHash) {
    return {
      status: 'reevaluate',
      reason: 'registry-changed',
      eligible: false,
    };
  }
  if (trialResult.eligible) {
    return { status: 'register', reason: 'sustained-gain-no-cost-increase', eligible: true };
  }
  if (!trialResult.performanceOk && !trialResult.costOk) {
    return { status: 'discard', reason: 'insufficient-gain-and-cost-increase', eligible: false };
  }
  if (!trialResult.performanceOk) {
    return { status: 'discard', reason: 'insufficient-gain', eligible: false };
  }
  return { status: 'discard', reason: 'cost-increase', eligible: false };
}

/**
 * Build the evaluation service object exposed to the host.
 */
export function createEvaluationService(config = {}) {
  assertPlainObject(config, 'config');
  const lambda = config.lambda === undefined ? DEFAULT_LAMBDA : config.lambda;
  const k = config.k === undefined ? DEFAULT_K : config.k;
  const delta = config.delta === undefined ? DEFAULT_DELTA : config.delta;
  const tolerance = config.tolerance === undefined ? DEFAULT_TOLERANCE : config.tolerance;
  assertLambda(lambda);
  assertPositiveInteger(k, 'config.k');
  assertFiniteNumber(delta, 'config.delta');
  assertFiniteNumber(tolerance, 'config.tolerance');

  const records = [];

  return {
    lambda,
    k,
    delta,
    tolerance,
    normalizeConsequence,
    // A caller-provided lambda (including an invalid one) must win over the configured default.
    failurePriority: (input = {}) => failurePriority({ lambda, ...input }),
    clinicalCost,
    selectReflectionBuffer: (failures, opts = {}) =>
      selectReflectionBuffer(failures, { lambda, ...opts }),
    evaluateCandidateTrials: (candidate, opts = {}) =>
      evaluateCandidateTrials(candidate, { k, delta, ...opts }),
    registrationDecision,
    record(entry) {
      assertPlainObject(entry, 'entry');
      const record = { ...entry, recordedAt: records.length };
      records.push(record);
      return record;
    },
    records() {
      return records.slice();
    },
  };
}

/**
 * Translate one real session event into a feedback record.
 * The DSH session payload lives under event.data (`step/end` carries turn/step),
 * with the top-level event fields kept as a fallback for older payloads.
 */
export function sessionEventRecord(session, event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type;
  if (type !== 'step/end' && type !== 'turn/end') return null;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const turn = Number.isInteger(data.turn) ? data.turn : Number.isInteger(event.turn) ? event.turn : null;
  const step = Number.isInteger(data.step) ? data.step : Number.isInteger(event.step) ? event.step : null;
  return {
    sessionId: session && typeof session.id === 'string' ? session.id : null,
    eventType: type,
    turn,
    step,
  };
}

/** Pure text projection of a reflection-buffer selection. */
export function renderReflectionBuffer(value) {
  assertPlainObject(value, 'value');
  const lines = [
    `MedRSI reflection buffer (budget ${value.budget}, lambda ${value.lambda}): `
      + `selected ${value.selected.length} of ${value.considered} failure(s) across ${value.clusters.length} cluster(s).`,
  ];
  for (let i = 0; i < value.selected.length; i += 1) {
    const s = value.selected[i];
    lines.push(
      `${i + 1}. id ${s.id} | cluster ${s.cluster} | consequence ${formatNumber(s.consequence)} | `
        + `priority ${formatNumber(s.priority)}`
        + (s.evidence === null ? '' : ` | evidence: ${String(s.evidence)}`),
    );
  }
  lines.push('Selection rule: one highest-priority representative per capability cluster first, then the next-ranked case.');
  return lines.join('\n');
}

/** Pure text projection of a registration decision. */
export function renderRegistrationDecision(value) {
  assertPlainObject(value, 'value');
  const lines = [
    `MedRSI candidate registration decision for ${value.candidateId} (version ${value.versionHash}): `
      + `status ${value.status}, eligible ${value.eligible}, reason ${value.reason}.`,
    `Paired cohort trials K=${value.k}: mean delta performance ${formatNumber(value.meanDeltaPerformance)} `
      + `(must exceed delta ${formatNumber(value.delta)}), mean delta clinical cost ${formatNumber(value.meanDeltaCost)} `
      + '(must be <= 0).',
    `Registry: trial reference ${value.referenceRegistryHash}, current ${value.currentRegistryHash}.`,
  ];
  for (const cohort of value.perCohort) {
    lines.push(
      `cohort ${cohort.cohortId}: n=${cohort.n}, delta performance ${formatNumber(cohort.deltaPerformance)}, `
        + `delta cost ${formatNumber(cohort.deltaCost)}`,
    );
  }
  return lines.join('\n');
}

const FAILURE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'cluster', 'correct'],
  properties: {
    id: { type: 'string', description: 'Stable case identifier.' },
    cluster: { type: 'string', description: 'Capability-gap cluster the failure belongs to.' },
    correct: { type: 'boolean', description: 'Whether the reference agent answered this case correctly.' },
    grade: { type: 'integer', description: 'Consequential severity si in [0, 4]; required when correct is false.' },
    evidence: { type: 'string', description: 'Short evidence note kept with the failure.' },
  },
};

const PRIORITY_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['budget', 'lambda', 'considered', 'selected', 'clusters'],
  properties: {
    budget: { type: 'integer' },
    lambda: { type: 'number' },
    considered: { type: 'integer' },
    selected: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'cluster', 'grade', 'consequence', 'priority'],
        properties: {
          id: { type: 'string' },
          cluster: { type: 'string' },
          grade: { type: 'integer' },
          consequence: { type: 'number' },
          priority: { type: 'number' },
          evidence: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
    },
    clusters: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['clusterId', 'size'],
        properties: {
          clusterId: { type: 'string' },
          size: { type: 'integer' },
        },
      },
    },
  },
};

const REGISTRATION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'candidateId',
    'versionHash',
    'referenceRegistryHash',
    'currentRegistryHash',
    'k',
    'delta',
    'meanDeltaPerformance',
    'meanDeltaCost',
    'performanceOk',
    'costOk',
    'eligible',
    'status',
    'reason',
    'perCohort',
  ],
  properties: {
    candidateId: { type: 'string' },
    versionHash: { type: 'string' },
    referenceRegistryHash: { type: 'string' },
    currentRegistryHash: { type: 'string' },
    k: { type: 'integer' },
    delta: { type: 'number' },
    meanDeltaPerformance: { type: 'number' },
    meanDeltaCost: { type: 'number' },
    performanceOk: { type: 'boolean' },
    costOk: { type: 'boolean' },
    eligible: { type: 'boolean' },
    status: { type: 'string', enum: ['register', 'discard', 'reevaluate'] },
    reason: { type: 'string' },
    perCohort: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['cohortId', 'n', 'deltaPerformance', 'deltaCost'],
        properties: {
          cohortId: { type: 'string' },
          n: { type: 'integer' },
          deltaPerformance: { type: 'number' },
          deltaCost: { type: 'number' },
        },
      },
    },
  },
};

const CASE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['referenceScore', 'candidateScore', 'referenceCorrect', 'candidateCorrect'],
  properties: {
    referenceScore: { type: 'number', description: 'Higher-is-better performance score of the reference agent.' },
    candidateScore: { type: 'number', description: 'Higher-is-better performance score of the candidate-augmented agent.' },
    referenceCorrect: { type: 'boolean' },
    candidateCorrect: { type: 'boolean' },
    referenceGrade: { type: 'integer', description: 'Reference consequence grade in [0, 4] when the reference is wrong.' },
    candidateGrade: { type: 'integer', description: 'Candidate consequence grade in [0, 4] when the candidate is wrong.' },
  },
};

/** Model-visible entry for the clinical-cost-weighted failure priority and reflection buffer. */
export function createPriorityTool(service) {
  return {
    name: PRIORITY_TOOL,
    description:
      'Compute clinical-cost-weighted failure priorities (q = e(1+lambda*c), c = s/4, s in 0..4) and select a '
      + 'bounded reflection buffer that takes one highest-priority representative per capability cluster first. '
      + 'Call it with the observed failures and a reflection budget; it returns the selected failure ids with '
      + 'their priorities so the next reflection step can focus on them.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['failures', 'budget'],
      properties: {
        failures: {
          type: 'array',
          description: 'Observed cases; correct cases never enter the buffer.',
          items: FAILURE_SCHEMA,
        },
        budget: { type: 'integer', description: 'Maximum number of failures to select (positive integer).' },
        lambda: { type: 'number', description: 'Clinical-cost weighting lambda; defaults to the configured value.' },
      },
    },
    output: {
      schema: PRIORITY_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderReflectionBuffer(value) }],
    },
    execute(args) {
      assertPlainObject(args, 'arguments');
      const failures = args.failures;
      if (!Array.isArray(failures)) {
        throw new TypeError('failures must be an array');
      }
      const buffer = service.selectReflectionBuffer(failures, {
        budget: args.budget,
        ...(args.lambda === undefined ? {} : { lambda: args.lambda }),
      });
      return {
        budget: args.budget,
        lambda: args.lambda === undefined ? service.lambda : args.lambda,
        considered: buffer.considered,
        selected: buffer.selected.map((entry) => ({
          id: entry.id,
          cluster: entry.cluster,
          grade: entry.grade,
          consequence: entry.consequence,
          priority: entry.priority,
          evidence: entry.evidence,
        })),
        clusters: buffer.clusters,
      };
    },
  };
}

/** Model-visible entry for paired cohort-trial evaluation and the registration decision. */
export function createRegistrationTool(service) {
  return {
    name: REGISTRATION_TOOL,
    description:
      'Run the paired cohort-trial evaluation for a candidate tool over K cohorts and return the registration '
      + 'decision: register when the mean performance gain exceeds delta without raising clinical cost, discard '
      + 'when the gain fades or the cost rises, and reevaluate when the registry changed during the trials.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['candidate', 'currentRegistryHash'],
      properties: {
        candidate: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'versionHash', 'referenceRegistryHash', 'cohorts'],
          properties: {
            id: { type: 'string' },
            versionHash: { type: 'string' },
            referenceRegistryHash: { type: 'string', description: 'Stable registry hash the trials were run against.' },
            cohorts: {
              type: 'array',
              description: 'One post-discovery cohort per trial, each with paired per-case outcomes.',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['cohortId', 'cases'],
                properties: {
                  cohortId: { type: 'string' },
                  cases: { type: 'array', items: CASE_SCHEMA },
                },
              },
            },
          },
        },
        currentRegistryHash: { type: 'string', description: 'Registry hash that is stable now.' },
      },
    },
    output: {
      schema: REGISTRATION_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderRegistrationDecision(value) }],
    },
    execute(args) {
      assertPlainObject(args, 'arguments');
      const trial = service.evaluateCandidateTrials(args.candidate);
      const decision = service.registrationDecision(trial, {
        currentRegistryHash: args.currentRegistryHash,
      });
      return {
        candidateId: trial.candidateId,
        versionHash: trial.versionHash,
        referenceRegistryHash: trial.referenceRegistryHash,
        currentRegistryHash: args.currentRegistryHash,
        k: trial.k,
        delta: trial.delta,
        meanDeltaPerformance: trial.meanDeltaPerformance,
        meanDeltaCost: trial.meanDeltaCost,
        performanceOk: trial.performanceOk,
        costOk: trial.costOk,
        eligible: decision.eligible,
        status: decision.status,
        reason: decision.reason,
        perCohort: trial.perCohort,
      };
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const service = createEvaluationService(config);

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on(
      'session/event',
      (session, event) => {
        const record = sessionEventRecord(session, event);
        if (record !== null) service.record(record);
      },
      { global: true },
    );
  }

  if (typeof ctx.tools?.register === 'function') {
    ctx.tools.register(createPriorityTool(service));
    ctx.tools.register(createRegistrationTool(service));
  }

  return service;
}

export const __internals = {
  SERVICE_KEY,
  MAX_GRADE,
  DEFAULT_LAMBDA,
  DEFAULT_K,
  DEFAULT_DELTA,
  DEFAULT_TOLERANCE,
  PRIORITY_TOOL,
  REGISTRATION_TOOL,
  hashOf,
};