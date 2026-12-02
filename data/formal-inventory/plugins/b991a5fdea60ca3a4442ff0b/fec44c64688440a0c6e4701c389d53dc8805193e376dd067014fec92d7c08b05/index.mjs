// LOCKED: false
// EMR-AGENT evaluation feedback layer (advisory, deterministic).
//
// Paper: EMR-AGENT (arXiv:2510.00549v2).
// - §3.2 / Appendix C.1.7: execution-error feedback is classified and routed
//   (syntax errors -> regenerate the SQL statement; schema mismatches ->
//   roll the pipeline back to Schema Linking and relink with the error text),
//   with a bounded number of retries before giving up.
// - §3.3 / §5.1: concept matching uses two similarity stages (a first
//   automatic threshold, then a user-supplied threshold).
// - §4.3 / §5.1: cohort selection is scored with F1, concept mapping with F1
//   plus balanced accuracy, and repeated trials are reported as mean ± SEM.
//
// Scope of this plugin: it owns the deterministic decision/metric layer and
// exposes its live state to the model through one runtime prompt context. It
// does not drive the host loop or call a model; the host agent reads the
// published routing decision from that context.

export const name = 'emr-agent-evaluation-feedback';
export const inject = ['systemPrompt'];

const PREFIX = 'emrAgentEvalFeedback';

/** Cordis service name; readable with `ctx.reflect.get(SERVICE_NAME)`. */
export const SERVICE_NAME = PREFIX + 'Service';

/** Runtime-context name published through `ctx.systemPrompt.context()`. */
export const CONTEXT_NAME = PREFIX + 'RuntimeFeedback';

/** Retry budget defaults from the paper (§5.1: at most 5 attempts). */
const DEFAULT_MAX_RETRIES = 5;

// ---------------------------------------------------------------------------
// Pure logic: runtime SQL error classification
// ---------------------------------------------------------------------------

const SYNTAX_PATTERNS = [
  /syntax error/i,
  /unexpected (token|end of input)/i,
  /missing (keyword|clause|expression)/i,
  /unterminated/i,
  /parse error/i,
  /invalid input syntax/i,
  /\bexpected\b.*\bbut\b/i,
];

const SCHEMA_PATTERNS = [
  /does not exist/i,
  /undefined (table|column|object)/i,
  /unknown (table|column)/i,
  /no such (table|column)/i,
  /column .* does not exist/i,
  /relation .* does not exist/i,
  /ambiguous column/i,
  /type mismatch/i,
  /cannot cast/i,
  /invalid (type|column reference)/i,
];

/**
 * Classify a database error message into a recovery class.
 * Returns { class: 'syntax_error'|'wrong_schema'|'unknown', recovery: 'regenerate'|'schema_relink'|'manual_review', matched: string|null }
 */
export function classifySqlError(message) {
  if (typeof message !== 'string' || message.trim() === '') {
    return { class: 'unknown', recovery: 'manual_review', matched: null };
  }
  for (const re of SYNTAX_PATTERNS) {
    const m = message.match(re);
    if (m) return { class: 'syntax_error', recovery: 'regenerate', matched: m[0] };
  }
  for (const re of SCHEMA_PATTERNS) {
    const m = message.match(re);
    if (m) return { class: 'wrong_schema', recovery: 'schema_relink', matched: m[0] };
  }
  return { class: 'unknown', recovery: 'manual_review', matched: null };
}

/**
 * Decide the next action given a classified error and retry counters.
 * maxSyntaxRetries / maxSchemaRetries are non-negative integers.
 */
