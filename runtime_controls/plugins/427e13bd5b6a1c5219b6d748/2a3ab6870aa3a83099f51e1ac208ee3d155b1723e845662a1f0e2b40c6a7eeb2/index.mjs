// LOCKED: false
// LOCKED: false
//
// MedAgent-Zero experience feedback (evaluationFeedback mechanism extension).
// The plugin is an observer of the host session log: it does not replace the
// native AgentFactory/agent-loop, does not inject model messages and does not
// write session events of its own. Decision audits arrive through the host's
// plugin-record contract (`appendPluginRecord`), which stores them as
// `plugin:`-namespaced, ignorable log records the native sessionQuery can
// replay. Only those ignorable records are consumed here; the legacy
// `medagent-zero/decision` event type is an unknown required event that makes
// native replay refuse the log, so it is not observed.
import { createHash } from 'node:crypto';

export const name = 'medagent-zero-experience-feedback';
export const inject = [];

/** Plugin-record type the host writes for one recorded decision. */
export const DECISION_RECORD_TYPE = 'plugin:medagent-zero/decision';

const SEVERITIES = new Set(['mild', 'moderate', 'severe']);
const TASKS = new Set(['examination', 'diagnosis', 'treatment']);

function normText(value) {
  if (typeof value !== 'string') return '';
  return value.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function tokenize(value) {
  const t = normText(value);
  if (!t) return [];
  return t.split(' ').filter(Boolean);
}

function stableId(parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
}

function assertTask(task) {
  if (!TASKS.has(task)) throw new Error('invalid task: ' + String(task));
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(label + ' must be a non-empty string');
  }
}

// ---------- attempt recording ----------

export function createAttempt(input) {
  if (!input || typeof input !== 'object') throw new Error('attempt input must be an object');
  assertTask(input.task);
  assertNonEmptyString(input.question, 'question');
  assertNonEmptyString(input.answer, 'answer');
  assertNonEmptyString(input.expected, 'expected');
  const correct = normText(input.answer) === normText(input.expected);
  return {
    id: stableId([input.task, normText(input.question), normText(input.answer), normText(input.expected)]),
    task: input.task,
    question: input.question,
    answer: input.answer,
    expected: input.expected,
    correct,
    at: typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : 0,
  };
}

// ---------- reflection ----------

export function reflectRule(attempt) {
  if (!attempt || typeof attempt !== 'object') throw new Error('attempt must be an object');
  assertTask(attempt.task);
  if (attempt.correct === true) throw new Error('cannot reflect on a correct attempt');
  assertNonEmptyString(attempt.answer, 'answer');
  assertNonEmptyString(attempt.expected, 'expected');
  const wrong = normText(attempt.answer);
  const right = normText(attempt.expected);
  if (wrong === right) throw new Error('answer and expected are equivalent; nothing to reflect');
  const text = 'For ' + attempt.task + ' tasks, when the answer resembles "' + wrong +
    '", prefer "' + right + '" instead; distinguish these two options before concluding.';
  return {
    id: stableId(['rule', attempt.task, wrong, right]),
    task: attempt.task,
    text,
    sourceAttemptId: attempt.id || null,
    wrong,
    right,
    validated: false,
    support: 0,
    total: 0,
  };
}

// ---------- validation ----------

function ruleMatches(rule, sample) {
  const q = normText(sample.question);
  const a = normText(sample.answer);
  if (!q || !a) return false;
  const wrongHit = rule.wrong.length > 0 && (q.includes(rule.wrong) || a.includes(rule.wrong));
  const rightHit = rule.right.length > 0 && (q.includes(rule.right) || a.includes(rule.right));
  return wrongHit || rightHit;
}

export function validateRule(rule, samples, options = {}) {
  if (!rule || typeof rule !== 'object') throw new Error('rule must be an object');
  if (!Array.isArray(samples)) throw new Error('samples must be an array');
  const minSupport = typeof options.minSupport === 'number' ? options.minSupport : 1;
  if (!Number.isFinite(minSupport) || minSupport < 0) throw new Error('minSupport must be a non-negative number');
  let total = 0;
  let support = 0;
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object') throw new Error('sample must be an object');
    assertNonEmptyString(sample.question, 'sample.question');
    assertNonEmptyString(sample.answer, 'sample.answer');
    assertNonEmptyString(sample.expected, 'sample.expected');
    if (!ruleMatches(rule, sample)) continue;
    total += 1;
    if (normText(sample.answer) === normText(sample.expected)) support += 1;
  }
  const accepted = total >= minSupport && support === total && total > 0;
  return {
    accepted,
    support,
    total,
    reason: accepted ? 'all matching samples agree' : (total === 0 ? 'no matching samples' : 'conflicting samples'),
  };
}

// ---------- refinement ----------

export function refineRules(rules) {
  if (!Array.isArray(rules)) throw new Error('rules must be an array');
  const seen = new Set();
  const out = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') throw new Error('rule must be an object');
    assertTask(rule.task);
    assertNonEmptyString(rule.text, 'rule.text');
    const text = rule.text.replace(/\s+/g, ' ').trim();
    const key = rule.task + '\u0000' + normText(text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...rule, text });
  }
  out.sort((a, b) => (a.task === b.task ? (a.text < b.text ? -1 : a.text > b.text ? 1 : 0) : (a.task < b.task ? -1 : 1)));
  return out;
}

// ---------- retrieval + usefulness judgment ----------

export function scoreRule(rule, question) {
  const qTokens = new Set(tokenize(question));
  if (qTokens.size === 0) return 0;
  const rTokens = tokenize(rule.text);
  if (rTokens.length === 0) return 0;
  let hit = 0;
  for (const t of rTokens) if (qTokens.has(t)) hit += 1;
  return hit / Math.sqrt(rTokens.length * qTokens.size);
}

