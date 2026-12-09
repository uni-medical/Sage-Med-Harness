// LOCKED: false
// LOCKED: false
/**
 * Offline evaluation-feedback mechanism for the cognitive-bias multi-agent
 * diagnostic protocol (Ke et al., J Med Internet Res 2024;26:e59439).
 *
 * The mechanism sits *after* diagnostic answers are produced: it ingests
 * answer/review/bias records, grades answers with deterministic exact
 * (normalized) matching, aggregates repeated runs per scenario+configuration,
 * combines two independent reviewers with a consensus-required disagreement
 * flag, counts bias/hallucination annotations, and compares against a human
 * baseline with a two-sided Fisher exact test.
 *
 * Results are exposed only through the read-only service
 * `evalFeedbackBiasMultiagent`. Nothing here feeds scores back into an Agent,
 * system prompt, or model context, so there is no online-learning loop.
 *
 * Real integration: `apply` observes the host session event stream
 * (`session/event`) and consumes evaluation records published as session
 * events. The DSH SessionEvent record body is `event.data`.
 *
 * Limitations: this is an acceptance-scoped offline evaluator. It does not
 * run or orchestrate a multi-agent discussion, does not perform clinical
 * validation, and does not implement adaptive re-training.
 */

const PLUGIN_NAME = 'eval-feedback-bias-multiagent';
const SERVICE_KEY = 'evalFeedbackBiasMultiagent';
const HOST_SESSION_PACKAGE = '@deepseek-ai/dsh-session';

// Only the host's own `appendPluginRecord` marks a session record ignorable,
// and DSH session persistence refuses to read back a log whose unknown
// required event types lack that mark. Its accepted names are `plugin:`
// followed by lowercase slash-separated segments, so the canonical names use
// the kebab-case plugin name. The bare pre-repair names are still read because
// they may already exist in a live event feed, but publishing them (or the
// camel-case alias, which the host rejects as malformed) is refused with the
// canonical name instead of corrupting the session log for every later replay.
const RECORD_NAMESPACE = `plugin:${PLUGIN_NAME}`;
const RECORD_SUFFIXES = Object.freeze(['answer', 'biasAnnotation', 'review']);
const canonicalRecordType = (suffix) => `${RECORD_NAMESPACE}/${suffix}`;

const OWN_EVENT_ALIASES = new Map();
for (const suffix of RECORD_SUFFIXES) {
  const canonical = canonicalRecordType(suffix);
  OWN_EVENT_ALIASES.set(canonical, canonical);
  OWN_EVENT_ALIASES.set(`${SERVICE_KEY}/${suffix}`, canonical);
  OWN_EVENT_ALIASES.set(`plugin:${SERVICE_KEY}/${suffix}`, canonical);
}
const everyOwnEventType = () => [...OWN_EVENT_ALIASES.keys()];
const ownEventTypesFor = (suffix) =>
  new Set(everyOwnEventType().filter((type) => OWN_EVENT_ALIASES.get(type) === canonicalRecordType(suffix)));
const PLUGIN_RECORD_TYPES = new Set(RECORD_SUFFIXES.map(canonicalRecordType));

const ANSWER_EVENT_TYPES = ownEventTypesFor('answer');
const BIAS_EVENT_TYPES = ownEventTypesFor('biasAnnotation');
const REVIEW_EVENT_TYPES = ownEventTypesFor('review');

const BIAS_TYPES = Object.freeze([
  'anchoring',
  'confirmation',
  'availability',
  'premature-closure',
  'other',
]);

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Deterministic exact-match grading.
 * A candidate is correct only if its normalized text equals the normalized
 * reference. Vague, empty, or whitespace-only candidates are incorrect.
 */
export function gradeAnswer(candidate, reference) {
  if (!isNonEmptyString(reference)) {
    throw new Error('reference diagnosis must be a non-empty string');
  }
  const ref = normalizeText(reference);
  if (!isNonEmptyString(candidate)) {
    return { correct: false, reason: 'empty-or-vague' };
  }
  const cand = normalizeText(candidate);
  if (cand === ref) return { correct: true, reason: 'exact-match' };
  return { correct: false, reason: 'mismatch' };
}

/**
 * Validate one answer record. Answer text may be empty (it is then graded
 * incorrect), but the identifiers and the reference diagnosis are required so
 * that a malformed record can never enter the read-only report.
 */
