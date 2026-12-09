// LOCKED: false
// LOCKED: false
export const name = 'mai-dxo-panel';
export const inject = ['systemPrompt'];

const PREFIX = 'maiDxoPanel';
const MAX_TESTS_PER_ROUND = 3;
const MAX_QUESTIONS_PER_ROUND = 5;
const DEFAULT_CERTAINTY_THRESHOLD = 0.85;
const DEFAULT_MAX_ROUNDS = 12;
const DEFAULT_VISIT_COST = 300;
const DEFAULT_MAX_BUDGET = null;
const ROLES = ['hypothesis', 'testChooser', 'challenger', 'stewardship', 'checklist'];
const ACTIONS = ['question', 'test', 'diagnose'];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v.trim();
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return v;
}

function assertNonNegativeNumber(v, label) {
  const n = assertFiniteNumber(v, label);
  if (n < 0) throw new RangeError(`${label} must be >= 0`);
  return n;
}

function clamp01(v) {
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

/** Normalize a probability-ranked differential list. */
export function normalizeDifferential(list) {
  if (!Array.isArray(list)) throw new TypeError('differential must be an array');
  const cleaned = [];
  for (const item of list) {
    if (!isPlainObject(item)) throw new TypeError('differential item must be an object');
    const label = assertNonEmptyString(item.label, 'differential item label');
    const probability = assertNonNegativeNumber(item.probability, 'differential item probability');
    cleaned.push({ label, probability });
  }
  const total = cleaned.reduce((s, d) => s + d.probability, 0);
  if (cleaned.length === 0) return [];
  if (total <= 0) {
    const uniform = 1 / cleaned.length;
    return cleaned.map((d) => ({ label: d.label, probability: uniform }));
  }
  return cleaned
    .map((d) => ({ label: d.label, probability: d.probability / total }))
    .sort((a, b) => b.probability - a.probability || a.label.localeCompare(b.label));
}

/** Bayesian-ish update: multiply prior by likelihood ratio per hypothesis, then renormalize. */
export function updateDifferential(prior, likelihoodRatios) {
  const normalized = normalizeDifferential(prior);
  if (!isPlainObject(likelihoodRatios)) throw new TypeError('likelihoodRatios must be an object');
  const updated = normalized.map((d) => {
    const lr = likelihoodRatios[d.label];
    const factor = lr === undefined ? 1 : assertNonNegativeNumber(lr, `likelihood ratio for ${d.label}`);
    return { label: d.label, probability: d.probability * factor };
  });
  return normalizeDifferential(updated);
}

/** Top-k hypotheses by probability. */
export function topHypotheses(differential, k = 3) {
  const normalized = normalizeDifferential(differential);
  if (!Number.isInteger(k) || k < 1) throw new RangeError('k must be a positive integer');
  return normalized.slice(0, k);
}

/** Certainty = probability mass of the leading hypothesis. */
export function certaintyOf(differential) {
  const normalized = normalizeDifferential(differential);
  if (normalized.length === 0) return 0;
  return clamp01(normalized[0].probability);
}

/**
 * Dr. Test-Chooser: pick up to `limit` tests that maximally discriminate between leading hypotheses.
 * Each candidate test carries `discriminates` (list of hypothesis labels it separates) and `cost`.
 * Score = discrimination coverage / (1 + cost). Deterministic tie-break by name.
 */
export function selectTests(candidates, leadingLabels, limit = MAX_TESTS_PER_ROUND) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (!Array.isArray(leadingLabels)) throw new TypeError('leadingLabels must be an array');
  if (!Number.isInteger(limit) || limit < 0) throw new RangeError('limit must be a non-negative integer');
  const leading = new Set(leadingLabels.map((l) => assertNonEmptyString(l, 'leading label')));
  const scored = [];
  for (const c of candidates) {
    if (!isPlainObject(c)) throw new TypeError('candidate test must be an object');
    const testName = assertNonEmptyString(c.name, 'candidate test name');
    const cost = assertNonNegativeNumber(c.cost, `cost for ${testName}`);
    const discriminates = Array.isArray(c.discriminates) ? c.discriminates : [];
    const covered = new Set();
    for (const d of discriminates) {
      const label = assertNonEmptyString(d, 'discriminates label');
      if (leading.has(label)) covered.add(label);
    }
    const coverage = covered.size;
    const score = coverage / (1 + cost);
    scored.push({ name: testName, cost, coverage, score });
  }
  scored.sort((a, b) => b.score - a.score || a.cost - b.cost || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => ({ name: s.name, cost: s.cost, coverage: s.coverage }));
}

