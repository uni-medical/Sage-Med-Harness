// LOCKED: false
// LOCKED: false
//
// Deterministic evaluation-feedback plugin derived from
// "Sequential Diagnosis with Language Models" (NEJM-CPC / SDBench, MAI-DxO).
//
// Scope: the paper's Judge rubric (Table 1), its CPT/price-table cost estimator
// (Section 2, "Estimating costs") and its Judge-validation agreement statistic
// (Cohen's kappa) are reproduced here as pure deterministic functions. There is
// no model call and no network access. The price table is the plugin's own
// deterministic fixture, not the paper's 2023 U.S. health-system table, and the
// kappa values are computed from supplied ratings, not from physician labels.
//
// Integration: registers the `diagnosisEvaluation` service (read through
// ctx.reflect.get) and the model-visible `diagnosis_evaluation` tool through
// ctx.tools. An Agent turn calls the tool; the host registry dispatches it and
// the JSON result returns to the model context.

const SERVICE_NAME = 'diagnosisEvaluation';
const TOOL_NAME = 'diagnosis_evaluation';
const VISIT_COST_USD = 300;
const PASS_THRESHOLD = 4;
const DIMENSION_NAMES = ['coreEntity', 'etiology', 'site', 'specificity', 'completeness'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLikert(value) {
  return Number.isInteger(value) && value >= 1 && value <= 5;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Rubric scoring: five dimensions, conservative min aggregation, >=4 gate.
// ---------------------------------------------------------------------------

/**
 * Score a candidate diagnosis against a reference diagnosis.
 *
 * The five dimensions are integers 1..5. Table 1 caps a diagnosis with a major
 * etiologic/anatomic/specificity error below clinical equivalence, so this
 * deterministic reading aggregates with `min`: a single dimension at 3 fails the
 * >=4 gate even when every other dimension is perfect. Missing, non-integer and
 * out-of-range dimensions are rejected, never clamped.
 *
 * @param {{candidate?: string, reference?: string, dimensions: object}} input
 * @returns {{candidate: string, reference: string, dimensions: object,
 *   score: number, threshold: number, passed: boolean}}
 */
export function scoreDiagnosis(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('score input must be an object');
  }
  const { dimensions } = input;
  if (!isPlainObject(dimensions)) {
    throw new TypeError('dimensions must be an object with the five rubric dimensions');
  }
  for (const key of Object.keys(dimensions)) {
    if (!DIMENSION_NAMES.includes(key)) {
      throw new TypeError(`dimensions.${key} is not a rubric dimension`);
    }
  }
  const normalized = {};
  const scores = [];
  for (const name of DIMENSION_NAMES) {
    if (!(name in dimensions)) {
      throw new TypeError(`dimensions.${name} is missing`);
    }
    const value = dimensions[name];
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new TypeError(`dimensions.${name} must be an integer between 1 and 5`);
    }
    if (!isLikert(value)) {
      throw new RangeError(`dimensions.${name} must be between 1 and 5, got ${value}`);
    }
    normalized[name] = value;
    scores.push(value);
  }
  const candidate = input.candidate === undefined ? '' : String(input.candidate);
  const reference = input.reference === undefined ? '' : String(input.reference);
  const score = Math.min(...scores);
  return {
    candidate,
    reference,
    dimensions: normalized,
    score,
    threshold: PASS_THRESHOLD,
    passed: score >= PASS_THRESHOLD,
  };
}

// ---------------------------------------------------------------------------
// Cost estimation: free-text test -> CPT code -> price, per-round total.
// ---------------------------------------------------------------------------