export function validateAnswerRecord(raw, sessionId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('answer record must be an object');
  }
  if (!isNonEmptyString(raw.scenarioId) || !isNonEmptyString(raw.configId)) {
    throw new Error('answer record requires scenarioId and configId');
  }
  if (!isNonEmptyString(raw.reference)) {
    throw new Error('answer record requires a reference diagnosis');
  }
  const record = {
    scenarioId: raw.scenarioId,
    configId: raw.configId,
    top1: raw.top1 === undefined ? '' : raw.top1,
    top2: raw.top2 === undefined ? '' : raw.top2,
    reference: raw.reference,
  };
  if (raw.runIndex !== undefined) record.runIndex = raw.runIndex;
  const sid = sessionId ?? raw.sessionId;
  if (isNonEmptyString(sid)) record.sessionId = sid;
  return record;
}

/**
 * Aggregate per-scenario/per-configuration repeated runs.
 * runs: array of { runIndex, top1, top2?, reference }
 * `consistent` is true when repeated top-1 outcomes are unanimous
 * (all correct or all incorrect), matching the paper's stability notion.
 */
export function summarizeRepeatedRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error('runs must be a non-empty array');
  }
  let top1Correct = 0;
  let top2Correct = 0;
  const perRun = [];
  for (const run of runs) {
    if (!run || typeof run !== 'object') {
      throw new Error('each run must be an object');
    }
    const g1 = gradeAnswer(run.top1, run.reference);
    const g2 = run.top2 === undefined ? { correct: false } : gradeAnswer(run.top2, run.reference);
    if (g1.correct) top1Correct += 1;
    if (g1.correct || g2.correct) top2Correct += 1;
    perRun.push({ runIndex: run.runIndex, top1Correct: g1.correct, top2Correct: g1.correct || g2.correct });
  }
  const n = runs.length;
  return {
    n,
    top1Correct,
    top2Correct,
    top1Rate: top1Correct / n,
    top2Rate: top2Correct / n,
    consistent: top1Correct === n || top1Correct === 0,
    perRun,
  };
}

/**
 * Two-reviewer grading with disagreement flagging.
 * reviewerA / reviewerB: { correct: boolean }
 * A disagreement is never resolved implicitly; it requires consensus.
 */
export function combineReviewers(reviewerA, reviewerB) {
  if (!reviewerA || typeof reviewerA.correct !== 'boolean') {
    throw new Error('reviewerA.correct must be boolean');
  }
  if (!reviewerB || typeof reviewerB.correct !== 'boolean') {
    throw new Error('reviewerB.correct must be boolean');
  }
  const agree = reviewerA.correct === reviewerB.correct;
  return {
    agree,
    requiresConsensus: !agree,
    resolved: agree ? reviewerA.correct : null,
  };
}

function logFactorial(n) {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) sum += Math.log(i);
  return sum;
}

