// LOCKED: false
// LOCKED: false
const PLUGIN_NAME = 'mdagents-adaptive-orchestrator';
const SERVICE_KEY = 'mdagentsOrchestrator';
const PROMPT_SECTION = 'mdagents-orchestrator/plan';

const COMPLEXITY = Object.freeze({ LOW: 'low', MODERATE: 'moderate', HIGH: 'high' });
const COMPLEXITY_VALUES = Object.freeze([COMPLEXITY.LOW, COMPLEXITY.MODERATE, COMPLEXITY.HIGH]);

const DEFAULT_RULES = Object.freeze({
  highScore: 4,
  moderateScore: 2,
  modalityWeights: Object.freeze({ video: 3, image: 2, text: 0 }),
  optionWeights: Object.freeze({ many: 2, few: 0 }),
  manyOptionThreshold: 5,
  evidenceWeights: Object.freeze({ many: 2, some: 1, none: 0 }),
  manyEvidenceThreshold: 6,
  someEvidenceThreshold: 3,
  keywordWeight: 1,
  highKeywords: Object.freeze([
    'multidisciplinary',
    'multi-department',
    'comorbid',
    'differential diagnosis',
    'trauma',
    'multiple chronic'
  ]),
  moderateKeywords: Object.freeze(['consult', 'specialist', 'referral', 'team'])
});

