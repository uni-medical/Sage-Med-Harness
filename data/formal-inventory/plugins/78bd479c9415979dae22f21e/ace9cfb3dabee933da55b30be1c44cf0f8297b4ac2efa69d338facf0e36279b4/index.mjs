// LOCKED: false
export const name = 'tune-evidence-feedback';
export const inject = [];

export const SERVICE_KEY = 'tuneEvidenceFeedback';

// ---------------------------------------------------------------------------
// Pure logic: interface library and per-interface utility aggregation
// ---------------------------------------------------------------------------

export const INTERFACE_LIBRARY = Object.freeze([
  'overlay',
  'outline',
  'outline_cyan',
  'contour_fill',
  'bbox',
  'circle',
  'crosshair',
  'arrow',
  'caliper',
  'crop',
  'inset',
  'mask_only',
]);

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw new TypeError(`${label} must be a boolean`);
  }
}

/**
 * Validate and normalize a single rollout record.
 * A rollout is one (question, interface) attempt of the evidence-conditioned branch.
 */
export function normalizeRollout(input) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('rollout must be an object');
  }
  const { questionId, interfaceName, evidenceCorrect } = input;
  assertNonEmptyString(questionId, 'rollout.questionId');
  assertNonEmptyString(interfaceName, 'rollout.interfaceName');
  assertBoolean(evidenceCorrect, 'rollout.evidenceCorrect');
  return Object.freeze({ questionId, interfaceName, evidenceCorrect });
}

/**
 * Aggregate evidence-conditioned correctness per interface.
 * Returns per-interface counts plus the argmax interface (ties broken by
 * library order, then lexicographic, so the result is deterministic).
 */
export function interfaceUtility(rollouts, library = INTERFACE_LIBRARY) {
  if (!Array.isArray(rollouts)) {
    throw new TypeError('rollouts must be an array');
  }
  if (!Array.isArray(library) || library.length === 0) {
    throw new TypeError('library must be a non-empty array');
  }
  const order = new Map();
  library.forEach((iface, index) => {
    assertNonEmptyString(iface, 'library entry');
    if (!order.has(iface)) order.set(iface, index);
  });

  const stats = new Map();
  for (const iface of order.keys()) {
    stats.set(iface, { interfaceName: iface, attempts: 0, correct: 0 });
  }

  for (const raw of rollouts) {
    const rollout = normalizeRollout(raw);
    const bucket = stats.get(rollout.interfaceName);
    if (!bucket) {
      // Interfaces outside the declared library are ignored rather than
      // silently inflating the argmax.
      continue;
    }
    bucket.attempts += 1;
    if (rollout.evidenceCorrect) bucket.correct += 1;
  }

  const table = [...stats.values()].map((entry) => ({
    interfaceName: entry.interfaceName,
    attempts: entry.attempts,
    correct: entry.correct,
    accuracy: entry.attempts === 0 ? null : entry.correct / entry.attempts,
  }));

  let best = null;
  for (const row of table) {
    if (row.attempts === 0) continue;
    if (best === null) {
      best = row;
      continue;
    }
    if (row.accuracy > best.accuracy) {
      best = row;
    } else if (row.accuracy === best.accuracy) {
      const rowOrder = order.get(row.interfaceName);
      const bestOrder = order.get(best.interfaceName);
      if (rowOrder < bestOrder) best = row;
    }
  }

  return {
    table,
    bestInterface: best === null ? null : best.interfaceName,
    bestAccuracy: best === null ? null : best.accuracy,
    totalAttempts: table.reduce((sum, row) => sum + row.attempts, 0),
  };
}

// ---------------------------------------------------------------------------
// Pure logic: decisive pair selection and Critic scoring
// ---------------------------------------------------------------------------

/**
 * Validate and normalize one (no-tool, evidence-conditioned) answer pair.
 * The normalized record keeps both answer strings so a stored pair can be
 * classified again without losing the evidence it was derived from.
 */
