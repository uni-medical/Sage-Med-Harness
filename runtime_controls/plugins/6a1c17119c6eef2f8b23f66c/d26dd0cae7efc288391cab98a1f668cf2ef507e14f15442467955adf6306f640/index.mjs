// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'biodiscovery-orchestrator';
// Both services are read directly from the host context; cordis throws
// "cannot get property without inject" for any service that is not declared here.
export const inject = ['agents', 'systemPrompt'];

const SERVICE_KEY = 'bdaOrchestrator';
const PROMPT_SECTION = 'bdaOrchestrator.plan';
const CONTEXT_KEY = 'bdaOrchestrator.state';

const PHASES = ['literature', 'geneSearch', 'propose', 'validate', 'critique', 'observe', 'compact'];
const GENE_RE = /^[A-Za-z][A-Za-z0-9.\-]{0,31}$/;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer, got ${String(v)}`);
  }
  return v;
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer, got ${String(v)}`);
  }
  return v;
}

/**
 * Parse a structured agent response into Reflection / Research Plan / Solution.
 * Deterministic, tolerant of numbering and separators. Returns {reflection, plan, rawSolution, genes}.
 */
export function parseAgentResponse(text) {
  if (typeof text !== 'string') {
    throw new TypeError('parseAgentResponse expects a string');
  }
  const out = { reflection: '', plan: '', rawSolution: '', genes: [] };
  const reflMatch = text.match(/Reflection\s*[:\-]\s*([\s\S]*?)(?=\n\s*(?:\d+\.\s*)?Research Plan\s*[:\-]|$)/i);
  if (reflMatch) out.reflection = reflMatch[1].trim();
  const planMatch = text.match(/Research Plan\s*[:\-]\s*([\s\S]*?)(?=\n\s*(?:\d+\.\s*)?(?:Gene Search|Solution)\s*[:\-]|$)/i);
  if (planMatch) out.plan = planMatch[1].trim();
  const solMatch = text.match(/Solution\s*[:\-]\s*([\s\S]*)$/i);
  if (solMatch) {
    out.rawSolution = solMatch[1].trim();
    out.genes = parseGeneList(out.rawSolution);
  }
  return out;
}

/**
 * Parse a comma/newline separated gene list, stripping "1. " style numbering.
 * Returns raw tokens (not yet validated).
 */