export function nextRecoveryAction(classification, counters, limits) {
  const c = counters || {};
  const l = limits || {};
  const maxSyntax = Number.isInteger(l.maxSyntaxRetries) && l.maxSyntaxRetries >= 0 ? l.maxSyntaxRetries : DEFAULT_MAX_RETRIES;
  const maxSchema = Number.isInteger(l.maxSchemaRetries) && l.maxSchemaRetries >= 0 ? l.maxSchemaRetries : DEFAULT_MAX_RETRIES;
  const syntaxUsed = Number.isInteger(c.syntaxRetries) && c.syntaxRetries >= 0 ? c.syntaxRetries : 0;
  const schemaUsed = Number.isInteger(c.schemaRetries) && c.schemaRetries >= 0 ? c.schemaRetries : 0;

  if (!classification || typeof classification !== 'object') {
    return { action: 'manual_review', reason: 'missing classification' };
  }
  if (classification.class === 'syntax_error') {
    if (syntaxUsed >= maxSyntax) return { action: 'give_up', reason: 'syntax retry budget exhausted' };
    return { action: 'regenerate', reason: 'syntax error: regenerate SQL' };
  }
  if (classification.class === 'wrong_schema') {
    if (schemaUsed >= maxSchema) return { action: 'give_up', reason: 'schema retry budget exhausted' };
    return { action: 'schema_relink', reason: 'schema mismatch: rollback to schema linking with error feedback' };
  }
  return { action: 'manual_review', reason: 'unclassified error' };
}

// ---------------------------------------------------------------------------
// Live observation parsing: real `tool/result` session events
// ---------------------------------------------------------------------------

/** Join the text blocks of a real message `content` array. */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * Extract the human-readable failure text of one real `tool/result` payload:
 * `{ turn, step, message: ToolResultMessage, error?: { name, code, reason? } }`.
 * The text lives in `message.content` text blocks; a harness-level failure may
 * only carry `error.reason`, so both surfaces are consulted.
 */
export function extractToolResultText(data) {
  if (!data || typeof data !== 'object') return '';
  const parts = [];
  const message = data.message;
  if (message && typeof message === 'object') parts.push(textOfContent(message.content));
  const error = data.error;
  if (typeof error === 'string') parts.push(error);
  else if (error && typeof error === 'object') {
    if (typeof error.reason === 'string') parts.push(error.reason);
    if (typeof error.message === 'string') parts.push(error.message);
  }
  return parts.filter((text) => typeof text === 'string' && text.trim() !== '').join('\n');
}

const FAILURE_HINTS = [
  /\[exit code:\s*[1-9]\d*\]/,
  /(?:^|[\r\n])\s*(?:ERROR|FATAL|PANIC)\b/,
  /\b(?:error|failure|failed|denied|refused|reset by peer|unavailable|timed out|does not exist)\b/i,
];

/**
 * Whether a tool result reports a failure at all. A successful result (for
 * example `QUERY OK: 1 row`) must not be treated as an execution error, even
 * when its payload text happens to mention SQL keywords.
 */
export function looksLikeToolFailure(data, text) {
  if (!data || typeof data !== 'object') return false;
  if (data.message && typeof data.message === 'object' && data.message.isError === true) return true;
  if (data.error !== undefined && data.error !== null) return true;
  const body = typeof text === 'string' ? text : extractToolResultText(data);
  return FAILURE_HINTS.some((re) => re.test(body));
}

/**
 * Turn one real `tool/result` payload into a recovery observation, or `null`
 * when it carries no classifiable SQL execution error. Only syntax errors and
 * schema mismatches feed the bounded recovery loop; transport or unrelated
 * failures keep their own handling and are deliberately not misrouted.
 */
export function classifyToolResultObservation(data) {
  if (!data || typeof data !== 'object') return null;
  const text = extractToolResultText(data);
  if (!looksLikeToolFailure(data, text)) return null;
  const classification = classifySqlError(text);
  if (classification.class === 'unknown') return null;
  return { text, classification };
}

// ---------------------------------------------------------------------------
// Pure logic: offline metrics
// ---------------------------------------------------------------------------

function toIdSet(ids) {
  if (!Array.isArray(ids)) return null;
  const out = new Set();
  for (const v of ids) {
    if (v === null || v === undefined) continue;
    out.add(String(v));
  }
  return out;
}

/**
 * F1 over two ID collections (cohort / ICU-stay selection).
 * Returns { tp, fp, fn, precision, recall, f1 }.
 */