const DEFAULT_PLAN_OPTIONS = Object.freeze({
  maxRounds: 3,
  maxTurnsPerRound: 4,
  consensusThreshold: 0.6,
  entropyThreshold: 0.5,
  maxSteps: 64,
  mdtSize: 3,
  ictTeams: 3
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertUnitInterval(value, label) {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0 || value > 1) {
    throw new TypeError(`${label} must be a number in [0, 1]`);
  }
}

function normalizeRules(rules) {
  const merged = {
    ...DEFAULT_RULES,
    ...(isPlainObject(rules) ? rules : {}),
    modalityWeights: { ...DEFAULT_RULES.modalityWeights, ...(isPlainObject(rules && rules.modalityWeights) ? rules.modalityWeights : {}) },
    optionWeights: { ...DEFAULT_RULES.optionWeights, ...(isPlainObject(rules && rules.optionWeights) ? rules.optionWeights : {}) },
    evidenceWeights: { ...DEFAULT_RULES.evidenceWeights, ...(isPlainObject(rules && rules.evidenceWeights) ? rules.evidenceWeights : {}) },
    highKeywords: Array.isArray(rules && rules.highKeywords) ? rules.highKeywords.slice() : DEFAULT_RULES.highKeywords.slice(),
    moderateKeywords: Array.isArray(rules && rules.moderateKeywords) ? rules.moderateKeywords.slice() : DEFAULT_RULES.moderateKeywords.slice()
  };
  assertNonNegativeInteger(merged.highScore, 'rules.highScore');
  assertNonNegativeInteger(merged.moderateScore, 'rules.moderateScore');
  assertNonNegativeInteger(merged.manyOptionThreshold, 'rules.manyOptionThreshold');
  assertNonNegativeInteger(merged.manyEvidenceThreshold, 'rules.manyEvidenceThreshold');
  assertNonNegativeInteger(merged.someEvidenceThreshold, 'rules.someEvidenceThreshold');
  assertNonNegativeInteger(merged.keywordWeight, 'rules.keywordWeight');
  for (const key of Object.keys(merged.modalityWeights)) {
    assertNonNegativeInteger(merged.modalityWeights[key], `rules.modalityWeights.${key}`);
  }
  for (const key of Object.keys(merged.optionWeights)) {
    assertNonNegativeInteger(merged.optionWeights[key], `rules.optionWeights.${key}`);
  }
  for (const key of Object.keys(merged.evidenceWeights)) {
    assertNonNegativeInteger(merged.evidenceWeights[key], `rules.evidenceWeights.${key}`);
  }
  for (const kw of merged.highKeywords) {
    assertNonEmptyString(kw, 'rules.highKeywords[]');
  }
  for (const kw of merged.moderateKeywords) {
    assertNonEmptyString(kw, 'rules.moderateKeywords[]');
  }
  return merged;
}

function normalizePlanOptions(options) {
  const merged = { ...DEFAULT_PLAN_OPTIONS, ...(isPlainObject(options) ? options : {}) };
  assertPositiveInteger(merged.maxRounds, 'options.maxRounds');
  assertPositiveInteger(merged.maxTurnsPerRound, 'options.maxTurnsPerRound');
  assertPositiveInteger(merged.maxSteps, 'options.maxSteps');
  assertPositiveInteger(merged.mdtSize, 'options.mdtSize');
  assertPositiveInteger(merged.ictTeams, 'options.ictTeams');
  assertUnitInterval(merged.consensusThreshold, 'options.consensusThreshold');
  assertUnitInterval(merged.entropyThreshold, 'options.entropyThreshold');
  return merged;
}

function countKeywordHits(text, keywords) {
  const lower = text.toLowerCase();
  let hits = 0;
  const matched = [];
  for (const kw of keywords) {
    if (lower.includes(kw.toLowerCase())) {
      hits += 1;
      matched.push(kw);
    }
  }
  return { hits, matched };
}

function classifyComplexity(query, rules) {
  if (!isPlainObject(query)) {
    throw new TypeError('query must be an object');
  }
  assertNonEmptyString(query.text, 'query.text');
  const cfg = normalizeRules(rules);
  const reasons = [];
  let score = 0;

  const modality = typeof query.modality === 'string' ? query.modality.toLowerCase() : 'text';
  const modalityWeight = Object.prototype.hasOwnProperty.call(cfg.modalityWeights, modality)
    ? cfg.modalityWeights[modality]
    : 0;
  if (modalityWeight > 0) {
    score += modalityWeight;
    reasons.push({ rule: 'modality', detail: modality, weight: modalityWeight });
  }

  const optionCount = Number.isInteger(query.optionCount) ? query.optionCount : 0;
  if (optionCount < 0) {
    throw new TypeError('query.optionCount must be a non-negative integer');
  }
  if (optionCount >= cfg.manyOptionThreshold && cfg.optionWeights.many > 0) {
    score += cfg.optionWeights.many;
    reasons.push({ rule: 'optionCount', detail: optionCount, weight: cfg.optionWeights.many });
  }

  const evidenceCount = Number.isInteger(query.evidenceCount) ? query.evidenceCount : 0;
  if (evidenceCount < 0) {
    throw new TypeError('query.evidenceCount must be a non-negative integer');
  }
  if (evidenceCount >= cfg.manyEvidenceThreshold && cfg.evidenceWeights.many > 0) {
    score += cfg.evidenceWeights.many;
    reasons.push({ rule: 'evidenceCount', detail: evidenceCount, weight: cfg.evidenceWeights.many });
  } else if (evidenceCount >= cfg.someEvidenceThreshold && cfg.evidenceWeights.some > 0) {
    score += cfg.evidenceWeights.some;
    reasons.push({ rule: 'evidenceCount', detail: evidenceCount, weight: cfg.evidenceWeights.some });
  }

  const highHits = countKeywordHits(query.text, cfg.highKeywords);
  if (highHits.hits > 0 && cfg.keywordWeight > 0) {
    const weight = highHits.hits * cfg.keywordWeight;
    score += weight;
    reasons.push({ rule: 'highKeywords', detail: highHits.matched, weight });
  }
  const moderateHits = countKeywordHits(query.text, cfg.moderateKeywords);
  if (moderateHits.hits > 0 && cfg.keywordWeight > 0) {
    const weight = moderateHits.hits * cfg.keywordWeight;
    score += weight;
    reasons.push({ rule: 'moderateKeywords', detail: moderateHits.matched, weight });
  }

  let complexity;
  if (score >= cfg.highScore) {
    complexity = COMPLEXITY.HIGH;
  } else if (score >= cfg.moderateScore) {
    complexity = COMPLEXITY.MODERATE;
  } else {
    complexity = COMPLEXITY.LOW;
  }

  return { complexity, score, reasons };
}

function computeAnswerDistribution(answers) {
  if (!Array.isArray(answers)) {
    throw new TypeError('answers must be an array');
  }
  const counts = new Map();
  for (const raw of answers) {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new TypeError('each answer must be a non-empty string');
    }
    const key = raw.trim();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const total = answers.length;
  const entries = [...counts.entries()].map(([answer, count]) => ({
    answer,
    count,
    probability: total === 0 ? 0 : count / total
  }));
  entries.sort((a, b) => (b.count - a.count) || a.answer.localeCompare(b.answer));
  return { total, entries };
}

function shannonEntropy(probabilities) {
  if (!Array.isArray(probabilities)) {
    throw new TypeError('probabilities must be an array');
  }
  let entropy = 0;
  for (const p of probabilities) {
    if (typeof p !== 'number' || Number.isNaN(p) || p < 0 || p > 1) {
      throw new TypeError('each probability must be a number in [0, 1]');
    }
    if (p > 0) {
      entropy -= p * Math.log2(p);
    }
  }
  return entropy;
}

function evaluateConsensus(answers, options) {
  const cfg = normalizePlanOptions(options);
  const distribution = computeAnswerDistribution(answers);
  if (distribution.total === 0) {
    return {
      consensus: false,
      reason: 'no-answers',
      majorityAnswer: null,
      majorityShare: 0,
      entropy: 0,
      normalizedEntropy: 0,
      distribution: []
    };
  }
  const entropy = shannonEntropy(distribution.entries.map((e) => e.probability));
  const maxEntropy = Math.log2(distribution.entries.length);
  const normalizedEntropy = maxEntropy === 0 ? 0 : entropy / maxEntropy;
  const top = distribution.entries[0];
  const majorityShare = top.probability;
  const consensus = majorityShare >= cfg.consensusThreshold && normalizedEntropy <= cfg.entropyThreshold;
  return {
    consensus,
    reason: consensus ? 'threshold-met' : 'threshold-not-met',
    majorityAnswer: top.answer,
    majorityShare,
    entropy,
    normalizedEntropy,
    distribution: distribution.entries
  };
}

function planCollaboration(complexity, options) {
  if (!COMPLEXITY_VALUES.includes(complexity)) {
    throw new TypeError(`complexity must be one of ${COMPLEXITY_VALUES.join(', ')}`);
  }
  const cfg = normalizePlanOptions(options);
  const steps = [];
  let index = 0;
  const push = (step) => {
    steps.push({ index: index++, ...step });
  };

  if (complexity === COMPLEXITY.LOW) {
    push({ kind: 'solo-answer', role: 'pcp', round: 0, turn: 0 });
    return {
      complexity,
      strategy: 'solo',
      maxRounds: 0,
      steps,
      stopConditions: ['single-step-complete']
    };
  }

  if (complexity === COMPLEXITY.MODERATE) {
    for (let round = 1; round <= cfg.maxRounds; round += 1) {
      for (let turn = 1; turn <= cfg.maxTurnsPerRound; turn += 1) {
        push({ kind: 'mdt-discussion', role: 'mdt-member', round, turn });
      }
      push({ kind: 'consensus-check', role: 'moderator', round, turn: 0 });
      push({ kind: 'moderator-feedback', role: 'moderator', round, turn: 0 });
    }
    push({ kind: 'final-decision', role: 'moderator', round: cfg.maxRounds + 1, turn: 0 });
    return {
      complexity,
      strategy: 'mdt',
      maxRounds: cfg.maxRounds,
      steps,
      stopConditions: ['consensus-reached', 'max-rounds-reached', 'cancelled']
    };
  }

  for (let team = 1; team <= cfg.ictTeams; team += 1) {
    push({ kind: 'ict-report', role: 'ict-team', round: 1, turn: team });
  }
  push({ kind: 'final-decision', role: 'moderator', round: 2, turn: 0 });
  return {
    complexity,
    strategy: 'ict',
    maxRounds: 1,
    steps,
    stopConditions: ['all-reports-collected', 'cancelled']
  };
}

function createAbortError() {
  const err = new Error('orchestration aborted');
  err.name = 'AbortError';
  return err;
}

async function runPlan(plan, executor, options) {
  if (!isPlainObject(plan) || !Array.isArray(plan.steps)) {
    throw new TypeError('plan must be an object with a steps array');
  }
  if (typeof executor !== 'function') {
    throw new TypeError('executor must be a function');
  }
  const cfg = normalizePlanOptions(options);
  const signal = options && options.signal;
  const log = [];
  let executed = 0;
  let consensus = null;
  let stoppedBy = 'completed';

  for (const step of plan.steps) {
    if (signal && signal.aborted) {
      stoppedBy = 'cancelled';
      break;
    }
    if (executed >= cfg.maxSteps) {
      stoppedBy = 'max-steps-reached';
      break;
    }
    const result = await executor(step, { log: log.slice(), consensus });
    executed += 1;
    log.push({ step, result });

    if (step.kind === 'consensus-check') {
      const answers = Array.isArray(result && result.answers) ? result.answers : [];
      consensus = evaluateConsensus(answers, cfg);
      if (consensus.consensus) {
        stoppedBy = 'consensus-reached';
        break;
      }
    }
    if (step.kind === 'final-decision') {
      stoppedBy = 'final-decision-reached';
      break;
    }
  }

  return { executed, stoppedBy, consensus, log };
}

function buildPlanSummary(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.steps)) {
    throw new TypeError('plan must be an object with a steps array');
  }
  const counts = new Map();
  for (const step of plan.steps) {
    counts.set(step.kind, (counts.get(step.kind) || 0) + 1);
  }
  const parts = [...counts.entries()].map(([kind, count]) => `${kind}x${count}`);
  return `strategy=${plan.strategy} complexity=${plan.complexity} steps=${plan.steps.length} [${parts.join(', ')}]`;
}