export function parseGeneList(text) {
  if (typeof text !== 'string') {
    throw new TypeError('parseGeneList expects a string');
  }
  return text
    .split(/[,\n;]+/)
    .map((t) => t.replace(/^\s*\d+\s*[.)]\s*/, '').trim())
    .map((t) => t.replace(/^["'`\[]+/, '').replace(/["'`\]]+$/, '').trim())
    .filter((t) => t.length > 0);
}

/**
 * Deterministically validate a proposed gene batch.
 * options: { batchSize, alreadyTested: string[], allowPartial }
 * returns { accepted: string[], rejected: [{gene, reason}], duplicates: string[], shortfall: number, ok: boolean }
 */
export function validateGeneBatch(genes, options = {}) {
  if (!Array.isArray(genes)) {
    throw new TypeError('validateGeneBatch expects an array of gene names');
  }
  const batchSize = assertPositiveInt(options.batchSize ?? 128, 'batchSize');
  const alreadyTested = options.alreadyTested ?? [];
  if (!Array.isArray(alreadyTested)) {
    throw new TypeError('alreadyTested must be an array');
  }
  const tested = new Set(alreadyTested.map((g) => String(g).toUpperCase()));
  const seen = new Set();
  const accepted = [];
  const rejected = [];
  const duplicates = [];

  for (const raw of genes) {
    if (typeof raw !== 'string') {
      rejected.push({ gene: String(raw), reason: 'not-a-string' });
      continue;
    }
    const gene = raw.trim();
    if (gene.length === 0) {
      rejected.push({ gene, reason: 'empty' });
      continue;
    }
    if (!GENE_RE.test(gene)) {
      rejected.push({ gene, reason: 'invalid-symbol' });
      continue;
    }
    const key = gene.toUpperCase();
    if (tested.has(key)) {
      rejected.push({ gene, reason: 'already-tested' });
      continue;
    }
    if (seen.has(key)) {
      duplicates.push(gene);
      rejected.push({ gene, reason: 'duplicate' });
      continue;
    }
    if (accepted.length >= batchSize) {
      rejected.push({ gene, reason: 'over-batch-size' });
      continue;
    }
    seen.add(key);
    accepted.push(gene);
  }

  const shortfall = Math.max(0, batchSize - accepted.length);
  // A batch is usable only when it fills the batch size AND nothing in it had to be
  // rejected: duplicates / invalid symbols / already-tested models are exactly the
  // inputs Algorithm 1 re-prompts on, even if enough valid genes survived trimming.
  const ok = shortfall === 0 && rejected.length === 0;
  return { accepted, rejected, duplicates, shortfall, ok };
}

/**
 * Build a retry instruction describing exactly why the previous batch was rejected.
 * Deterministic string; no model call.
 */
export function buildRetryInstruction(validation, attempt, maxAttempts) {
  if (!isPlainObject(validation)) {
    throw new TypeError('buildRetryInstruction expects a validation object');
  }
  const reasons = new Map();
  for (const r of validation.rejected ?? []) {
    reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
  }
  const parts = [...reasons.entries()].map(([k, v]) => `${k}=${v}`);
  return [
    `Retry ${attempt}/${maxAttempts}: the previous gene batch was not usable.`,
    `Accepted ${validation.accepted?.length ?? 0}, short by ${validation.shortfall ?? 0}.`,
    parts.length ? `Rejection reasons: ${parts.join(', ')}.` : 'No rejection details available.',
    'Return a fresh Solution list only, with distinct HGNC-style symbols not previously tested.',
  ].join(' ');
}

/**
 * Estimate token budget usage from accumulated observation text.
 * Deterministic heuristic: ~4 chars per token, plus per-entry overhead.
 */
export function estimateTokens(observations, charsPerToken = 4) {
  if (!Array.isArray(observations)) {
    throw new TypeError('estimateTokens expects an array of observations');
  }
  assertPositiveInt(charsPerToken, 'charsPerToken');
  let chars = 0;
  for (const o of observations) {
    if (typeof o === 'string') chars += o.length;
    else if (isPlainObject(o)) chars += String(o.gene ?? '').length + String(o.score ?? '').length + 8;
  }
  return Math.ceil(chars / charsPerToken);
}

/**
 * Decide whether compaction is required given a token budget.
 */
export function shouldCompact(observations, maxTokens) {
  assertPositiveInt(maxTokens, 'maxTokens');
  const used = estimateTokens(observations);
  return { required: used > maxTokens, used, maxTokens };
}

/**
 * Deterministic compaction: keep hits (score above threshold) and the most recent N observations.
 * Never invents data; only selects and summarizes counts.
 */
export function compactObservations(observations, options = {}) {
  if (!Array.isArray(observations)) {
    throw new TypeError('compactObservations expects an array');
  }
  const keepRecent = assertNonNegativeInt(options.keepRecent ?? 32, 'keepRecent');
  const hitThreshold = typeof options.hitThreshold === 'number' ? options.hitThreshold : 0.3;
  const normalized = observations.map((o) => {
    if (typeof o === 'string') return { gene: o, score: null };
    if (!isPlainObject(o)) throw new TypeError('observation entries must be strings or objects');
    return { gene: String(o.gene ?? ''), score: typeof o.score === 'number' ? o.score : null };
  });
  const hits = normalized.filter((o) => o.score !== null && o.score > hitThreshold);
  const recent = normalized.slice(Math.max(0, normalized.length - keepRecent));
  const keepSet = new Set();
  const kept = [];
  for (const o of [...hits, ...recent]) {
    const key = `${o.gene}\u0000${o.score}`;
    if (keepSet.has(key)) continue;
    keepSet.add(key);
    kept.push(o);
  }
  return {
    kept,
    summary: `compacted ${normalized.length} observations to ${kept.length} (hits=${hits.length}, recent=${recent.length})`,
    dropped: normalized.length - kept.length,
  };
}

/**
 * Create the round state machine. Pure logic; the caller drives it with model outputs.
 */
export function createRoundMachine(config = {}) {
  const totalRounds = assertPositiveInt(config.totalRounds ?? 5, 'totalRounds');
  const batchSize = assertPositiveInt(config.batchSize ?? 128, 'batchSize');
  const maxRetries = assertNonNegativeInt(config.maxRetries ?? 3, 'maxRetries');
  // Paper Algorithm 1 runs 5 rounds x 128 genes; keeping the whole observation log
  // (>= 2.8k estimated tokens) would never reach the summarization branch, so the
  // install default must be a budget a real run can actually exceed.
  const maxContextTokens = assertPositiveInt(config.maxContextTokens ?? 1200, 'maxContextTokens');
  const tools = {
    literature: config.tools?.literature === true,
    geneSearch: config.tools?.geneSearch === true,
    critic: config.tools?.critic === true,
  };

  const state = {
    round: 0,
    phase: 'idle',
    tested: [],
    observations: [],
    hits: [],
    retries: 0,
    compactions: 0,
    trace: [],
    pendingBatch: null,
    lastValidation: null,
    finished: false,
  };

  function log(entry) {
    state.trace.push({ round: state.round, phase: state.phase, ...entry });
  }

  function startRound() {
    if (state.finished) throw new Error('machine already finished');
    if (state.round >= totalRounds) {
      state.finished = true;
      state.phase = 'done';
      log({ event: 'finished' });
      return { done: true };
    }
    state.round += 1;
    state.retries = 0;
    state.pendingBatch = null;
    state.lastValidation = null;
    state.phase = tools.literature ? 'literature' : tools.geneSearch ? 'geneSearch' : 'propose';
    log({ event: 'round-start', tools: { ...tools } });
    return { done: false, round: state.round, phase: state.phase };
  }

  function advancePhase() {
    const order = PHASES.filter((p) => {
      if (p === 'literature') return tools.literature;
      if (p === 'geneSearch') return tools.geneSearch;
      if (p === 'critique') return tools.critic;
      if (p === 'compact') return true;
      return true;
    });
    const idx = order.indexOf(state.phase);
    if (idx === -1) throw new Error(`unknown phase ${state.phase}`);
    state.phase = idx + 1 < order.length ? order[idx + 1] : 'observe';
    log({ event: 'phase-advance', to: state.phase });
    return state.phase;
  }

  function submitProposal(text) {
    if (state.phase !== 'propose') {
      throw new Error(`submitProposal called in phase ${state.phase}`);
    }
    const parsed = parseAgentResponse(text);
    const validation = validateGeneBatch(parsed.genes, {
      batchSize,
      alreadyTested: state.tested,
    });
    state.lastValidation = validation;
    log({ event: 'proposal', parsed: parsed.genes.length, accepted: validation.accepted.length, shortfall: validation.shortfall });
    if (!validation.ok) {
      if (state.retries < maxRetries) {
        state.retries += 1;
        const instruction = buildRetryInstruction(validation, state.retries, maxRetries);
        log({ event: 'retry', attempt: state.retries, reasons: validation.rejected.map((r) => r.reason) });
        return { status: 'retry', instruction, validation };
      }
      log({ event: 'retry-exhausted', shortfall: validation.shortfall });
      state.pendingBatch = validation.accepted;
      state.phase = tools.critic ? 'critique' : 'observe';
      return { status: 'accepted-partial', accepted: validation.accepted, shortfall: validation.shortfall, validation };
    }
    state.pendingBatch = validation.accepted;
    state.phase = tools.critic ? 'critique' : 'observe';
    return { status: 'accepted', accepted: validation.accepted, validation };
  }

  function submitCritique(text) {
    if (state.phase !== 'critique') {
      throw new Error(`submitCritique called in phase ${state.phase}`);
    }
    const parsed = parseAgentResponse(text);
    const candidate = parsed.genes.length > 0 ? parsed.genes : state.pendingBatch ?? [];
    const validation = validateGeneBatch(candidate, {
      batchSize,
      alreadyTested: state.tested,
    });
    const finalBatch = validation.accepted.length > 0 ? validation.accepted : state.pendingBatch ?? [];
    state.pendingBatch = finalBatch;
    state.lastValidation = validation;
    state.phase = 'observe';
    log({ event: 'critique', proposed: candidate.length, accepted: finalBatch.length });
    return { accepted: finalBatch, validation };
  }

  function submitObservations(entries) {
    if (state.phase !== 'observe') {
      throw new Error(`submitObservations called in phase ${state.phase}`);
    }
    if (!Array.isArray(entries)) throw new TypeError('observations must be an array');
    const batch = state.pendingBatch ?? [];
    const batchSet = new Set(batch.map((g) => g.toUpperCase()));
    const recorded = [];
    for (const e of entries) {
      if (!isPlainObject(e)) throw new TypeError('observation entries must be objects');
      const gene = String(e.gene ?? '').trim();
      if (!batchSet.has(gene.toUpperCase())) {
        log({ event: 'observation-rejected', gene, reason: 'not-in-batch' });
        continue;
      }
      const score = typeof e.score === 'number' && Number.isFinite(e.score) ? e.score : null;
      const obs = { gene, score };
      state.observations.push(obs);
      state.tested.push(gene);
      if (score !== null && score > 0.3) state.hits.push(obs);
      recorded.push(obs);
    }
    log({ event: 'observations', recorded: recorded.length, total: state.observations.length });
    const compact = shouldCompact(state.observations, maxContextTokens);
    if (compact.required) {
      state.phase = 'compact';
      return { recorded, compact };
    }
    state.phase = 'round-end';
    return { recorded, compact };
  }

  function runCompaction(options = {}) {
    if (state.phase !== 'compact') {
      throw new Error(`runCompaction called in phase ${state.phase}`);
    }
    const result = compactObservations(state.observations, options);
    state.observations = result.kept;
    state.compactions += 1;
    state.phase = 'round-end';
    log({ event: 'compaction', dropped: result.dropped, kept: result.kept.length });
    return result;
  }

  function endRound() {
    if (state.phase !== 'round-end') {
      throw new Error(`endRound called in phase ${state.phase}`);
    }
    state.phase = 'idle';
    if (state.round >= totalRounds) {
      state.finished = true;
      state.phase = 'done';
    }
    log({ event: 'round-end', finished: state.finished });
    return { finished: state.finished, round: state.round };
  }

  function snapshot() {
    return {
      round: state.round,
      phase: state.phase,
      totalRounds,
      batchSize,
      maxRetries,
      tools: { ...tools },
      testedCount: state.tested.length,
      observationCount: state.observations.length,
      hitCount: state.hits.length,
      retries: state.retries,
      compactions: state.compactions,
      finished: state.finished,
      traceLength: state.trace.length,
    };
  }

  function nextActionInstruction(s) {
    if (s.finished || s.phase === 'done') {
      return 'Experiment done: report the final hits and stop; no further batches.';
    }
    if (s.phase === 'observe') {
      return 'Observe step: report experiment results as "Observation: <gene>=<score>" lines for the accepted batch.';
    }
    if (s.phase === 'critique') {
      return 'Critique step: critique the pending batch and reply with a revised Solution list.';
    }
    if (s.phase === 'compact') {
      return 'Compact step: the observation log is over budget and must be summarized before the next round.';
    }
    return 'Respond with Reflection, Research Plan, and Solution (numbered gene list).';
  }

  function renderPromptSection() {
    const s = snapshot();
    return [
      `Closed-loop experiment design orchestrator (round ${s.round}/${s.totalRounds}).`,
      `Phase: ${s.phase}. Batch size: ${s.batchSize}.`,
      `Tested genes: ${s.testedCount}. Observations: ${s.observationCount}. Hits: ${s.hitCount}.`,
      `Tools enabled: literature=${s.tools.literature}, geneSearch=${s.tools.geneSearch}, critic=${s.tools.critic}.`,
      nextActionInstruction(s),
    ].join('\n');
  }

  return {
    startRound,
    advancePhase,
    submitProposal,
    submitCritique,
    submitObservations,
    runCompaction,
    endRound,
    snapshot,
    renderPromptSection,
    getState: () => state,
  };
}

// Detects a proposal-shaped model message (`Solution: <list>`).
const SOLUTION_LINE_RE = /^\s*(?:\d+\.\s*)?Solution\s*[:\-]/im;
// Detects one experiment result line: `Observation: JAK1=9.5`.
const OBSERVATION_LINE_RE = /^\s*(?:\d+\.\s*)?Observation\s*:\s*([A-Za-z][A-Za-z0-9.\-]{0,31})\s*[=:,]\s*(-?\d+(?:\.\d+)?)\s*$/gim;

/** Flatten a DSH message content field (string or text blocks) to plain text. */
export function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter((part) => part.length > 0)
    .join('\n');
}

/** Deterministic parse of `Observation: <gene>=<score>` lines; no model call. */
export function parseObservationLines(text) {
  if (typeof text !== 'string') {
    throw new TypeError('parseObservationLines expects a string');
  }
  const re = new RegExp(OBSERVATION_LINE_RE.source, 'gim');
  const observations = [];
  let match = re.exec(text);
  while (match !== null) {
    const score = Number(match[2]);
    if (Number.isFinite(score)) observations.push({ gene: match[1], score });
    match = re.exec(text);
  }
  return observations;
}

/** Build the instruction that opens the next round after a round was closed. */
export function buildNextRoundInstruction(snapshot, options = {}) {
  if (!isPlainObject(snapshot)) {
    throw new TypeError('buildNextRoundInstruction expects a snapshot object');
  }
  const compacted = options.compacted === true;
  const nextRound = Number(snapshot.round) + 1;
  return [
    `Round ${nextRound}/${snapshot.totalRounds}: the previous round is closed`,
    `(tested ${snapshot.testedCount}, hits ${snapshot.hitCount}${compacted ? ', observation log compacted to fit the context budget' : ''}).`,
    `Propose the next batch of ${snapshot.batchSize} distinct untested genes as a numbered Solution list.`,
  ].join(' ');
}

/** Build the instruction used when an observation message is unusable. */
export function buildObservationRefusal(entries, snapshot, batch = []) {
  if (!isPlainObject(snapshot)) {
    throw new TypeError('buildObservationRefusal expects a snapshot object');
  }
  const inBatch = new Set((Array.isArray(batch) ? batch : []).map((g) => String(g).toUpperCase()));
  const rejected = entries
    .map((e) => `${e.gene}(${inBatch.has(String(e.gene).toUpperCase()) ? 'unusable-score' : 'not-in-batch'})`)
    .join(', ') || 'none';
  return [
    'Observation rejected: no reported gene belongs to the accepted batch for this round',
    `(rejected: ${rejected}).`,
    `Report only accepted genes as "Observation: <gene>=<score>" lines`,
    `(phase ${snapshot.phase}, tested ${snapshot.testedCount}, hits ${snapshot.hitCount}).`,
  ].join(' ');
}

/** Build a durable `user/message` that the agent loop will run as the next turn. */
function createFollowupMessage(text) {
  return {
    id: `bdaOrchestrator-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

/**
 * Register the service, the live prompt section/context, and the execution driver.
 *
 * The driver is what makes this entry usable as a control mechanism rather than a
 * passive service: every assistant message that proposes a batch is pushed through
 * deterministic validation, and a failed validation re-injects the retry instruction
 * with `agent.followup(...)`, which the DSH agent loop runs as a real next model
 * request. Observations reported by the model close a round, trigger deterministic
 * compaction when the log is over budget, and open the next round the same way.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH context');
  }
  const cfg = isPlainObject(config) ? config : {};

  const defaultMachine = createRoundMachine(cfg);
  // sessionId -> { machine, lastStep, followups, pending }
  const runs = new Map();
  // Machine the public service methods act on: the default one until a real agent
  // session starts driving the loop, then the most recently driven session.
  let current = defaultMachine;

  function runFor(session) {
    const sessionId = String(session?.id ?? '');
    let run = runs.get(sessionId);
    if (!run) {
      run = { machine: createRoundMachine(cfg), lastStep: null, followups: 0, pending: [] };
      runs.set(sessionId, run);
    }
    return run;
  }

  /**
   * Queue one instruction for the *next* turn instead of enqueuing it immediately.
   *
   * A `session/event` listener runs inside the session's publication window, where
   * DSH rejects any nested append ("session append cannot reenter while another
   * append is being published"). `agent.followup()` appends an inbox event, so the
   * instruction is held here and flushed from `agent/turn-stopping`, the native
   * lifecycle point where a queued followup makes the loop open the next turn.
   */
  function queueFollowup(run, text) {
    if (typeof text === 'string' && text.trim().length > 0) run.pending.push(text);
  }

  function flushFollowups(agent) {
    if (!agent || typeof agent.followup !== 'function') return 0;
    const sessionId = String(agent.session?.id ?? '');
    const run = runs.get(sessionId);
    if (!run || run.pending.length === 0) return 0;
    const queued = run.pending.splice(0, run.pending.length);
    for (const text of queued) {
      agent.followup(createFollowupMessage(text));
      run.followups += 1;
    }
    return queued.length;
  }

  function driveProposal(run, text) {
    const phase = run.machine.snapshot().phase;
    if (phase === 'idle') {
      const started = run.machine.startRound();
      if (started.done) return;
    } else if (phase !== 'propose') {
      return;
    }
    const result = run.machine.submitProposal(text);
    if (result.status === 'retry') {
      // Durable re-injection: `agent/turn-stopping` turns this into a real turn.
      queueFollowup(run, result.instruction);
    }
  }

  function driveObservations(run, text) {
    const entries = parseObservationLines(text);
    if (entries.length === 0) return;
    const batch = run.machine.getState().pendingBatch ?? [];
    const inBatch = new Set(batch.map((gene) => String(gene).toUpperCase()));
    const usable = entries.filter((entry) => inBatch.has(entry.gene.toUpperCase()));
    if (usable.length === 0) {
      // Do not consume the observation window for a message that reports nothing
      // that belongs to the accepted batch: the model must be told why instead.
      queueFollowup(run, buildObservationRefusal(entries, run.machine.snapshot(), batch));
      return;
    }
    const before = run.machine.snapshot();
    const result = run.machine.submitObservations(entries);
    if (result.recorded.length === 0) {
      queueFollowup(run, buildObservationRefusal(entries, run.machine.snapshot(), batch));
      return;
    }
    let compacted = false;
    if (run.machine.snapshot().phase === 'compact') {
      run.machine.runCompaction({});
      compacted = true;
    }
    if (run.machine.snapshot().phase !== 'round-end') return;
    run.machine.endRound();
    if (run.machine.snapshot().finished) return;
    const started = run.machine.startRound();
    if (started.done) return;
    queueFollowup(run, buildNextRoundInstruction(before, { compacted }));
  }

  function driveCritique(run, text) {
    const result = run.machine.submitCritique(text);
    if (result.accepted.length === 0) {
      queueFollowup(run, buildObservationRefusal([], run.machine.snapshot()));
    }
  }

  function driveFromResponse(session, event) {
    const data = event.data ?? {};
    const stepKey = `${String(data.turn)}:${String(data.step)}`;
    const text = messageText(data.message?.content);
    if (text.trim().length === 0) return;
    const hasSolution = SOLUTION_LINE_RE.test(text);
    const hasObservation = parseObservationLines(text).length > 0;
    if (!hasSolution && !hasObservation) return;

    const agents = ctx.agents;
    const agent = agents && typeof agents.get === 'function' ? agents.get(session.id) : undefined;
    if (!agent || typeof agent.followup !== 'function') return;
    const agentSession = agent.session;
    if (agentSession !== session && String(agentSession?.id ?? '') !== String(session.id)) return;

    const run = runFor(session);
    if (run.lastStep === stepKey) return;
    run.lastStep = stepKey;

    if (run.machine.snapshot().finished) return;
    current = run.machine;

    const phase = run.machine.snapshot().phase;
    if (phase === 'propose' || phase === 'idle') {
      driveProposal(run, text);
      return;
    }
    if (phase === 'observe') {
      driveObservations(run, text);
      return;
    }
    if (phase === 'critique') {
      driveCritique(run, text);
    }
  }

  function onSessionEvent(session, event) {
    if (!session || !event || event.type !== 'assistant/message') return;
    if (event.data && event.data.interrupted === true) return;
    try {
      driveFromResponse(session, event);
    } catch (error) {
      // A driver failure must never break the host session; the state machine is
      // left untouched for the next message.
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`bdaOrchestrator driver: ${error && error.message ? error.message : String(error)}`);
      }
    }
  }

  /** Flush a queued instruction where DSH allows an inbox append: at the turn boundary. */
  function onTurnStopping(payload) {
    const agent = payload && payload.agent;
    try {
      flushFollowups(agent);
    } catch (error) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`bdaOrchestrator driver: ${error && error.message ? error.message : String(error)}`);
      }
    }
  }

  const service = {
    id: SERVICE_KEY,
    version: '1.1.0',
    startRound: () => current.startRound(),
    advancePhase: () => current.advancePhase(),
    submitProposal: (text) => current.submitProposal(text),
    submitCritique: (text) => current.submitCritique(text),
    submitObservations: (entries) => current.submitObservations(entries),
    runCompaction: (opts) => current.runCompaction(opts),
    endRound: () => current.endRound(),
    snapshot: () => current.snapshot(),
    renderPromptSection: () => current.renderPromptSection(),
    parseAgentResponse,
    parseObservationLines,
    validateGeneBatch,
    estimateTokens,
    shouldCompact,
    compactObservations,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 60,
      text: () => current.renderPromptSection(),
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_KEY,
      order: 60,
      text: () => {
        const s = current.snapshot();
        return `bdaOrchestrator state: round=${s.round}/${s.totalRounds} phase=${s.phase} tested=${s.testedCount} hits=${s.hitCount} retries=${s.retries} compactions=${s.compactions}`;
      },
    });
  }

  let disposeListener = null;
  let disposeTurnStopping = null;
  if (typeof ctx.on === 'function') {
    disposeListener = ctx.on('session/event', onSessionEvent);
    disposeTurnStopping = ctx.on('agent/turn-stopping', onTurnStopping);
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof disposeListener === 'function') disposeListener();
      if (typeof disposeTurnStopping === 'function') disposeTurnStopping();
      disposeListener = null;
      disposeTurnStopping = null;
      runs.clear();
      current = defaultMachine;
    });
  }

  return service;
}

export default { name, inject, apply };
