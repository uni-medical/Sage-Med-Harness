// LOCKED: false
// LOCKED: false
import { setTimeout as delay } from 'node:timers/promises';

export const name = 'care-ad-pipeline-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'careAdPipeline';
const SERVICE_NAME = `${PREFIX}Orchestrator`;
const SECTION_NAME = `${PREFIX}Contract`;

const CONTRACT_TEXT =
  'Multi-stage pipeline contract: stage 1 extracts structured symptom evidence into a chronological, age-aware profile; ' +
  'stage 2 runs role-scoped specialist assessments in parallel, each seeing only the profile and its own role; ' +
  'stage 3 synthesizes all assessments plus extracted evidence into a final risk verdict. ' +
  'Stages exchange structured JSON only, never free-text history.';

const SYMPTOM_CATEGORIES = Object.freeze([
  'cognitive_impairment',
  'notice_concern_by_others',
  'requires_assistance',
  'physiological_changes',
  'neuropsychiatric_symptoms',
]);

const DEFAULT_CONFIG = Object.freeze({
  relevanceThreshold: 0.5,
  categoryThreshold: 0.35,
  maxConcurrency: 4,
  stageTimeoutMs: 30000,
  maxRetries: 1,
  minSentenceTokens: 3,
  maxSentenceTokens: 125,
  maxRepeatedCalls: 3,
});

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) return { ...DEFAULT_CONFIG };
  assertPlainObject(raw, 'config');
  const cfg = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (raw[key] !== undefined) cfg[key] = raw[key];
  }
  assertFiniteNumber(cfg.relevanceThreshold, 'relevanceThreshold');
  if (cfg.relevanceThreshold < 0 || cfg.relevanceThreshold > 1) {
    throw new RangeError('relevanceThreshold must be within [0,1]');
  }
  assertFiniteNumber(cfg.categoryThreshold, 'categoryThreshold');
  if (cfg.categoryThreshold < 0 || cfg.categoryThreshold > 1) {
    throw new RangeError('categoryThreshold must be within [0,1]');
  }
  assertNonNegativeInteger(cfg.maxConcurrency, 'maxConcurrency');
  if (cfg.maxConcurrency < 1) throw new RangeError('maxConcurrency must be >= 1');
  // Range validation must precede the generic integer assert so that a negative
  // timeout is reported as an out-of-range value (RangeError), not a bad type.
  if (typeof cfg.stageTimeoutMs !== 'number' || !Number.isFinite(cfg.stageTimeoutMs)) {
    throw new TypeError('stageTimeoutMs must be a finite number');
  }
  if (cfg.stageTimeoutMs < 1) throw new RangeError('stageTimeoutMs must be >= 1');
  if (!Number.isInteger(cfg.stageTimeoutMs)) throw new RangeError('stageTimeoutMs must be an integer');
  assertNonNegativeInteger(cfg.maxRetries, 'maxRetries');
  assertNonNegativeInteger(cfg.minSentenceTokens, 'minSentenceTokens');
  assertNonNegativeInteger(cfg.maxSentenceTokens, 'maxSentenceTokens');
  if (cfg.maxSentenceTokens < cfg.minSentenceTokens) {
    throw new RangeError('maxSentenceTokens must be >= minSentenceTokens');
  }
  assertNonNegativeInteger(cfg.maxRepeatedCalls, 'maxRepeatedCalls');
  return cfg;
}

// Deterministic tokenizer: lowercase alphanumeric runs.
export function tokenize(sentence) {
  if (typeof sentence !== 'string') throw new TypeError('sentence must be a string');
  const matches = sentence.toLowerCase().match(/[a-z0-9]+/g);
  return matches === null ? [] : matches;
}

// Deterministic sentence filter mirroring the paper's preprocessing heuristics.
export function isCandidateSentence(sentence, cfg) {
  const config = normalizeConfig(cfg);
  if (typeof sentence !== 'string') throw new TypeError('sentence must be a string');
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return false;
  const tokens = tokenize(trimmed);
  if (tokens.length < config.minSentenceTokens) return false;
  if (tokens.length > config.maxSentenceTokens) return false;
  if (tokens.every((t) => /^[0-9]+$/.test(t))) return false;
  return true;
}