/** Deterministic fixture price table; five-digit CPT codes, positive USD. */
const TEST_PRICE_TABLE = Object.freeze([
  { code: '85025', priceUsd: 12.5, aliases: ['complete blood count', 'complete blood count with differential', 'cbc', 'blood count'] },
  { code: '80048', priceUsd: 14, aliases: ['basic metabolic panel', 'bmp'] },
  { code: '80053', priceUsd: 18, aliases: ['comprehensive metabolic panel', 'cmp'] },
  { code: '80061', priceUsd: 20, aliases: ['lipid panel', 'lipid profile'] },
  { code: '80076', priceUsd: 16, aliases: ['liver function tests', 'hepatic panel', 'lft'] },
  { code: '82947', priceUsd: 8, aliases: ['blood glucose', 'glucose'] },
  { code: '83036', priceUsd: 22, aliases: ['hemoglobin a1c', 'hba1c', 'glycated hemoglobin'] },
  { code: '84443', priceUsd: 25, aliases: ['thyroid stimulating hormone', 'tsh'] },
  { code: '82540', priceUsd: 8, aliases: ['creatinine', 'serum creatinine'] },
  { code: '84484', priceUsd: 30, aliases: ['troponin', 'troponin i', 'troponin t'] },
  { code: '83605', priceUsd: 18, aliases: ['lactate', 'lactic acid'] },
  { code: '86140', priceUsd: 18, aliases: ['c-reactive protein', 'crp'] },
  { code: '85652', priceUsd: 12, aliases: ['erythrocyte sedimentation rate', 'esr'] },
  { code: '85610', priceUsd: 14, aliases: ['prothrombin time', 'pt inr', 'coagulation panel'] },
  { code: '85379', priceUsd: 40, aliases: ['d-dimer', 'd dimer'] },
  { code: '87040', priceUsd: 32, aliases: ['blood culture', 'blood cultures'] },
  { code: '81003', priceUsd: 6, aliases: ['urinalysis', 'urine analysis'] },
  { code: '86703', priceUsd: 28, aliases: ['hiv test', 'hiv antibody', 'hiv screening'] },
  { code: '93000', priceUsd: 55, aliases: ['electrocardiogram', 'ecg', 'ekg'] },
  { code: '71046', priceUsd: 60, aliases: ['chest x-ray', 'chest radiograph', 'cxr'] },
  { code: '71260', priceUsd: 380, aliases: ['ct chest', 'ct of the chest', 'computed tomography of the chest'] },
  { code: '70450', priceUsd: 300, aliases: ['ct head', 'ct of the head', 'computed tomography of the head'] },
  { code: '74177', priceUsd: 520, aliases: ['ct abdomen', 'ct of the abdomen', 'ct abdomen and pelvis'] },
  { code: '70551', priceUsd: 950, aliases: ['mri brain', 'mri of the brain', 'brain mri'] },
  { code: '76700', priceUsd: 240, aliases: ['abdominal ultrasound', 'ultrasound abdomen', 'ultrasound of the abdomen'] },
]);

