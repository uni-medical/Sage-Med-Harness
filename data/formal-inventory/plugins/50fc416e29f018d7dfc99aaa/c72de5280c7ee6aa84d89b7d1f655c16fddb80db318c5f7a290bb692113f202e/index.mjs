// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'chatdrug-refloop';
const SERVICE_NAME = `${PREFIX}:orchestrator`;
const SECTION_NAME = `${PREFIX}:state`;

const DEFAULT_MAX_ROUNDS = 2;
const HARD_MAX_ROUNDS = 16;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertFunction(value, label) {
  if (typeof value !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
  return value;
}

function normalizeMaxRounds(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_ROUNDS;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError('maxRounds must be an integer');
  }
  if (value < 1) throw new RangeError('maxRounds must be >= 1');
  if (value > HARD_MAX_ROUNDS) throw new RangeError(`maxRounds must be <= ${HARD_MAX_ROUNDS}`);
  return value;
}

// Pure: build the first-round prompt from input drug and task requirement.
export function buildInitialPrompt({ input, taskPrompt }) {
  assertNonEmptyString(input, 'input');
  assertNonEmptyString(taskPrompt, 'taskPrompt');
  return `${taskPrompt.trim()} Input: ${input.trim()}`;
}

// Pure: build the ReDF feedback prompt carrying the (x_c, x_R) in-context pair.
export function buildFeedbackPrompt({ round, candidate, retrieved, taskPrompt }) {
  if (!Number.isInteger(round) || round < 1) {
    throw new RangeError('round must be a positive integer');
  }
  assertNonEmptyString(candidate, 'candidate');
  assertNonEmptyString(retrieved, 'retrieved');
  assertNonEmptyString(taskPrompt, 'taskPrompt');
  return (
    `The output at round ${round} is ${candidate.trim()}, which is not correct. ` +
    `We find ${retrieved.trim()} which is correct and similar. ` +
    `Can you help improve the edited result for the task: ${taskPrompt.trim()}?`
  );
}

// Pure: decide whether another round is allowed under the budget.
export function canContinue({ round, maxRounds }) {
  if (!Number.isInteger(round) || round < 0) throw new RangeError('round must be a non-negative integer');
  const budget = normalizeMaxRounds(maxRounds);
  return round < budget;
}

// Pure: pick the best retrieval candidate by similarity, requiring D to be true.
// candidates: [{ value, similarity }]; feedback: (value) => boolean
export function selectRetrieval({ candidates, feedback }) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  assertFunction(feedback, 'feedback');
  let best = null;
  for (const entry of candidates) {
    if (!entry || typeof entry !== 'object') continue;
    const value = entry.value;
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    const similarity = typeof entry.similarity === 'number' && Number.isFinite(entry.similarity)
      ? entry.similarity
      : -Infinity;
    if (!feedback(value)) continue;
    if (best === null || similarity > best.similarity) {
      best = { value, similarity };
    }
  }
  return best;
}

// Pure: rank candidates by similarity descending (stable, ties keep input order).
export function rankBySimilarity(candidates) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  return candidates
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry && typeof entry === 'object' && typeof entry.value === 'string')
    .sort((a, b) => {
      const sa = typeof a.entry.similarity === 'number' && Number.isFinite(a.entry.similarity) ? a.entry.similarity : -Infinity;
      const sb = typeof b.entry.similarity === 'number' && Number.isFinite(b.entry.similarity) ? b.entry.similarity : -Infinity;
      if (sb !== sa) return sb - sa;
      return a.index - b.index;
    })
    .map(({ entry }) => entry);
}

// Pure: summarize a finished run into a stable record.
export function summarizeRun({ rounds, exitReason, finalCandidate }) {
  if (!Array.isArray(rounds)) throw new TypeError('rounds must be an array');
  if (typeof exitReason !== 'string' || exitReason.length === 0) {
    throw new TypeError('exitReason must be a non-empty string');
  }
  return {
    rounds: rounds.length,
    exitReason,
    finalCandidate: typeof finalCandidate === 'string' ? finalCandidate : null,
    history: rounds.map((r) => ({ round: r.round, candidate: r.candidate, accepted: r.accepted })),
  };
}