// Deterministic lexical relevance scoring. Not a trained model; a transparent
// rule-based stand-in so the pipeline is testable without an LLM.
const RELEVANCE_LEXICON = Object.freeze({
  memory: 1, forget: 1, forgetful: 1, forgetfulness: 1, confusion: 1, confused: 1,
  disoriented: 1, disorientation: 1, repeating: 1, misplacing: 1, word: 0.5,
  finding: 0.5, language: 0.5, problem: 0.5, solving: 0.5, decline: 1, declining: 1,
  wandering: 1, agitated: 1, agitation: 1, aggression: 1, aggressive: 1,
  hallucination: 1, hallucinations: 1, delusion: 1, delusions: 1, depressed: 1,
  depression: 1, anxiety: 1, anxious: 1, insomnia: 1, sleep: 0.5, hearing: 0.5,
  smell: 0.5, smelling: 0.5, balance: 0.5, gait: 0.5, falls: 0.5, fall: 0.5,
  finances: 1, medications: 0.5, bills: 1, chores: 1, hygiene: 1, dressing: 1,
  bathing: 1, toileting: 1, driving: 0.5, cooking: 0.5, shopping: 0.5,
  family: 0.5, daughter: 0.5, son: 0.5, wife: 0.5, husband: 0.5, caregiver: 0.5,
  concerned: 1, worry: 0.5, worried: 0.5, noticed: 0.5, changed: 0.5,
});

const CATEGORY_LEXICON = Object.freeze({
  cognitive_impairment: ['memory', 'forget', 'forgetful', 'forgetfulness', 'confusion', 'confused', 'disoriented', 'disorientation', 'repeating', 'misplacing', 'language', 'solving', 'decline', 'declining'],
  notice_concern_by_others: ['family', 'daughter', 'son', 'wife', 'husband', 'caregiver', 'concerned', 'worry', 'worried', 'noticed', 'changed', 'withdrawn'],
  requires_assistance: ['finances', 'bills', 'chores', 'hygiene', 'dressing', 'bathing', 'toileting', 'driving', 'cooking', 'shopping', 'medications', 'assistance', 'help'],
  physiological_changes: ['insomnia', 'sleep', 'hearing', 'smell', 'smelling', 'balance', 'gait', 'falls', 'fall', 'tremor', 'tremors'],
  neuropsychiatric_symptoms: ['agitated', 'agitation', 'aggression', 'aggressive', 'hallucination', 'hallucinations', 'delusion', 'delusions', 'depressed', 'depression', 'anxiety', 'anxious', 'irritable', 'apathy'],
});

export function scoreRelevance(sentence) {
  const tokens = tokenize(sentence);
  if (tokens.length === 0) return 0;
  let hits = 0;
  for (const token of tokens) {
    if (Object.prototype.hasOwnProperty.call(RELEVANCE_LEXICON, token)) {
      hits += RELEVANCE_LEXICON[token];
    }
  }
  const raw = hits / Math.max(1, Math.sqrt(tokens.length));
  return Math.max(0, Math.min(1, raw / 2));
}

export function classifySentence(sentence, cfg) {
  const config = normalizeConfig(cfg);
  if (typeof sentence !== 'string') throw new TypeError('sentence must be a string');
  const relevance = scoreRelevance(sentence);
  const relevant = relevance >= config.relevanceThreshold;
  const scores = {};
  const tokens = tokenize(sentence);
  for (const category of SYMPTOM_CATEGORIES) {
    const lexicon = CATEGORY_LEXICON[category];
    let hits = 0;
    for (const token of tokens) {
      if (lexicon.includes(token)) hits += 1;
    }
    scores[category] = tokens.length === 0 ? 0 : Math.min(1, hits / Math.max(1, Math.sqrt(tokens.length)));
  }
  let category = null;
  if (relevant) {
    let best = null;
    let bestScore = -1;
    for (const candidate of SYMPTOM_CATEGORIES) {
      if (scores[candidate] > bestScore) {
        bestScore = scores[candidate];
        best = candidate;
      }
    }
    if (best !== null && bestScore >= config.categoryThreshold) category = best;
  }
  return { relevant, relevance, category, scores };
}