function createOrchestrator(config) {
  const rules = normalizeRules(config && config.rules);
  const planOptions = normalizePlanOptions(config && config.planOptions);
  return {
    classifyComplexity(query) {
      return classifyComplexity(query, rules);
    },
    planCollaboration(complexity, overrides) {
      return planCollaboration(complexity, { ...planOptions, ...(isPlainObject(overrides) ? overrides : {}) });
    },
    evaluateConsensus(answers, overrides) {
      return evaluateConsensus(answers, { ...planOptions, ...(isPlainObject(overrides) ? overrides : {}) });
    },
    runPlan(plan, executor, overrides) {
      return runPlan(plan, executor, { ...planOptions, ...(isPlainObject(overrides) ? overrides : {}) });
    },
    buildPlanSummary,
    describe() {
      return {
        name: PLUGIN_NAME,
        rules,
        planOptions
      };
    }
  };
}

const plugin = {
  name: PLUGIN_NAME,
  inject: ['systemPrompt'],
  apply(ctx, config) {
    if (!ctx || typeof ctx !== 'object') {
      throw new TypeError('ctx is required');
    }
    const orchestrator = createOrchestrator(config);

    if (typeof ctx.provide === 'function') {
      ctx.provide(SERVICE_KEY, orchestrator);
    }

    if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      // `systemPrompt.section()` registers a Cordis fiber effect in the calling
      // context and returns that effect's disposer, so the guidance section is
      // removed automatically when this plugin unloads. Calling it directly (no
      // extra `ctx.effect` wrapper) keeps exactly one disposer per registration.
      ctx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: 900,
        text: () => {
          const info = orchestrator.describe();
          return [
            'Adaptive medical collaboration orchestration is available.',
            `Service: ${SERVICE_KEY}.`,
            `Default max rounds: ${info.planOptions.maxRounds}; consensus threshold: ${info.planOptions.consensusThreshold}.`,
            'Use the orchestrator to classify query complexity, plan solo/MDT/ICT collaboration, and evaluate consensus before final decision.'
          ].join(' ');
        }
      });
    }

    // Cordis runs `apply` as an effect body: its return value is validated as a
    // disposer, so returning the orchestrator object would throw "Invalid effect"
    // and leave the plugin inactive. The service and prompt section registered
    // above are fiber effects and are disposed automatically on unload.
  }
};

export default plugin;
export {
  PLUGIN_NAME,
  SERVICE_KEY,
  PROMPT_SECTION,
  COMPLEXITY,
  COMPLEXITY_VALUES,
  DEFAULT_RULES,
  DEFAULT_PLAN_OPTIONS,
  classifyComplexity,
  computeAnswerDistribution,
  shannonEntropy,
  evaluateConsensus,
  planCollaboration,
  runPlan,
  buildPlanSummary,
  createOrchestrator
};