// Core bounded loop. All collaborators are injected; no network, no model calls here.
export async function runRefinementLoop({
  input,
  taskPrompt,
  maxRounds,
  generate,
  feedback,
  retrieve,
  signal,
}) {
  assertNonEmptyString(input, 'input');
  assertNonEmptyString(taskPrompt, 'taskPrompt');
  assertFunction(generate, 'generate');
  assertFunction(feedback, 'feedback');
  assertFunction(retrieve, 'retrieve');
  const budget = normalizeMaxRounds(maxRounds);

  const history = [];
  let prompt = buildInitialPrompt({ input, taskPrompt });
  let lastValid = null;

  for (let round = 1; round <= budget; round += 1) {
    if (signal && signal.aborted) {
      return summarizeRun({ rounds: history, exitReason: 'aborted', finalCandidate: lastValid });
    }
    const raw = await generate({ round, prompt, signal });
    const candidate = typeof raw === 'string' ? raw.trim() : '';
    if (candidate.length === 0) {
      history.push({ round, candidate: null, accepted: false });
      if (!canContinue({ round, maxRounds: budget })) break;
      continue;
    }
    lastValid = candidate;
    const accepted = Boolean(await feedback({ input, candidate, taskPrompt }));
    history.push({ round, candidate, accepted });
    if (accepted) {
      return summarizeRun({ rounds: history, exitReason: 'satisfied', finalCandidate: candidate });
    }
    if (!canContinue({ round, maxRounds: budget })) break;
    const retrieved = await retrieve({ input, candidate, taskPrompt, signal });
    const retrievedValue = retrieved && typeof retrieved.value === 'string' ? retrieved.value.trim() : '';
    if (retrievedValue.length === 0) {
      // No usable retrieval: stop rather than fabricate a demonstration.
      return summarizeRun({ rounds: history, exitReason: 'retrieval-empty', finalCandidate: lastValid });
    }
    prompt = buildFeedbackPrompt({ round, candidate, retrieved: retrievedValue, taskPrompt });
  }

  return summarizeRun({ rounds: history, exitReason: 'exhausted', finalCandidate: lastValid });
}

// In-memory state used to expose the loop status through a prompt section.
function createStateStore() {
  const state = {
    lastRunId: null,
    lastExitReason: null,
    lastRounds: 0,
    lastFinalCandidate: null,
  };
  return {
    record(runId, summary) {
      state.lastRunId = runId;
      state.lastExitReason = summary.exitReason;
      state.lastRounds = summary.rounds;
      state.lastFinalCandidate = summary.finalCandidate;
    },
    snapshot() {
      return { ...state };
    },
  };
}

function renderStateText(snapshot) {
  if (!snapshot.lastRunId) {
    return 'No refinement loop has run in this session yet.';
  }
  const candidate = snapshot.lastFinalCandidate === null ? '(none)' : snapshot.lastFinalCandidate;
  return [
    `Last refinement run: ${snapshot.lastRunId}`,
    `Exit reason: ${snapshot.lastExitReason}`,
    `Rounds executed: ${snapshot.lastRounds}`,
    `Final candidate: ${candidate}`,
  ].join('\n');
}

export const name = 'chatdrug-refloop';
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  const defaultMaxRounds = normalizeMaxRounds(config.maxRounds);
  const store = createStateStore();

  const service = {
    async run(options = {}) {
      const runId = `${PREFIX}-${randomUUID()}`;
      const summary = await runRefinementLoop({
        input: options.input,
        taskPrompt: options.taskPrompt,
        maxRounds: options.maxRounds === undefined ? defaultMaxRounds : options.maxRounds,
        generate: options.generate,
        feedback: options.feedback,
        retrieve: options.retrieve,
        signal: options.signal,
      });
      store.record(runId, summary);
      return { runId, ...summary };
    },
    status() {
      return store.snapshot();
    },
    defaultMaxRounds,
  };

  ctx.provide(SERVICE_NAME, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: () => renderStateText(store.snapshot()),
    });
  }

  return service;
}

export const __internals = {
  PREFIX,
  SERVICE_NAME,
  SECTION_NAME,
  DEFAULT_MAX_ROUNDS,
  HARD_MAX_ROUNDS,
  normalizeMaxRounds,
  renderStateText,
};