export function normalizePair(input) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('pair must be an object');
  }
  const { questionId, noToolAnswer, evidenceAnswer, noToolCorrect, evidenceCorrect } = input;
  assertNonEmptyString(questionId, 'pair.questionId');
  assertNonEmptyString(noToolAnswer, 'pair.noToolAnswer');
  assertNonEmptyString(evidenceAnswer, 'pair.evidenceAnswer');
  assertBoolean(noToolCorrect, 'pair.noToolCorrect');
  assertBoolean(evidenceCorrect, 'pair.evidenceCorrect');
  return Object.freeze({ questionId, noToolAnswer, evidenceAnswer, noToolCorrect, evidenceCorrect });
}

/**
 * Classify a (no-tool, evidence-conditioned) answer pair.
 * decisive  : answers differ and exactly one is correct
 * non-decisive: answers differ and both correct or both wrong
 * identical : answers are the same string
 *
 * The result carries the normalized answers as well as the classification, so
 * a classified record remains a valid input to {@link classifyPair} and can be
 * stored without truncating its source evidence.
 */
export function classifyPair(input) {
  const pair = normalizePair(input);
  const sameAnswer = pair.noToolAnswer === pair.evidenceAnswer;
  const decisive = !sameAnswer && pair.noToolCorrect !== pair.evidenceCorrect;
  return Object.freeze({
    ...pair,
    kind: sameAnswer ? 'identical' : decisive ? 'decisive' : 'non-decisive',
    decisive,
  });
}

/**
 * Select decisive pairs only. Non-decisive and identical pairs are counted
 * separately so Critic accuracy is never diluted by pairs where either
 * selection is equally correct.
 */
export function selectDecisivePairs(pairs) {
  if (!Array.isArray(pairs)) {
    throw new TypeError('pairs must be an array');
  }
  const decisive = [];
  let nonDecisive = 0;
  let identical = 0;
  for (const raw of pairs) {
    const classified = classifyPair(raw);
    if (classified.kind === 'decisive') {
      decisive.push(classified);
    } else if (classified.kind === 'non-decisive') {
      nonDecisive += 1;
    } else {
      identical += 1;
    }
  }
  return { decisive, nonDecisive, identical };
}

/**
 * Score Critic selections on decisive pairs.
 * Each selection is 'no-tool' | 'evidence'. A selection is correct when it
 * picks the branch that is actually correct.
 */
export function scoreCritic(decisivePairs, selections) {
  if (!Array.isArray(decisivePairs)) {
    throw new TypeError('decisivePairs must be an array');
  }
  if (!Array.isArray(selections)) {
    throw new TypeError('selections must be an array');
  }
  if (selections.length !== decisivePairs.length) {
    throw new RangeError('selections length must match decisivePairs length');
  }
  let correct = 0;
  let choseEvidence = 0;
  for (let i = 0; i < decisivePairs.length; i += 1) {
    const pair = decisivePairs[i];
    const choice = selections[i];
    if (choice !== 'no-tool' && choice !== 'evidence') {
      throw new TypeError(`selection[${i}] must be 'no-tool' or 'evidence'`);
    }
    if (choice === 'evidence') choseEvidence += 1;
    const pickedCorrect = choice === 'evidence' ? pair.evidenceCorrect : pair.noToolCorrect;
    if (pickedCorrect) correct += 1;
  }
  const total = decisivePairs.length;
  return {
    total,
    correct,
    accuracy: total === 0 ? null : correct / total,
    evidenceSelectionRate: total === 0 ? null : choseEvidence / total,
  };
}

// ---------------------------------------------------------------------------
// Pure logic: corrections / harmful flips relative to the no-tool baseline
// ---------------------------------------------------------------------------

/**
 * Compute corrections (wrong -> right) and harmful flips (right -> wrong)
 * as rates over all evaluated questions, relative to the same no-tool
 * baseline. Also reports aggregate accuracy for both branches so the
 * information-bias trade-off is visible next to the aggregate number.
 */