function assertIsoDate(value, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be an ISO date string`);
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new TypeError(`${label} must be a parseable ISO date string`);
  return parsed;
}

// Build an age-aware, chronologically ordered patient profile from raw notes.
export function buildPatientProfile(input, cfg) {
  const config = normalizeConfig(cfg);
  assertPlainObject(input, 'profile input');
  const { birthDate, notes } = input;
  const birthMs = assertIsoDate(birthDate, 'birthDate');
  if (!Array.isArray(notes)) throw new TypeError('notes must be an array');
  const entries = [];
  let dropped = 0;
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    assertPlainObject(note, `notes[${i}]`);
    const noteMs = assertIsoDate(note.date, `notes[${i}].date`);
    if (!Array.isArray(note.sentences)) throw new TypeError(`notes[${i}].sentences must be an array`);
    const ageYears = (noteMs - birthMs) / (365.25 * 24 * 3600 * 1000);
    for (let j = 0; j < note.sentences.length; j += 1) {
      const sentence = note.sentences[j];
      if (typeof sentence !== 'string') throw new TypeError(`notes[${i}].sentences[${j}] must be a string`);
      if (!isCandidateSentence(sentence, config)) { dropped += 1; continue; }
      const result = classifySentence(sentence, config);
      if (!result.relevant) { dropped += 1; continue; }
      entries.push({
        date: note.date,
        ageYears: Math.round(ageYears * 100) / 100,
        category: result.category,
        relevance: Math.round(result.relevance * 1000) / 1000,
        sentence: sentence.trim(),
      });
    }
  }
  entries.sort((a, b) => {
    const ta = Date.parse(a.date);
    const tb = Date.parse(b.date);
    if (ta !== tb) return ta - tb;
    return a.sentence < b.sentence ? -1 : a.sentence > b.sentence ? 1 : 0;
  });
  const byCategory = {};
  for (const category of SYMPTOM_CATEGORIES) byCategory[category] = 0;
  for (const entry of entries) {
    if (entry.category !== null) byCategory[entry.category] += 1;
  }
  return {
    birthDate,
    entries,
    byCategory,
    totalRelevant: entries.length,
    droppedSentences: dropped,
  };
}

// Deterministic aggregation of specialist assessments into a final verdict.
export function aggregateAssessments(assessments, profile, cfg) {
  const config = normalizeConfig(cfg);
  if (!Array.isArray(assessments)) throw new TypeError('assessments must be an array');
  assertPlainObject(profile, 'profile');
  const valid = [];
  for (let i = 0; i < assessments.length; i += 1) {
    const a = assessments[i];
    assertPlainObject(a, `assessments[${i}]`);
    if (typeof a.role !== 'string' || a.role.length === 0) {
      throw new TypeError(`assessments[${i}].role must be a non-empty string`);
    }
    assertFiniteNumber(a.risk, `assessments[${i}].risk`);
    if (a.risk < 0 || a.risk > 1) throw new RangeError(`assessments[${i}].risk must be within [0,1]`);
    valid.push({ role: a.role, risk: a.risk, weight: typeof a.weight === 'number' && Number.isFinite(a.weight) && a.weight > 0 ? a.weight : 1 });
  }
  if (valid.length === 0) {
    return { decision: 'insufficient_evidence', risk: 0, contributingRoles: [], evidenceCount: profile.totalRelevant ?? 0 };
  }
  let weighted = 0;
  let weightSum = 0;
  for (const a of valid) {
    weighted += a.risk * a.weight;
    weightSum += a.weight;
  }
  const meanRisk = weightSum === 0 ? 0 : weighted / weightSum;
  const evidenceCount = typeof profile.totalRelevant === 'number' ? profile.totalRelevant : 0;
  const evidenceBoost = Math.min(0.1, evidenceCount * 0.005);
  const risk = Math.max(0, Math.min(1, meanRisk + evidenceBoost));
  const decision = risk >= config.relevanceThreshold ? 'elevated_risk' : 'not_elevated';
  return {
    decision,
    risk: Math.round(risk * 1000) / 1000,
    contributingRoles: valid.map((a) => a.role),
    evidenceCount,
  };
}

// Bounded-concurrency map preserving input order.
export async function mapWithConcurrency(items, limit, worker) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  assertNonNegativeInteger(limit, 'limit');
  if (limit < 1) throw new RangeError('limit must be >= 1');
  if (typeof worker !== 'function') throw new TypeError('worker must be a function');
  const results = new Array(items.length);
  let cursor = 0;
  const runners = [];
  const size = Math.min(limit, items.length);
  for (let i = 0; i < size; i += 1) {
    runners.push((async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isTimeoutError(error) {
  return /timed out/i.test(String(error && error.message ? error.message : error));
}

async function runWithRetry(fn, retries, label, onAttempt) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (typeof onAttempt === 'function') onAttempt(attempt);
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`${label} failed after ${retries + 1} attempt(s): ${lastError && lastError.message ? lastError.message : String(lastError)}`);
}

// The orchestrator service. Callers supply stage executors; the service owns
// ordering, concurrency, timeouts, retries, degradation, repeat diagnosis, and
// structured hand-off. Observable records cover every terminal outcome.
export function createPipelineOrchestrator(rawConfig) {
  const config = normalizeConfig(rawConfig);
  const runs = [];

  async function run(input) {
    assertPlainObject(input, 'pipeline input');
    const { profileInput, specialists, synthesizer, extractor } = input;
    if (!Array.isArray(specialists) || specialists.length === 0) {
      throw new TypeError('specialists must be a non-empty array');
    }
    if (typeof synthesizer !== 'function') throw new TypeError('synthesizer must be a function');
    const startedAt = Date.now();
    const record = { startedAt, stages: [], status: 'running', diagnostics: [] };
    runs.push(record);

    const failRecord = (status, error, diagnostic) => {
      record.status = status;
      record.error = error && error.message ? error.message : String(error);
      if (diagnostic) record.diagnostics.push(diagnostic);
    };

    try {
      // Duplicate-role diagnosis: a role may appear at most maxRepeatedCalls
      // times in one run. Exceeding that is a diagnosed defective call pattern.
      const roleCounts = new Map();
      for (let i = 0; i < specialists.length; i += 1) {
        const specialist = specialists[i];
        assertPlainObject(specialist, `specialists[${i}]`);
        if (typeof specialist.role !== 'string' || specialist.role.length === 0) {
          throw new TypeError(`specialists[${i}].role must be a non-empty string`);
        }
        if (typeof specialist.assess !== 'function') {
          throw new TypeError(`specialists[${i}].assess must be a function`);
        }
        const count = (roleCounts.get(specialist.role) ?? 0) + 1;
        roleCounts.set(specialist.role, count);
        if (count > config.maxRepeatedCalls) {
          const message =
            `duplicate specialist role "${specialist.role}" called ${count} times in one run ` +
            `exceeds maxRepeatedCalls=${config.maxRepeatedCalls}`;
          record.diagnostics.push({
            kind: 'repeated_calls',
            role: specialist.role,
            count,
            maxRepeatedCalls: config.maxRepeatedCalls,
            message,
          });
          throw new RangeError(message);
        }
      }

      let profile;
      try {
        if (typeof extractor === 'function') {
          profile = await withTimeout(
            runWithRetry(() => extractor(profileInput, config), config.maxRetries, 'extract stage'),
            config.stageTimeoutMs,
            'extract stage',
          );
        } else {
          profile = buildPatientProfile(profileInput, config);
        }
      } catch (error) {
        const timedOut = isTimeoutError(error);
        failRecord(timedOut ? 'timed_out' : 'failed', error, {
          kind: timedOut ? 'timeout' : 'failure',
          stage: 'extract',
          message: record.error,
        });
        throw error;
      }
      record.stages.push({ stage: 'extract', totalRelevant: profile.totalRelevant });

      const failedSpecialists = [];
      let mapped;
      try {
        mapped = await withTimeout(
          mapWithConcurrency(specialists, config.maxConcurrency, async (specialist) => {
            const label = `specialist ${specialist.role}`;
            let attempts = 0;
            try {
              const assessment = await withTimeout(
                runWithRetry(
                  () => specialist.assess({ profile, role: specialist.role }),
                  config.maxRetries,
                  label,
                  () => { attempts += 1; },
                ),
                config.stageTimeoutMs,
                label,
              );
              assertPlainObject(assessment, `assessment from ${specialist.role}`);
              return { ok: true, role: specialist.role, risk: assessment.risk, weight: assessment.weight, attempts };
            } catch (error) {
              return {
                ok: false,
                role: specialist.role,
                attempts,
                timeout: isTimeoutError(error),
                message: error && error.message ? error.message : String(error),
              };
            }
          }),
          config.stageTimeoutMs,
          'specialist stage',
        );
      } catch (error) {
        const timedOut = isTimeoutError(error);
        record.stages.push({ stage: 'specialists', count: 0, failures: failedSpecialists });
        failRecord(timedOut ? 'timed_out' : 'failed', error, {
          kind: timedOut ? 'timeout' : 'failure',
          stage: 'specialists',
          message: record.error,
        });
        throw error;
      }

      const specialistResults = [];
      for (const item of mapped) {
        if (item.ok) {
          specialistResults.push({ role: item.role, risk: item.risk, weight: item.weight, attempts: item.attempts });
        } else {
          failedSpecialists.push({ role: item.role, attempts: item.attempts, timedOut: item.timeout, message: item.message });
        }
      }
      for (const failure of failedSpecialists) {
        record.diagnostics.push({
          kind: failure.timedOut ? 'specialist_timeout' : 'specialist_failure',
          stage: 'specialists',
          role: failure.role,
          attempts: failure.attempts,
          message: failure.message,
        });
      }
      record.stages.push({
        stage: 'specialists',
        count: specialistResults.length,
        requested: specialists.length,
        concurrency: config.maxConcurrency,
        failures: failedSpecialists,
      });

      if (specialistResults.length === 0) {
        const anyTimeout = failedSpecialists.some((failure) => failure.timedOut);
        const error = new Error(
          `specialist stage failed: no specialist produced an assessment (${failedSpecialists
            .map((failure) => `${failure.role}: ${failure.message}`)
            .join('; ')})`,
        );
        failRecord(anyTimeout ? 'timed_out' : 'failed', error, {
          kind: anyTimeout ? 'timeout' : 'failure',
          stage: 'specialists',
          message: error.message,
        });
        throw error;
      }

      const degraded = failedSpecialists.length > 0;
      let synthesis;
      try {
        synthesis = await withTimeout(
          runWithRetry(
            () => synthesizer({ profile, assessments: specialistResults }),
            config.maxRetries,
            'synthesis stage',
          ),
          config.stageTimeoutMs,
          'synthesis stage',
        );
        assertPlainObject(synthesis, 'synthesis result');
      } catch (error) {
        const timedOut = isTimeoutError(error);
        failRecord(timedOut ? 'timed_out' : 'failed', error, {
          kind: timedOut ? 'timeout' : 'failure',
          stage: 'synthesis',
          message: record.error,
        });
        throw error;
      }

      const final = aggregateAssessments(specialistResults, profile, config);
      record.stages.push({ stage: 'synthesis', decision: final.decision });
      record.status = degraded ? 'degraded' : 'completed';
      if (degraded) record.degraded = true;
      const elapsedMs = Date.now() - startedAt;
      record.elapsedMs = elapsedMs;
      return { profile, assessments: specialistResults, synthesis, final, elapsedMs };
    } catch (error) {
      if (record.status === 'running') {
        failRecord('failed', error, { kind: 'failure', message: error && error.message ? error.message : String(error) });
      }
      record.elapsedMs = Date.now() - startedAt;
      throw error;
    }
  }

  return {
    config,
    run,
    getRuns: () =>
      runs.map((r) => ({
        ...r,
        stages: r.stages.map((s) => ({ ...s, failures: s.failures ? s.failures.map((f) => ({ ...f })) : undefined })),
        diagnostics: r.diagnostics.map((d) => ({ ...d })),
      })),
  };
}

function readRegisteredService(ctx) {
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const value = ctx.reflect.get(SERVICE_NAME);
      if (value && typeof value === 'object' && typeof value.run === 'function') return value;
    }
  } catch {
    // A context without reflect support simply falls through to registration.
  }
  return null;
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx must be an object');
  const existing = readRegisteredService(ctx);
  if (existing) return existing;
  const orchestrator = createPipelineOrchestrator(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, orchestrator);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: CONTRACT_TEXT,
    });
  }
  return orchestrator;
}

// Exported for tests and downstream callers that need the frozen contract text.
export const pipelineContractText = CONTRACT_TEXT;

// Keep the import used in environments that polyfill timers; delay is part of
// the deterministic scheduling helpers used by verification harnesses.
export { delay };