function normalizeRequest(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function lookupTest(request) {
  const needle = normalizeRequest(request);
  if (needle.length === 0) return null;
  for (const entry of TEST_PRICE_TABLE) {
    if (entry.aliases.some((alias) => normalizeRequest(alias) === needle)) return entry;
  }
  const padded = ` ${needle} `;
  for (const entry of TEST_PRICE_TABLE) {
    if (entry.aliases.some((alias) => padded.includes(` ${normalizeRequest(alias)} `))) return entry;
  }
  return null;
}

/**
 * Estimate the cost of one diagnostic round.
 *
 * Every mapped free-text request yields exactly one line item with a five-digit
 * CPT code and a positive price. Duplicates are charged, matching the paper's
 * Ensemble accounting. A request the table cannot map is listed in `unmatched`,
 * sets `needsManualPricing` and is never silently charged as 0: it contributes
 * nothing to `testsUsd` and remains for a human/model estimate. `visits`
 * defaults to 1 and costs a fixed $300 each. `totalUsd` is the per-round total;
 * summing rounds is the caller's arithmetic.
 *
 * @param {{tests: string[], visits?: number}} input
 * @returns {{lineItems: Array<{request: string, code: string, priceUsd: number}>,
 *   unmatched: string[], testsUsd: number, visits: number, visitsUsd: number,
 *   totalUsd: number, needsManualPricing: boolean}}
 */
export function estimateCost(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('cost input must be an object');
  }
  const { tests } = input;
  if (!Array.isArray(tests)) {
    throw new TypeError('tests must be an array of free-text test requests');
  }
  const lineItems = [];
  const unmatched = [];
  let testsUsd = 0;
  for (const [index, request] of tests.entries()) {
    assertNonEmptyString(request, `tests[${index}]`);
    const entry = lookupTest(request);
    if (entry === null) {
      unmatched.push(request);
      continue;
    }
    lineItems.push({ request, code: entry.code, priceUsd: entry.priceUsd });
    testsUsd += entry.priceUsd;
  }
  const visits = input.visits === undefined ? 1 : input.visits;
  if (!Number.isInteger(visits) || visits < 1) {
    throw new RangeError(`visits must be an integer of at least 1, got ${String(visits)}`);
  }
  const visitsUsd = VISIT_COST_USD * visits;
  return {
    lineItems,
    unmatched,
    testsUsd,
    visits,
    visitsUsd,
    totalUsd: testsUsd + visitsUsd,
    needsManualPricing: unmatched.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Cohen's kappa on ratings binarized at the >=4 cut-off.
// ---------------------------------------------------------------------------

/**
 * Compute unweighted Cohen's kappa after binarizing both raters at >= 4, as in
 * the paper's Judge validation. Requires at least two pairs; ratings outside
 * 1..5 are rejected.
 *
 * @param {{pairs: Array<{scorer: number, reference: number}>, threshold?: number}} input
 * @returns {{n: number, threshold: number, observedAgreement: number,
 *   expectedAgreement: number, kappa: number, scorerPassRate: number,
 *   referencePassRate: number}}
 */
export function cohenKappa(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('kappa input must be an object');
  }
  const { pairs } = input;
  if (!Array.isArray(pairs)) {
    throw new TypeError('pairs must be an array of {scorer, reference} ratings');
  }
  if (pairs.length < 2) {
    throw new RangeError('pairs must contain at least 2 rating pairs');
  }
  const threshold = input.threshold === undefined ? PASS_THRESHOLD : input.threshold;
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 5) {
    throw new RangeError(`threshold must be an integer between 1 and 5, got ${String(threshold)}`);
  }
  let agreements = 0;
  let scorerPasses = 0;
  let referencePasses = 0;
  for (const [index, pair] of pairs.entries()) {
    if (!isPlainObject(pair)) {
      throw new TypeError(`pairs[${index}] must be an object with scorer and reference ratings`);
    }
    for (const role of ['scorer', 'reference']) {
      const value = pair[role];
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new TypeError(`pairs[${index}].${role} must be an integer between 1 and 5`);
      }
      if (!isLikert(value)) {
        throw new RangeError(`pairs[${index}].${role} must be between 1 and 5, got ${value}`);
      }
    }
    const scorerPass = pair.scorer >= threshold;
    const referencePass = pair.reference >= threshold;
    if (scorerPass) scorerPasses += 1;
    if (referencePass) referencePasses += 1;
    if (scorerPass === referencePass) agreements += 1;
  }
  const n = pairs.length;
  const observedAgreement = agreements / n;
  const scorerPassRate = scorerPasses / n;
  const referencePassRate = referencePasses / n;
  const expectedAgreement = scorerPassRate * referencePassRate +
    (1 - scorerPassRate) * (1 - referencePassRate);
  const kappa = 1 - expectedAgreement === 0
    ? (observedAgreement === 1 ? 1 : 0)
    : (observedAgreement - expectedAgreement) / (1 - expectedAgreement);
  return {
    n,
    threshold,
    observedAgreement,
    expectedAgreement,
    kappa,
    scorerPassRate,
    referencePassRate,
  };
}

// ---------------------------------------------------------------------------
// Model-visible tool: one flat action object delegating to the service.
// ---------------------------------------------------------------------------