export function retrieveRules(rules, question, options = {}) {
  if (!Array.isArray(rules)) throw new Error('rules must be an array');
  assertNonEmptyString(question, 'question');
  const topK = typeof options.topK === 'number' ? options.topK : 4;
  if (!Number.isInteger(topK) || topK < 0) throw new Error('topK must be a non-negative integer');
  const minScore = typeof options.minScore === 'number' ? options.minScore : 0.05;
  if (!Number.isFinite(minScore) || minScore < 0) throw new Error('minScore must be a non-negative number');
  const scored = rules.map((rule) => ({ rule, score: scoreRule(rule, question) }));
  scored.sort((a, b) => (b.score - a.score) || (a.rule.id < b.rule.id ? -1 : a.rule.id > b.rule.id ? 1 : 0));
  const selected = [];
  const ignored = [];
  for (const item of scored) {
    if (selected.length >= topK) break;
    if (item.score < minScore) { ignored.push({ id: item.rule.id, score: item.score, reason: 'below-min-score' }); continue; }
    if (item.rule.validated === false) { ignored.push({ id: item.rule.id, score: item.score, reason: 'unvalidated' }); continue; }
    selected.push({ id: item.rule.id, text: item.rule.text, score: item.score });
  }
  return { selected, ignored };
}

// ---------- case base ----------

export function addCase(caseBase, attempt) {
  if (!Array.isArray(caseBase)) throw new Error('caseBase must be an array');
  if (!attempt || typeof attempt !== 'object') throw new Error('attempt must be an object');
  assertTask(attempt.task);
  if (attempt.correct !== true) throw new Error('only correct attempts enter the case base');
  assertNonEmptyString(attempt.question, 'question');
  assertNonEmptyString(attempt.expected, 'expected');
  const id = attempt.id || stableId([attempt.task, normText(attempt.question), normText(attempt.expected)]);
  if (caseBase.some((c) => c.id === id)) return caseBase.slice();
  return caseBase.concat([{ id, task: attempt.task, question: attempt.question, answer: attempt.expected }]);
}

// ---------- quality control ----------

export function checkPatientRecord(record, knowledge) {
  if (!record || typeof record !== 'object') throw new Error('record must be an object');
  if (!knowledge || typeof knowledge !== 'object') throw new Error('knowledge must be an object');
  const problems = [];
  if (typeof record.disease !== 'string' || record.disease.trim() === '') problems.push('missing disease');
  if (!SEVERITIES.has(record.severity)) problems.push('invalid severity');
  if (!Array.isArray(record.symptoms) || record.symptoms.length === 0) problems.push('missing symptoms');
  if (!Array.isArray(record.examinations) || record.examinations.length === 0) problems.push('missing examinations');
  const known = knowledge[record.disease];
  if (!known) {
    problems.push('disease not in knowledge base');
  } else {
    const knownSymptoms = new Set((known.symptoms || []).map(normText));
    const given = (record.symptoms || []).map(normText).filter(Boolean);
    if (given.length > 0 && !given.some((s) => knownSymptoms.has(s))) problems.push('no symptom matches knowledge base');
  }
  return { ok: problems.length === 0, problems };
}

// ---------- plugin ----------

/**
 * True when the session event is one host-recorded decision audit the
 * mechanism is allowed to observe. The record must belong to the `plugin:`
 * namespace (SDK-marked ignorable) so the native session log stays replayable;
 * the legacy `medagent-zero/decision` name is deliberately NOT accepted.
 */
export function isDecisionRecord(event) {
  return Boolean(event) && typeof event === 'object' && event.type === DECISION_RECORD_TYPE;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('ctx is required');
  const topK = typeof config.topK === 'number' ? config.topK : 4;
  const minSupport = typeof config.minSupport === 'number' ? config.minSupport : 1;
  const state = {
    attempts: [],
    rules: [],
    discarded: [],
    cases: [],
    quality: { checked: 0, rejected: 0 },
  };

  const service = {
    recordAttempt(input) {
      const attempt = createAttempt(input);
      state.attempts.push(attempt);
      if (attempt.correct) {
        state.cases = addCase(state.cases, attempt);
      }
      return attempt;
    },
    reflect(attempt, samples) {
      const rule = reflectRule(attempt);
      const verdict = validateRule(rule, samples, { minSupport });
      if (verdict.accepted) {
        state.rules = refineRules(state.rules.concat([{ ...rule, validated: true, support: verdict.support, total: verdict.total }]));
      } else {
        state.discarded.push({ id: rule.id, reason: verdict.reason });
      }
      return { rule, verdict };
    },
    retrieve(question) {
      return retrieveRules(state.rules, question, { topK });
    },
    checkPatient(record, knowledge) {
      const result = checkPatientRecord(record, knowledge);
      state.quality.checked += 1;
      if (!result.ok) state.quality.rejected += 1;
      return result;
    },
    snapshot() {
      return {
        attempts: state.attempts.length,
        correct: state.attempts.filter((a) => a.correct).length,
        rules: state.rules.length,
        discarded: state.discarded.length,
        cases: state.cases.length,
        quality: { ...state.quality },
      };
    },
  };

  if (typeof ctx.provide === 'function') ctx.provide('medagentZeroExperienceFeedback', service);

  const observe = (session, event) => {
    if (!isDecisionRecord(event)) return;
    const payload = event.data;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    try {
      const attempt = service.recordAttempt(payload);
      if (!attempt.correct && Array.isArray(payload.samples)) {
        service.reflect(attempt, payload.samples);
      }
    } catch {
      // malformed payloads are ignored; they must not break the session stream
    }
  };

  if (typeof ctx.on === 'function') ctx.on('session/event', observe);

  return service;
}