/**
 * Dr. Stewardship: given selected tests and a budget state, approve/veto and propose cheaper alternatives.
 * Returns { approved, vetoed, totalCost, remainingBudget, overBudget }.
 */
export function applyStewardship(selectedTests, budgetState) {
  if (!Array.isArray(selectedTests)) throw new TypeError('selectedTests must be an array');
  const state = isPlainObject(budgetState) ? budgetState : {};
  const spent = state.spent === undefined ? 0 : assertNonNegativeNumber(state.spent, 'spent');
  const maxBudget = state.maxBudget === undefined || state.maxBudget === null
    ? null
    : assertNonNegativeNumber(state.maxBudget, 'maxBudget');
  const approved = [];
  const vetoed = [];
  let running = spent;
  for (const t of selectedTests) {
    if (!isPlainObject(t)) throw new TypeError('selected test must be an object');
    const testName = assertNonEmptyString(t.name, 'selected test name');
    const cost = assertNonNegativeNumber(t.cost, `cost for ${testName}`);
    if (maxBudget !== null && running + cost > maxBudget) {
      vetoed.push({ name: testName, cost, reason: 'budget-exceeded' });
    } else {
      approved.push({ name: testName, cost });
      running += cost;
    }
  }
  const totalCost = approved.reduce((s, t) => s + t.cost, 0);
  return {
    approved,
    vetoed,
    totalCost,
    remainingBudget: maxBudget === null ? null : Math.max(0, maxBudget - running),
    overBudget: maxBudget !== null && running > maxBudget,
  };
}

/**
 * Dr. Challenger: flag anchoring when the leading hypothesis has not changed across rounds
 * while contradictory evidence exists, and propose falsification tests.
 */
export function challengeAnchoring(history, contradictoryEvidence = []) {
  if (!Array.isArray(history)) throw new TypeError('history must be an array');
  if (!Array.isArray(contradictoryEvidence)) throw new TypeError('contradictoryEvidence must be an array');
  const leads = history
    .map((h) => (isPlainObject(h) && typeof h.lead === 'string' ? h.lead : null))
    .filter((l) => l !== null);
  const anchored = leads.length >= 2 && leads.every((l) => l === leads[0]);
  const contradictions = contradictoryEvidence.map((c) => assertNonEmptyString(c, 'contradictory evidence'));
  return {
    anchored,
    lead: leads.length ? leads[leads.length - 1] : null,
    contradictions,
    shouldFalsify: anchored && contradictions.length > 0,
  };
}

/**
 * Dr. Checklist: validate a proposed action payload for internal consistency.
 * Returns { valid, errors }.
 */