export function cohortF1(predictedIds, goldIds) {
  const p = toIdSet(predictedIds);
  const g = toIdSet(goldIds);
  if (p === null || g === null) {
    throw new TypeError('cohortF1 requires two arrays of ids');
  }
  let tp = 0;
  for (const id of p) if (g.has(id)) tp += 1;
  const fp = p.size - tp;
  const fn = g.size - tp;
  const precision = p.size === 0 ? 0 : tp / p.size;
  const recall = g.size === 0 ? 0 : tp / g.size;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1 };
}

/**
 * Balanced accuracy over a mapping dictionary.
 * gold: Map<featureKey, Set<code>>; predicted: Map<featureKey, Set<code>>.
 * For each feature key present in gold, a code is a positive if in gold set.
 * Balanced accuracy = mean over keys of (TPR + TNR) / 2, where TNR uses the
 * union of all codes observed for that key across gold and predicted.
 */
export function mappingBalancedAccuracy(predicted, gold) {
  if (!(gold instanceof Map) || !(predicted instanceof Map)) {
    throw new TypeError('mappingBalancedAccuracy requires Map inputs');
  }
  const keys = [...gold.keys()];
  if (keys.length === 0) return { balancedAccuracy: 0, perKey: [] };
  const perKey = [];
  for (const key of keys) {
    const goldSet = toIdSet([...(gold.get(key) || [])]) || new Set();
    const predSet = toIdSet([...(predicted.get(key) || [])]) || new Set();
    const universe = new Set([...goldSet, ...predSet]);
    let tp = 0;
    for (const c of predSet) if (goldSet.has(c)) tp += 1;
    const fp = predSet.size - tp;
    const fn = goldSet.size - tp;
    const tn = universe.size - tp - fp - fn;
    const tpr = goldSet.size === 0 ? 0 : tp / goldSet.size;
    const tnr = universe.size - goldSet.size === 0 ? 0 : tn / (universe.size - goldSet.size);
    perKey.push({ key, tp, fp, fn, tn, tpr, tnr, balanced: (tpr + tnr) / 2 });
  }
  const balancedAccuracy = perKey.reduce((s, r) => s + r.balanced, 0) / perKey.length;
  return { balancedAccuracy, perKey };
}

/**
 * F1 over mapping dictionary: micro-averaged over all (feature, code) pairs.
 */
export function mappingF1(predicted, gold) {
  if (!(gold instanceof Map) || !(predicted instanceof Map)) {
    throw new TypeError('mappingF1 requires Map inputs');
  }
  let tp = 0, fp = 0, fn = 0;
  for (const [key, goldCodes] of gold) {
    const goldSet = toIdSet([...(goldCodes || [])]) || new Set();
    const predSet = toIdSet([...(predicted.get(key) || [])]) || new Set();
    for (const c of predSet) {
      if (goldSet.has(c)) tp += 1;
      else fp += 1;
    }
    for (const c of goldSet) if (!predSet.has(c)) fn += 1;
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1 };
}

/**
 * Aggregate repeated trials: mean and standard error of the mean.
 */
export function aggregateTrials(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError('aggregateTrials requires a non-empty array');
  }
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('aggregateTrials requires finite numbers');
    }
  }
  const n = values.length;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  if (n === 1) return { n, mean, sem: 0 };
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1);
  const sem = Math.sqrt(variance / n);
  return { n, mean, sem };
}

/**
 * Two-stage similarity threshold filter (paper: 80 then user threshold, e.g. 90).
 * candidates: array of { id, score } with score in [0,100].
 */
export function twoStageThreshold(candidates, firstThreshold, userThreshold) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const t1 = typeof firstThreshold === 'number' ? firstThreshold : 80;
  const t2 = typeof userThreshold === 'number' ? userThreshold : 90;
  if (t1 < 0 || t1 > 100 || t2 < 0 || t2 > 100) {
    throw new RangeError('thresholds must be within [0,100]');
  }
  const stage1 = candidates.filter((c) => c && typeof c.score === 'number' && c.score >= t1);
  const stage2 = stage1.filter((c) => c.score >= t2);
  return { stage1, stage2 };
}