export function evidenceTradeoff(pairs) {
  if (!Array.isArray(pairs)) {
    throw new TypeError('pairs must be an array');
  }
  let total = 0;
  let corrections = 0;
  let harmfulFlips = 0;
  let noToolCorrectCount = 0;
  let evidenceCorrectCount = 0;

  for (const raw of pairs) {
    const classified = classifyPair(raw);
    total += 1;
    if (classified.noToolCorrect) noToolCorrectCount += 1;
    if (classified.evidenceCorrect) evidenceCorrectCount += 1;
    if (!classified.noToolCorrect && classified.evidenceCorrect) corrections += 1;
    if (classified.noToolCorrect && !classified.evidenceCorrect) harmfulFlips += 1;
  }

  return {
    total,
    corrections,
    harmfulFlips,
    correctionRate: total === 0 ? null : corrections / total,
    harmfulFlipRate: total === 0 ? null : harmfulFlips / total,
    noToolAccuracy: total === 0 ? null : noToolCorrectCount / total,
    evidenceAccuracy: total === 0 ? null : evidenceCorrectCount / total,
  };
}

// ---------------------------------------------------------------------------
// Plugin wiring
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const library = Array.isArray(config.interfaces) && config.interfaces.length > 0
    ? config.interfaces.slice()
    : INTERFACE_LIBRARY.slice();

  const rollouts = [];
  const pairs = [];
  const selections = [];
  const eventLog = [];

  const service = {
    recordRollout(input) {
      const rollout = normalizeRollout(input);
      rollouts.push(rollout);
      return rollout;
    },
    recordPair(input) {
      // Store the full normalized pair (answers included) so later queries can
      // re-classify it instead of operating on a truncated record.
      const classified = classifyPair(input);
      pairs.push(classified);
      return classified;
    },
    recordCriticSelection(questionId, choice) {
      assertNonEmptyString(questionId, 'questionId');
      if (choice !== 'no-tool' && choice !== 'evidence') {
        throw new TypeError("choice must be 'no-tool' or 'evidence'");
      }
      selections.push({ questionId, choice });
      return { questionId, choice };
    },
    interfaceUtility() {
      return interfaceUtility(rollouts, library);
    },
    decisivePairs() {
      return selectDecisivePairs(pairs);
    },
    criticScore() {
      const { decisive } = selectDecisivePairs(pairs);
      const byId = new Map();
      for (const sel of selections) {
        if (!byId.has(sel.questionId)) byId.set(sel.questionId, sel.choice);
      }
      const ordered = [];
      for (const pair of decisive) {
        const choice = byId.get(pair.questionId);
        if (choice === undefined) {
          throw new Error(`missing critic selection for decisive pair ${pair.questionId}`);
        }
        ordered.push(choice);
      }
      return scoreCritic(decisive, ordered);
    },
    tradeoff() {
      return evidenceTradeoff(pairs);
    },
    snapshot() {
      return {
        rolloutCount: rollouts.length,
        pairCount: pairs.length,
        selectionCount: selections.length,
        eventCount: eventLog.length,
        interfaceUtility: interfaceUtility(rollouts, library),
        decisive: selectDecisivePairs(pairs),
        tradeoff: evidenceTradeoff(pairs),
      };
    },
    observedEvents() {
      return eventLog.map((entry) => ({ ...entry }));
    },
    reset() {
      rollouts.length = 0;
      pairs.length = 0;
      selections.length = 0;
      eventLog.length = 0;
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (typeof ctx.on === 'function') {
    // Observe-only listener: it records event metadata only and never derives
    // answers from message content. VQA records arrive through the service.
    ctx.on('session/event', (session, event) => {
      const sessionId = session && session.id ? String(session.id) : 'unknown';
      const type = event && typeof event.type === 'string' ? event.type : 'unknown';
      eventLog.push({ sessionId, type, at: eventLog.length });
      if (eventLog.length > 10000) eventLog.shift();
    });
  }

  return service;
}

export default { name, inject, apply };