function logChoose(n, k) {
  if (k < 0 || k > n) return -Infinity;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * Two-sided Fisher exact test on a 2x2 table.
 * table = [[a, b], [c, d]]
 * Returns { pValue, oddsRatio }.
 */
export function fisherExactTwoSided(table) {
  if (!Array.isArray(table) || table.length !== 2) {
    throw new Error('table must be 2x2');
  }
  if (!table.every((row) => Array.isArray(row) && row.length === 2)) {
    throw new Error('table must be 2x2');
  }
  const [[a, b], [c, d]] = table;
  for (const v of [a, b, c, d]) {
    if (!Number.isInteger(v) || v < 0) {
      throw new Error('table cells must be non-negative integers');
    }
  }
  const row1 = a + b;
  const row2 = c + d;
  const col1 = a + c;
  const total = row1 + row2;
  if (total === 0) throw new Error('table must have at least one observation');

  const observedLogP = logChoose(row1, a) + logChoose(row2, c) - logChoose(total, col1);
  const observedP = Math.exp(observedLogP);
  const minA = Math.max(0, col1 - row2);
  const maxA = Math.min(row1, col1);
  let pValue = 0;
  for (let x = minA; x <= maxA; x += 1) {
    const logP = logChoose(row1, x) + logChoose(row2, col1 - x) - logChoose(total, col1);
    const p = Math.exp(logP);
    if (p <= observedP + 1e-12) pValue += p;
  }
  if (pValue > 1) pValue = 1;

  let oddsRatio;
  if (b === 0 || c === 0) {
    oddsRatio = (a === 0 || d === 0) ? NaN : Infinity;
  } else {
    oddsRatio = (a * d) / (b * c);
  }
  return { pValue, oddsRatio };
}

/**
 * Validate a bias annotation record. Only known bias types and an explicit
 * boolean hallucination flag are accepted.
 */
export function validateBiasAnnotation(annotation) {
  if (!annotation || typeof annotation !== 'object') {
    throw new Error('annotation must be an object');
  }
  if (!BIAS_TYPES.includes(annotation.biasType)) {
    throw new Error(`biasType must be one of ${BIAS_TYPES.join(', ')}`);
  }
  if (typeof annotation.hallucination !== 'boolean') {
    throw new Error('hallucination must be boolean');
  }
  return { biasType: annotation.biasType, hallucination: annotation.hallucination };
}

/**
 * Aggregate bias annotations into counts.
 */
export function summarizeBiasAnnotations(annotations) {
  if (!Array.isArray(annotations)) throw new Error('annotations must be an array');
  const byType = Object.fromEntries(BIAS_TYPES.map((t) => [t, 0]));
  let hallucinations = 0;
  for (const raw of annotations) {
    const a = validateBiasAnnotation(raw);
    byType[a.biasType] += 1;
    if (a.hallucination) hallucinations += 1;
  }
  return { total: annotations.length, byType, hallucinations };
}

/**
 * Validate the human baseline that anchors the Fisher comparison.
 */
export function validateHumanBaseline(humanBaseline) {
  if (!Number.isInteger(humanBaseline.correct) || !Number.isInteger(humanBaseline.total)) {
    throw new Error('humanBaseline must have integer correct/total');
  }
  if (humanBaseline.correct < 0 || humanBaseline.total <= 0 || humanBaseline.correct > humanBaseline.total) {
    throw new Error('humanBaseline values out of range');
  }
}

/**
 * Build a full evaluation report from collected records.
 * records: array of { scenarioId, configId, runs: [{runIndex, top1, top2?, reference}] }
 * humanBaseline: { correct, total }
 */
export function buildEvaluationReport(records, humanBaseline) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('records must be a non-empty array');
  }
  const perScenario = [];
  let totalTop1 = 0;
  let totalTop2 = 0;
  let totalRuns = 0;
  for (const rec of records) {
    if (!rec || !isNonEmptyString(rec.scenarioId) || !isNonEmptyString(rec.configId)) {
      throw new Error('each record needs scenarioId and configId');
    }
    const summary = summarizeRepeatedRuns(rec.runs);
    perScenario.push({ scenarioId: rec.scenarioId, configId: rec.configId, ...summary });
    totalTop1 += summary.top1Correct;
    totalTop2 += summary.top2Correct;
    totalRuns += summary.n;
  }
  let fisher = null;
  if (humanBaseline) {
    validateHumanBaseline(humanBaseline);
    const table = [
      [totalTop2, totalRuns - totalTop2],
      [humanBaseline.correct, humanBaseline.total - humanBaseline.correct],
    ];
    fisher = fisherExactTwoSided(table);
  }
  return {
    perScenario,
    aggregate: {
      totalRuns,
      top1Correct: totalTop1,
      top2Correct: totalTop2,
      top1Rate: totalRuns ? totalTop1 / totalRuns : 0,
      top2Rate: totalRuns ? totalTop2 / totalRuns : 0,
    },
    humanBaseline: humanBaseline || null,
    fisher,
  };
}

/**
 * Create the mutable collection state owned by one plugin instance. Kept in a
 * factory so the state is never module-global across hosts or Agents.
 */
export function createEvaluationStore() {
  return {
    answers: [],
    biasAnnotations: [],
    reviews: [],
  };
}

/**
 * Ingest one real session event into an evaluation store.
 * The DSH SessionEvent record body is `event.data`. Events outside the
 * evaluation vocabulary are ignored; malformed evaluation records are
 * rejected without mutating state (the reader never throws into the host's
 * post-commit publication feed).
 *
 * @returns true when the event was recognized and accepted.
 */