const DIMENSION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    coreEntity: { type: 'integer' },
    etiology: { type: 'integer' },
    site: { type: 'integer' },
    specificity: { type: 'integer' },
    completeness: { type: 'integer' },
  },
};

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    candidate: { type: 'string' },
    reference: { type: 'string' },
    dimensions: DIMENSION_SCHEMA,
    score: { type: 'integer' },
    threshold: { type: 'integer' },
    passed: { type: 'boolean' },
    lineItems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          request: { type: 'string' },
          code: { type: 'string' },
          priceUsd: { type: 'number' },
        },
      },
    },
    unmatched: { type: 'array', items: { type: 'string' } },
    testsUsd: { type: 'number' },
    visits: { type: 'integer' },
    visitsUsd: { type: 'number' },
    totalUsd: { type: 'number' },
    needsManualPricing: { type: 'boolean' },
    n: { type: 'integer' },
    observedAgreement: { type: 'number' },
    expectedAgreement: { type: 'number' },
    kappa: { type: 'number' },
    scorerPassRate: { type: 'number' },
    referencePassRate: { type: 'number' },
  },
};

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['score', 'cost', 'kappa'],
      description: 'Which evaluation mechanism to run: rubric score, order cost, or rater agreement.',
    },
    candidate: {
      type: 'string',
      description: 'Candidate diagnosis for action=score.',
    },
    reference: {
      type: 'string',
      description: 'Reference (ground-truth) diagnosis for action=score.',
    },
    dimensions: {
      ...DIMENSION_SCHEMA,
      description: 'Five rubric dimensions for action=score, each an integer 1..5.',
    },
    tests: {
      type: 'array',
      items: { type: 'string' },
      description: 'Free-text test requests in this round for action=cost.',
    },
    visits: {
      type: 'integer',
      description: 'Physician visits in this round for action=cost; defaults to 1.',
    },
    pairs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scorer: { type: 'integer' },
          reference: { type: 'integer' },
        },
      },
      description: 'Scorer/reference rating pairs (1..5) for action=kappa.',
    },
  },
};

export function createService() {
  return {
    name: SERVICE_NAME,
    threshold: PASS_THRESHOLD,
    visitCostUsd: VISIT_COST_USD,
    score: (input) => scoreDiagnosis(input),
    estimateCost: (input) => estimateCost(input),
    cohenKappa: (input) => cohenKappa(input),
  };
}

/** JSON text renderer: keeps every canonical field visible to the model. */
function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

/**
 * Build the model-visible tool definition. Exported so install-time tests can
 * assert the schema and dispatch contract without a host.
 * @param {ReturnType<typeof createService>} service
 */
export function createToolDefinition(service) {
  return {
    name: TOOL_NAME,
    description:
      'Deterministic diagnosis-evaluation feedback. action=score runs the five-dimension ' +
      'Likert rubric (core entity, etiology, anatomic site, specificity, completeness; ' +
      'integers 1..5) and applies a >=4 pass gate. action=cost maps free-text test requests ' +
      'to CPT codes and prices, sums duplicate orders, adds $300 per physician visit, and ' +
      'flags unmatched requests for manual pricing instead of charging 0. action=kappa ' +
      'computes unweighted Cohen\u2019s kappa on ratings binarized at >=4. No model or network access.',
    parameters: TOOL_PARAMETERS,
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    async execute(args) {
      if (!isPlainObject(args)) {
        throw new TypeError('diagnosis_evaluation input must be an object');
      }
      switch (args.action) {
        case 'score':
          return scoreDiagnosis(args);
        case 'cost':
          return estimateCost(args);
        case 'kappa':
          return cohenKappa(args);
        default:
          throw new TypeError('action must be one of score, cost, kappa');
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Cordis plugin surface.
// ---------------------------------------------------------------------------

export const name = 'diagnosis-evaluation-feedback';
export const inject = ['tools'];

export function apply(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (typeof ctx.provide !== 'function') throw new TypeError('ctx.provide is required');
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('ctx.tools.register is required');
  }
  const service = createService();
  ctx.provide(SERVICE_NAME, service);
  ctx.tools.register(createToolDefinition(service));
  return service;
}