export function validateAction(action) {
  const errors = [];
  if (!isPlainObject(action)) return { valid: false, errors: ['action must be an object'] };
  if (!ACTIONS.includes(action.type)) {
    errors.push(`action.type must be one of ${ACTIONS.join(', ')}`);
  }
  if (action.type === 'question') {
    if (!Array.isArray(action.questions) || action.questions.length === 0) {
      errors.push('question action requires non-empty questions array');
    } else if (action.questions.length > MAX_QUESTIONS_PER_ROUND) {
      errors.push(`question action exceeds ${MAX_QUESTIONS_PER_ROUND} questions`);
    } else {
      for (const q of action.questions) {
        if (typeof q !== 'string' || q.trim() === '') errors.push('question must be non-empty string');
      }
    }
  }
  if (action.type === 'test') {
    if (!Array.isArray(action.tests) || action.tests.length === 0) {
      errors.push('test action requires non-empty tests array');
    } else if (action.tests.length > MAX_TESTS_PER_ROUND) {
      errors.push(`test action exceeds ${MAX_TESTS_PER_ROUND} tests`);
    } else {
      for (const t of action.tests) {
        if (!isPlainObject(t)) errors.push('test entry must be an object');
        else if (typeof t.name !== 'string' || t.name.trim() === '') errors.push('test name must be non-empty string');
      }
    }
  }
  if (action.type === 'diagnose') {
    if (typeof action.diagnosis !== 'string' || action.diagnosis.trim() === '') {
      errors.push('diagnose action requires non-empty diagnosis string');
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Chain of Debate: run one round of the five-role panel over the current state.
 * Deterministic: given the same state and candidate tests, produces the same action.
 */
export function runDebateRound(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const differential = normalizeDifferential(state.differential || []);
  const leading = topHypotheses(differential, 3);
  const leadingLabels = leading.map((d) => d.label);
  const certainty = certaintyOf(differential);
  const threshold = state.certaintyThreshold === undefined
    ? DEFAULT_CERTAINTY_THRESHOLD
    : clamp01(assertFiniteNumber(state.certaintyThreshold, 'certaintyThreshold'));
  const round = Number.isInteger(state.round) ? state.round : 0;
  const maxRounds = Number.isInteger(state.maxRounds) ? state.maxRounds : DEFAULT_MAX_ROUNDS;

  const debate = [];
  debate.push({ role: 'hypothesis', note: `top-3: ${leadingLabels.join(' | ') || 'none'}`, certainty });

  if (certainty >= threshold && leadingLabels.length > 0) {
    debate.push({ role: 'testChooser', note: 'certainty threshold met; no further tests' });
    debate.push({ role: 'challenger', note: 'no falsification required' });
    debate.push({ role: 'stewardship', note: 'no spend' });
    debate.push({ role: 'checklist', note: 'diagnose action validated' });
    const action = { type: 'diagnose', diagnosis: leadingLabels[0] };
    return { action, debate, differential, certainty, round, maxRounds };
  }

  if (round >= maxRounds) {
    debate.push({ role: 'testChooser', note: 'round limit reached' });
    debate.push({ role: 'challenger', note: 'round limit reached' });
    debate.push({ role: 'stewardship', note: 'round limit reached' });
    debate.push({ role: 'checklist', note: 'forced diagnose action validated' });
    const action = { type: 'diagnose', diagnosis: leadingLabels[0] || 'undetermined' };
    return { action, debate, differential, certainty, round, maxRounds };
  }

  const candidates = Array.isArray(state.candidateTests) ? state.candidateTests : [];
  const selected = selectTests(candidates, leadingLabels, MAX_TESTS_PER_ROUND);
  debate.push({ role: 'testChooser', note: `selected ${selected.length} test(s)` });

  const anchoring = challengeAnchoring(state.history || [], state.contradictoryEvidence || []);
  debate.push({
    role: 'challenger',
    note: anchoring.shouldFalsify ? `anchoring on ${anchoring.lead}; falsify` : 'no anchoring detected',
  });

  const stewardship = applyStewardship(selected, state.budget || {});
  debate.push({
    role: 'stewardship',
    note: `approved ${stewardship.approved.length}, vetoed ${stewardship.vetoed.length}`,
  });

  let action;
  if (stewardship.approved.length > 0) {
    action = { type: 'test', tests: stewardship.approved.map((t) => ({ name: t.name, cost: t.cost })) };
  } else if (Array.isArray(state.pendingQuestions) && state.pendingQuestions.length > 0) {
    action = { type: 'question', questions: state.pendingQuestions.slice(0, MAX_QUESTIONS_PER_ROUND) };
  } else {
    action = { type: 'question', questions: ['Please describe the current symptoms and their timeline.'] };
  }

  const check = validateAction(action);
  debate.push({ role: 'checklist', note: check.valid ? 'action validated' : `invalid: ${check.errors.join('; ')}` });
  if (!check.valid) {
    throw new Error(`checklist rejected action: ${check.errors.join('; ')}`);
  }

  return { action, debate, differential, certainty, round, maxRounds, stewardship };
}

/**
 * Ensemble: aggregate multiple independent panel results by majority vote on diagnosis,
 * tie-broken by highest certainty then lowest total cost.
 */
export function aggregateEnsemble(panelResults) {
  if (!Array.isArray(panelResults) || panelResults.length === 0) {
    throw new TypeError('panelResults must be a non-empty array');
  }
  const votes = new Map();
  for (const r of panelResults) {
    if (!isPlainObject(r)) throw new TypeError('panel result must be an object');
    const diagnosis = assertNonEmptyString(r.diagnosis, 'panel diagnosis');
    const certainty = r.certainty === undefined ? 0 : clamp01(assertFiniteNumber(r.certainty, 'panel certainty'));
    const cost = r.cost === undefined ? 0 : assertNonNegativeNumber(r.cost, 'panel cost');
    const entry = votes.get(diagnosis) || { diagnosis, count: 0, bestCertainty: 0, minCost: Infinity };
    entry.count += 1;
    entry.bestCertainty = Math.max(entry.bestCertainty, certainty);
    entry.minCost = Math.min(entry.minCost, cost);
    votes.set(diagnosis, entry);
  }
  const ranked = [...votes.values()].sort(
    (a, b) => b.count - a.count || b.bestCertainty - a.bestCertainty || a.minCost - b.minCost || a.diagnosis.localeCompare(b.diagnosis),
  );
  return { diagnosis: ranked[0].diagnosis, votes: ranked };
}

/** Create a fresh panel state. */
export function createPanelState(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  const differential = options.differential === undefined ? [] : normalizeDifferential(options.differential);
  const round = options.round === undefined ? 0 : options.round;
  if (!Number.isInteger(round) || round < 0) throw new RangeError('options.round must be a non-negative integer');
  const maxRounds = options.maxRounds === undefined ? DEFAULT_MAX_ROUNDS : options.maxRounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new RangeError('options.maxRounds must be a positive integer');
  return {
    differential,
    round,
    maxRounds,
    certaintyThreshold: options.certaintyThreshold === undefined ? DEFAULT_CERTAINTY_THRESHOLD : options.certaintyThreshold,
    budget: options.budget === undefined ? { spent: 0, maxBudget: DEFAULT_MAX_BUDGET } : options.budget,
    candidateTests: options.candidateTests === undefined ? [] : options.candidateTests,
    pendingQuestions: options.pendingQuestions === undefined ? [] : options.pendingQuestions,
    contradictoryEvidence: options.contradictoryEvidence === undefined ? [] : options.contradictoryEvidence,
    history: options.history === undefined ? [] : options.history,
  };
}

/** Advance panel state after a round result. */
export function advancePanelState(state, roundResult) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(roundResult)) throw new TypeError('roundResult must be an object');
  const next = { ...state, round: (state.round || 0) + 1 };
  if (roundResult.differential) next.differential = normalizeDifferential(roundResult.differential);
  if (roundResult.action && roundResult.action.type === 'test' && roundResult.stewardship) {
    const spent = (state.budget && state.budget.spent) || 0;
    const totalCost = assertNonNegativeNumber(roundResult.stewardship.totalCost, 'round totalCost');
    next.budget = { ...(state.budget || {}), spent: spent + totalCost };
  }
  const lead = next.differential.length ? next.differential[0].label : null;
  next.history = [...(state.history || []), { round: next.round, lead }];
  return next;
}

function formatHypothesisLines(leading) {
  if (!leading.length) return ['Current top hypotheses: none yet.'];
  const lines = ['Current top hypotheses:'];
  for (const d of leading) lines.push(`- ${d.label}: ${(d.probability * 100).toFixed(1)}%`);
  return lines;
}

/** Build the panel prompt section text for the current state (optionally with a round decision). */
export function buildPanelPrompt(state, roundResult) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const differential = normalizeDifferential(state.differential || []);
  const leading = topHypotheses(differential, 3);
  const action = (roundResult && roundResult.action) || state.action || null;
  const stewardship = (roundResult && roundResult.stewardship) || state.stewardship || null;
  const round = Number.isInteger(state.round) ? state.round : 0;
  const maxRounds = Number.isInteger(state.maxRounds) ? state.maxRounds : DEFAULT_MAX_ROUNDS;
  const threshold = state.certaintyThreshold === undefined ? DEFAULT_CERTAINTY_THRESHOLD : state.certaintyThreshold;

  const lines = [
    'You are operating as a five-role diagnostic panel (MAI-DxO style).',
    'Roles: Dr. Hypothesis (probability-ranked differential), Dr. Test-Chooser (up to 3 discriminating tests),',
    'Dr. Challenger (anchoring and falsification), Dr. Stewardship (cost control), Dr. Checklist (validity).',
    'Each round, deliberate as these five roles and choose exactly one of: ask questions, order tests, or commit to a diagnosis.',
    `Round ${round} of ${maxRounds}.`,
    `Certainty threshold for diagnosis: ${threshold}.`,
    ...formatHypothesisLines(leading),
  ];

  const budget = state.budget || {};
  if (budget.maxBudget !== undefined && budget.maxBudget !== null) {
    lines.push(`Budget: spent ${budget.spent || 0} of ${budget.maxBudget}.`);
  }

  if (action && ACTIONS.includes(action.type)) {
    lines.push(`Panel action: ${action.type}`);
    if (action.type === 'test') {
      const tests = Array.isArray(action.tests) ? action.tests : [];
      const rendered = tests.map((t) => `${t.name} (cost ${t.cost})`).join(', ');
      lines.push(`Approved tests (${tests.length}): ${rendered || 'none'}.`);
    } else if (action.type === 'diagnose') {
      lines.push(`Committed diagnosis: ${action.diagnosis}`);
    } else {
      const questions = Array.isArray(action.questions) ? action.questions : [];
      lines.push(`Pending questions: ${questions.join(' | ') || 'none'}.`);
    }
  }

  if (stewardship) {
    const approved = Array.isArray(stewardship.approved) ? stewardship.approved : [];
    const vetoed = Array.isArray(stewardship.vetoed) ? stewardship.vetoed : [];
    lines.push(`Budget gate: approved ${approved.length} test(s), vetoed ${vetoed.length} test(s).`);
    if (vetoed.length) lines.push(`Vetoed before execution: ${vetoed.map((t) => t.name).join(', ')}.`);
  }

  if (state.contradictoryEvidence && state.contradictoryEvidence.length) {
    lines.push(`Contradictory evidence to challenge: ${state.contradictoryEvidence.join(' | ')}.`);
  }

  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = isPlainObject(config) ? config : {};
  const certaintyThreshold = cfg.certaintyThreshold === undefined
    ? DEFAULT_CERTAINTY_THRESHOLD
    : clamp01(assertFiniteNumber(cfg.certaintyThreshold, 'config.certaintyThreshold'));
  const maxRounds = cfg.maxRounds === undefined ? DEFAULT_MAX_ROUNDS : cfg.maxRounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new RangeError('config.maxRounds must be a positive integer');
  const maxBudget = cfg.maxBudget === undefined || cfg.maxBudget === null
    ? null
    : assertNonNegativeNumber(cfg.maxBudget, 'config.maxBudget');

  const service = {
    _activeState: null,
    _activeRound: null,
    _activeSessionId: null,
    _advancedThisStep: false,

    createPanelState(options = {}) {
      const state = createPanelState({ certaintyThreshold, maxRounds, budget: { spent: 0, maxBudget }, ...options });
      const roundResult = runDebateRound(state);
      publish(state, roundResult, null);
      return state;
    },

    runDebateRound(state) {
      const roundResult = runDebateRound(state);
      publish(state, roundResult, null);
      return roundResult;
    },

    advancePanelState(state, roundResult) {
      return advancePanelState(state, roundResult);
    },

    aggregateEnsemble,
    buildPanelPrompt,
    normalizeDifferential,
    updateDifferential,
    topHypotheses,
    certaintyOf,
    selectTests,
    applyStewardship,
    challengeAnchoring,
    validateAction,

    /** Publish a concrete panel state into the model-visible prompt context. */
    setActiveState(state, roundResult, sessionId = null) {
      if (!isPlainObject(state)) throw new TypeError('state must be an object');
      const resolved = roundResult && roundResult.action ? roundResult : runDebateRound(state);
      publish(state, resolved, sessionId);
      return service._activeState;
    },

    getActiveState() {
      return service._activeState;
    },

    resetActiveState() {
      service._activeState = null;
      service._activeRound = null;
      service._activeSessionId = null;
      service._advancedThisStep = false;
    },

    constants: {
      MAX_TESTS_PER_ROUND,
      MAX_QUESTIONS_PER_ROUND,
      DEFAULT_VISIT_COST,
      ROLES,
      ACTIONS,
    },
  };

  function publish(state, roundResult, sessionId) {
    service._activeState = {
      ...state,
      action: roundResult ? roundResult.action : null,
      stewardship: roundResult ? roundResult.stewardship : null,
      debate: roundResult ? roundResult.debate : [],
      certainty: roundResult ? roundResult.certainty : 0,
      round: Number.isInteger(state.round) ? state.round : 0,
      maxRounds: Number.isInteger(state.maxRounds) ? state.maxRounds : DEFAULT_MAX_ROUNDS,
    };
    service._activeRound = roundResult || null;
    service._activeSessionId = sessionId ?? null;
    service._advancedThisStep = false;
  }

  function handleSessionEvent(session, event) {
    const state = service._activeState;
    if (!state || !event) return;
    const sessionId = session && typeof session.id === 'string' ? session.id : null;

    if (event.type === 'turn/start' || event.type === 'step/start') {
      service._advancedThisStep = false;
      return;
    }
    if (event.type === 'tool/call') {
      if (service._activeSessionId === null && sessionId) service._activeSessionId = sessionId;
      return;
    }
    if (event.type !== 'tool/result') return;
    if (event.data && event.data.message && event.data.message.isError === true) return;
    if (service._activeSessionId !== null && sessionId && sessionId !== service._activeSessionId) return;
    if (service._advancedThisStep) return;

    const previous = service._activeRound;
    if (!previous || !previous.action || previous.action.type !== 'test') return;

    // The model-visible action ordered these tests; execution is represented only
    // by the host's real tool/result event, never by a synthetic emit.
    const next = advancePanelState(state, previous);
    if (Array.isArray(next.candidateTests)) {
      const executed = new Set((previous.action.tests || []).map((t) => t.name));
      next.candidateTests = next.candidateTests.filter((t) => !executed.has(t.name));
    }
    const nextRound = runDebateRound(next);
    service._advancedThisStep = true;
    publish(next, nextRound, sessionId ?? service._activeSessionId);
    service._advancedThisStep = true;
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.debate`,
      order: 40,
      text: () => {
        const state = service._activeState;
        if (!state) return 'MAI-DxO panel: no active panel state.';
        return buildPanelPrompt(state);
      },
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        handleSessionEvent(session, event);
      } catch {
        // Panel bookkeeping must never break the host's native tool loop.
      }
    }, { global: true });
  }

  return service;
}

export default { name, inject, apply };