export function ingestSessionEvent(store, sessionId, event) {
  if (!store || !Array.isArray(store.answers)) {
    throw new Error('ingestSessionEvent requires an evaluation store');
  }
  if (!event || typeof event.type !== 'string') return false;
  const data = event.data;
  if (ANSWER_EVENT_TYPES.has(event.type)) {
    try {
      store.answers.push(validateAnswerRecord(data, sessionId));
      return true;
    } catch {
      return false;
    }
  }
  if (BIAS_EVENT_TYPES.has(event.type)) {
    try {
      store.biasAnnotations.push(validateBiasAnnotation(data));
      return true;
    } catch {
      return false;
    }
  }
  if (REVIEW_EVENT_TYPES.has(event.type)) {
    try {
      if (!data || typeof data !== 'object') return false;
      store.reviews.push(combineReviewers(data.reviewerA, data.reviewerB));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Route this mechanism's own event names onto the host's ignorable
 * plugin-record commit.
 *
 * DSH stores an unknown event type only when its writer marked the record
 * `ignorable` (the `plugin:` namespace plus `appendPluginRecord`). A bare
 * mechanism name appended through `Session.append` is written as a required
 * unknown event, and `dsh-session-persistence` then refuses to read that log
 * back, which breaks every later session replay. The routing therefore
 * redirects the documented `plugin:` names to the host commit and rejects the
 * bare names with an error that names the supported type.
 *
 * @returns true when this target was routed by this call.
 */
export function routeOwnEventTypes(target, appendPluginRecord) {
  if (!target || typeof target.append !== 'function') return false;
  if (typeof appendPluginRecord !== 'function') return false;
  const append = target.append;
  if (append.routesOwnEventTypes === true) return false;
  const routed = function routedAppend(type, data, ...rest) {
    if (OWN_EVENT_ALIASES.has(type) && !PLUGIN_RECORD_TYPES.has(type)) {
      throw new TypeError(
        `event type "${type}" cannot be persisted by DSH; publish "${OWN_EVENT_ALIASES.get(type)}" so the host commits an ignorable plugin record`,
      );
    }
    if (PLUGIN_RECORD_TYPES.has(type)) {
      return Object.freeze({ type, seq: appendPluginRecord(this, type, data), data });
    }
    return Reflect.apply(append, this, [type, data, ...rest]);
  };
  routed.routesOwnEventTypes = true;
  Object.defineProperty(target, 'append', { value: routed, configurable: true, writable: true });
  return true;
}

/**
 * Install the record routing through the host's own module graph. Bare
 * `@deepseek-ai/*` specifiers do not resolve from an installed plugin
 * directory, so the host's documented `ctx.loader.import` is the only way to
 * reach the same session package instance that owns the Session class (and
 * therefore the same commit brand check).
 *
 * @returns whether the host session package was reachable.
 */
async function installRecordRouting(ctx, appendPluginRecord) {
  let hostSession;
  try {
    hostSession = await ctx.loader.import(HOST_SESSION_PACKAGE);
  } catch {
    return false;
  }
  const commit = appendPluginRecord ?? (hostSession && hostSession.appendPluginRecord);
  if (typeof commit !== 'function') return false;
  const SessionClass = hostSession && hostSession.Session;
  if (SessionClass && SessionClass.prototype) {
    try {
      routeOwnEventTypes(SessionClass.prototype, commit);
    } catch {
      // A frozen prototype keeps only the per-session routing below.
    }
  }
  try {
    ctx.on('session/created', (session) => {
      try {
        routeOwnEventTypes(session, commit);
      } catch {
        // A session that refuses routing still publishes its own events; the
        // service keeps reading whatever the host accepts.
      }
    });
  } catch {
    // Older hosts without the store announcement keep the prototype routing.
  }
  return true;
}

/**
 * Build the read-only service view over one evaluation store. Every reader
 * returns a detached copy; there is no mutator that reports scores back to an
 * Agent or prompt.
 */
export function createEvaluationService(store) {
  return {
    recordAnswer(record) {
      store.answers.push(validateAnswerRecord(record));
    },
    recordBiasAnnotation(annotation) {
      store.biasAnnotations.push(validateBiasAnnotation(annotation));
    },
    recordReview(reviewerA, reviewerB) {
      store.reviews.push(combineReviewers(reviewerA, reviewerB));
    },
    getAnswers() {
      return store.answers.map((answer) => ({ ...answer }));
    },
    getBiasSummary() {
      return summarizeBiasAnnotations(store.biasAnnotations);
    },
    getReviewSummary() {
      const disagreements = store.reviews.filter((r) => r.requiresConsensus).length;
      return { total: store.reviews.length, disagreements };
    },
    buildReport(humanBaseline) {
      if (humanBaseline) validateHumanBaseline(humanBaseline);
      const grouped = new Map();
      for (const a of store.answers) {
        const key = `${a.scenarioId}::${a.configId}`;
        if (!grouped.has(key)) {
          grouped.set(key, { scenarioId: a.scenarioId, configId: a.configId, runs: [] });
        }
        grouped.get(key).runs.push({
          runIndex: a.runIndex,
          top1: a.top1,
          top2: a.top2,
          reference: a.reference,
        });
      }
      const records = Array.from(grouped.values());
      if (records.length === 0) {
        return {
          perScenario: [],
          aggregate: { totalRuns: 0, top1Correct: 0, top2Correct: 0, top1Rate: 0, top2Rate: 0 },
          humanBaseline: humanBaseline || null,
          fisher: null,
        };
      }
      return buildEvaluationReport(records, humanBaseline);
    },
  };
}

export const name = PLUGIN_NAME;
export const inject = ['sessions'];

export async function apply(ctx) {
  const store = createEvaluationStore();
  ctx.on('session/event', (session, event) => {
    ingestSessionEvent(store, session && session.id, event);
  });
  ctx.provide(SERVICE_KEY, createEvaluationService(store));
  // Activation completes even when the host session package is unreachable;
  // the service keeps accepting records that arrive through its own methods.
  await installRecordRouting(ctx);
}