// ---------------------------------------------------------------------------
// Plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  const cfg = config || {};
  const maxSyntaxRetries = Number.isInteger(cfg.maxSyntaxRetries) ? cfg.maxSyntaxRetries : DEFAULT_MAX_RETRIES;
  const maxSchemaRetries = Number.isInteger(cfg.maxSchemaRetries) ? cfg.maxSchemaRetries : DEFAULT_MAX_RETRIES;
  const firstThreshold = typeof cfg.firstThreshold === 'number' ? cfg.firstThreshold : 80;
  const userThreshold = typeof cfg.userThreshold === 'number' ? cfg.userThreshold : 90;

  const state = {
    events: [],
    errorCounts: { syntax_error: 0, wrong_schema: 0, unknown: 0 },
    lastClassification: null,
    lastRecovery: null,
    retries: { syntaxRetries: 0, schemaRetries: 0 },
    trials: { cohortF1: [], mappingF1: [], mappingBalancedAccuracy: [] },
  };

  const service = {
    classifySqlError,
    nextRecoveryAction,
    cohortF1,
    mappingF1,
    mappingBalancedAccuracy,
    aggregateTrials,
    twoStageThreshold,
    recordSqlError(message) {
      const classification = classifySqlError(message);
      state.errorCounts[classification.class] = (state.errorCounts[classification.class] || 0) + 1;
      state.lastClassification = classification;
      const action = nextRecoveryAction(classification, state.retries, { maxSyntaxRetries, maxSchemaRetries });
      state.lastRecovery = action;
      if (classification.class === 'syntax_error') state.retries.syntaxRetries += 1;
      if (classification.class === 'wrong_schema') state.retries.schemaRetries += 1;
      return { classification, action };
    },
    recordTrial(kind, value) {
      if (!(kind in state.trials)) throw new Error('unknown trial kind: ' + kind);
      state.trials[kind].push(value);
    },
    summarize() {
      const out = { errorCounts: { ...state.errorCounts }, lastClassification: state.lastClassification, lastRecovery: state.lastRecovery };
      for (const [kind, values] of Object.entries(state.trials)) {
        out[kind] = values.length ? aggregateTrials(values) : null;
      }
      return out;
    },
    snapshot() {
      return {
        errorCounts: { ...state.errorCounts },
        lastClassification: state.lastClassification,
        lastRecovery: state.lastRecovery,
        retries: { ...state.retries },
        eventCount: state.events.length,
      };
    },
  };

  ctx.provide(SERVICE_NAME, service);

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    state.events.push({ type: event.type, at: Date.now() });
    if (state.events.length > 500) state.events.shift();
    if (event.type !== 'tool/result') return;
    // Real tool/result payloads carry a ToolResultMessage in `data.message`
    // (content blocks) and an optional `data.error`; read both surfaces.
    const observation = classifyToolResultObservation(event.data);
    if (observation === null) return;
    service.recordSqlError(observation.text);
  });

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => {
        const snap = service.snapshot();
        const lines = [
          'EMR-AGENT evaluation feedback state (deterministic, no model call):',
          `- sql errors: syntax_error=${snap.errorCounts.syntax_error}, wrong_schema=${snap.errorCounts.wrong_schema}, unknown=${snap.errorCounts.unknown}`,
          `- retries used: syntax=${snap.retries.syntaxRetries}/${maxSyntaxRetries}, schema=${snap.retries.schemaRetries}/${maxSchemaRetries}`,
          `- last classification: ${snap.lastClassification ? snap.lastClassification.class : 'none'}`,
          `- last recovery action: ${snap.lastRecovery ? snap.lastRecovery.action : 'none'}`,
          `- two-stage similarity thresholds: first=${firstThreshold}, user=${userThreshold}`,
        ];
        return lines.join('\n');
      },
    });
  }
}