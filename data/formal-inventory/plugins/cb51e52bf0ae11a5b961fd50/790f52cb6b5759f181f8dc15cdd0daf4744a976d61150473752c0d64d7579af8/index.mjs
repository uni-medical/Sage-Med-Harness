// LOCKED: false
// LOCKED: false
// LOCKED: false
// Deterministic evaluation feedback loop for the native DSH Agent.
// The plugin is an extension: it never replaces agents.create/resume or the
// agent loop. It scores/ranks Executor candidates, emits optimization
// decisions, publishes the current optimization instruction into the next
// model-visible system prompt, and observes real session events for failure
// statistics.
import { randomUUID } from 'node:crypto';

export const name = 'evaluation-feedback-loop';

// Only the prompt registry is needed so the optimization decision can reach the
// Executor's next model request. The native Agent/tool services stay host-owned.
export const inject = ['systemPrompt'];

const DEFAULTS = {
  maxIterations: 3,
  scoreThreshold: 0.6,
  missingMetricPenalty: 0.5,
  // The manifest claims an insufficient-candidate gate, so the installed
  // default must be able to reach it through submitCandidate.
  minCandidatesBeforeDecision: 2,
  metrics: [
    // Bounded metrics: bounded normalization is observable with the installed
    // configuration. One maximize and one minimize direction each.
    { key: 'bioConservation', weight: 2, direction: 'maximize', min: 0, max: 1 },
    { key: 'batchEffectResidual', weight: 1, direction: 'minimize', min: 0, max: 1 },
    { key: 'runtimeSeconds', weight: 1, direction: 'minimize', min: 0, max: 900 },
  ],
};

// Deterministic Executor hints (hyperparameter tuning / tool change). One is
// selected per optimization attempt; the text is not randomized so callers can
// assert on it.
const OPTIMIZATION_HINTS = [
  '调整该步骤的工具参数（例如降维维度、聚类分辨率、迭代次数）后重新生成候选。',
  '改用备选工具或算法版本重试该步骤，并保留可复现的参数后重新提交候选。',
  '缩小超参数搜索范围并在上一轮最佳解的基础上微调后重新提交候选；若执行抛出异常，先按错误信息修正工具调用。',
];

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeMetricSpec(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new TypeError('metric spec must be an object');
  }
  const key = spec.key;
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('metric spec requires non-empty string key');
  }
  const weight = spec.weight === undefined ? 1 : spec.weight;
  if (!isFiniteNumber(weight) || weight < 0) {
    throw new TypeError(`metric ${key} weight must be a non-negative finite number`);
  }
  const direction = spec.direction === undefined ? 'maximize' : spec.direction;
  if (direction !== 'maximize' && direction !== 'minimize') {
    throw new TypeError(`metric ${key} direction must be maximize or minimize`);
  }
  const min = spec.min === undefined ? null : spec.min;
  const max = spec.max === undefined ? null : spec.max;
  if (min !== null && !isFiniteNumber(min)) {
    throw new TypeError(`metric ${key} min must be finite number or null`);
  }
  if (max !== null && !isFiniteNumber(max)) {
    throw new TypeError(`metric ${key} max must be finite number or null`);
  }
  if (min !== null && max !== null && min >= max) {
    throw new TypeError(`metric ${key} requires min < max`);
  }
  return { key, weight, direction, min, max };
}

function normalizeConfig(config) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  if (!Number.isInteger(cfg.maxIterations) || cfg.maxIterations < 0) {
    throw new TypeError('maxIterations must be a non-negative integer');
  }
  if (!isFiniteNumber(cfg.scoreThreshold) || cfg.scoreThreshold < 0 || cfg.scoreThreshold > 1) {
    throw new TypeError('scoreThreshold must be a finite number in [0,1]');
  }
  if (!isFiniteNumber(cfg.missingMetricPenalty) || cfg.missingMetricPenalty < 0 || cfg.missingMetricPenalty > 1) {
    throw new TypeError('missingMetricPenalty must be a finite number in [0,1]');
  }
  if (!Number.isInteger(cfg.minCandidatesBeforeDecision) || cfg.minCandidatesBeforeDecision < 1) {
    throw new TypeError('minCandidatesBeforeDecision must be a positive integer');
  }
  if (!Array.isArray(cfg.metrics)) {
    throw new TypeError('metrics must be an array');
  }
  const metrics = cfg.metrics.map(normalizeMetricSpec);
  const totalWeight = metrics.reduce((s, m) => s + m.weight, 0);
  if (metrics.length > 0 && totalWeight <= 0) {
    throw new TypeError('at least one metric must have positive weight');
  }
  return {
    maxIterations: cfg.maxIterations,
    scoreThreshold: cfg.scoreThreshold,
    missingMetricPenalty: cfg.missingMetricPenalty,
    minCandidatesBeforeDecision: cfg.minCandidatesBeforeDecision,
    metrics,
    totalWeight,
  };
}

function normalizeMetricValue(spec, raw) {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isFiniteNumber(raw)) {
    throw new TypeError(`metric ${spec.key} value must be a finite number`);
  }
  let lo = spec.min;
  let hi = spec.max;
  if (lo === null && hi === null) {
    return raw;
  }
  if (lo === null) lo = Math.min(raw, hi);
  if (hi === null) hi = Math.max(raw, lo);
  if (hi === lo) return 0.5;
  const clamped = Math.min(Math.max(raw, lo), hi);
  return (clamped - lo) / (hi - lo);
}

function normalizeCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    throw new TypeError('candidate must be an object');
  }
  if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
    throw new TypeError('candidate requires non-empty string id');
  }
  if (!candidate.metrics || typeof candidate.metrics !== 'object' || Array.isArray(candidate.metrics)) {
    throw new TypeError('candidate requires metrics object');
  }
  return {
    id: candidate.id,
    metrics: { ...candidate.metrics },
    label: typeof candidate.label === 'string' ? candidate.label : candidate.id,
    meta: candidate.meta && typeof candidate.meta === 'object' ? { ...candidate.meta } : {},
  };
}

export function scoreCandidate(candidate, config) {
  const cfg = normalizeConfig(config);
  const cand = normalizeCandidate(candidate);
  if (cfg.metrics.length === 0) {
    throw new TypeError('scoreCandidate requires at least one metric');
  }
  let weighted = 0;
  let usedWeight = 0;
  const perMetric = {};
  for (const spec of cfg.metrics) {
    const raw = cand.metrics[spec.key];
    const normalized = normalizeMetricValue(spec, raw);
    if (normalized === null) {
      perMetric[spec.key] = { raw: null, normalized: null, contribution: 0, missing: true };
      weighted += spec.weight * cfg.missingMetricPenalty;
      usedWeight += spec.weight;
      continue;
    }
    const oriented = spec.direction === 'maximize' ? normalized : 1 - normalized;
    const contribution = spec.weight * oriented;
    perMetric[spec.key] = { raw, normalized, oriented, contribution, missing: false };
    weighted += contribution;
    usedWeight += spec.weight;
  }
  const score = usedWeight > 0 ? weighted / usedWeight : 0;
  return { id: cand.id, label: cand.label, score, perMetric, meta: cand.meta };
}

export function rankCandidates(candidates, config) {
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  const cfg = normalizeConfig(config);
  const scored = candidates.map((c) => scoreCandidate(c, cfg));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return scored;
}

function taskLabelOf(state) {
  return typeof state.taskId === 'string' && state.taskId.length > 0 ? state.taskId : 'current-subtask';
}

function optimizationHint(attempt) {
  const index = Math.abs(Number.isInteger(attempt) ? attempt : 0) % OPTIMIZATION_HINTS.length;
  return OPTIMIZATION_HINTS[index];
}

/**
 * Build the Executor instruction carried by an optimization decision. The
 * task id is part of the text so that instructions stay attributable to one
 * subtask and disappear exactly when that subtask becomes terminal.
 */
function instructionFor(action, state, cfg) {
  const label = taskLabelOf(state);
  const attempt = Number.isInteger(state.iterations) ? state.iterations : 0;
  const hint = optimizationHint(attempt);
  if (action === 'collect') {
    const have = Number.isInteger(state.candidateCount) ? state.candidateCount : 0;
    const need = Math.max(cfg.minCandidatesBeforeDecision - have, 0);
    return `EvaluationFeedback(task ${label}): candidates insufficient (${have}/${cfg.minCandidatesBeforeDecision}); submit at least ${need} more candidate(s) for task ${label}. ${hint}`;
  }
  const best = isFiniteNumber(state.bestScore) ? state.bestScore.toFixed(4) : 'none';
  return `EvaluationFeedback(task ${label}): best score ${best} is below threshold ${cfg.scoreThreshold}; optimization attempt ${attempt + 1} of ${cfg.maxIterations}. ${hint} Resubmit a new candidate for task ${label} through submitCandidate.`;
}

export function decideNextAction(state, config) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  const cfg = normalizeConfig(config);
  const iterations = Number.isInteger(state.iterations) ? state.iterations : 0;
  const candidateCount = Number.isInteger(state.candidateCount) ? state.candidateCount : 0;
  const bestScore = isFiniteNumber(state.bestScore) ? state.bestScore : null;
  if (candidateCount < cfg.minCandidatesBeforeDecision) {
    return {
      action: 'collect',
      // The manifest claims an insufficient-candidate optimization request, so
      // this branch carries both needsOptimization and a real instruction.
      needsOptimization: true,
      instruction: instructionFor('collect', { ...state, iterations, candidateCount }, cfg),
      reason: `need at least ${cfg.minCandidatesBeforeDecision} candidates, have ${candidateCount}`,
    };
  }
  if (bestScore !== null && bestScore >= cfg.scoreThreshold) {
    return {
      action: 'accept',
      needsOptimization: false,
      reason: `best score ${bestScore.toFixed(4)} >= threshold ${cfg.scoreThreshold}`,
    };
  }
  if (iterations >= cfg.maxIterations) {
    return {
      action: 'accept-best-effort',
      needsOptimization: false,
      reason: `iteration budget ${cfg.maxIterations} exhausted with best score ${bestScore === null ? 'none' : bestScore.toFixed(4)}`,
    };
  }
  return {
    action: 'optimize',
    needsOptimization: true,
    instruction: instructionFor('optimize', { ...state, iterations, candidateCount, bestScore }, cfg),
    nextIteration: iterations + 1,
    reason: `best score ${bestScore === null ? 'none' : bestScore.toFixed(4)} below threshold ${cfg.scoreThreshold}`,
  };
}

export function aggregateTasks(taskStates) {
  if (!Array.isArray(taskStates)) {
    throw new TypeError('taskStates must be an array');
  }
  const tasks = taskStates.map((t) => {
    if (!t || typeof t !== 'object' || typeof t.taskId !== 'string') {
      throw new TypeError('each task state requires string taskId');
    }
    const best = t.best || null;
    return {
      taskId: t.taskId,
      status: t.status || 'pending',
      iterations: Number.isInteger(t.iterations) ? t.iterations : 0,
      candidateCount: Number.isInteger(t.candidateCount) ? t.candidateCount : 0,
      bestId: best ? best.id : null,
      bestScore: best && isFiniteNumber(best.score) ? best.score : null,
    };
  });
  const accepted = tasks.filter((t) => t.status === 'accepted' || t.status === 'accept-best-effort');
  const scores = accepted.map((t) => t.bestScore).filter((s) => s !== null);
  const meanScore = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
  return {
    tasks,
    total: tasks.length,
    accepted: accepted.length,
    pending: tasks.filter((t) => t.status === 'pending' || t.status === 'optimizing' || t.status === 'collect').length,
    meanAcceptedScore: meanScore,
  };
}

const TERMINAL_STATUS = new Set(['accepted', 'accept-best-effort']);

// A command that ran and exited non-zero is a genuine executor failure, but the
// host deliberately does not set isError for it: the native bash tool renders
// the exit code into the result body (`[exit code: 7]`) and keeps the result a
// normal tool result. The self-iterative loop must treat that form like a code
// exception, so the failure statistics read the model-visible result body in
// addition to the tool error fields.
const EXIT_CODE_MARKER = /\[exit code:\s*(-?\d+)\]/g;

function resultMessageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue; }
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'text' && typeof block.content === 'string') parts.push(block.content);
  }
  return parts.join('\n');
}

/** Non-zero command exit reported in a tool result body, or null. */
function commandExitFailure(message) {
  const text = resultMessageText(message);
  if (text.length === 0) return null;
  EXIT_CODE_MARKER.lastIndex = 0;
  let match = EXIT_CODE_MARKER.exec(text);
  while (match !== null) {
    const code = Number(match[1]);
    if (isFiniteNumber(code) && code !== 0) return code;
    match = EXIT_CODE_MARKER.exec(text);
  }
  return null;
}

function createLoopService(config, emit) {
  const cfg = normalizeConfig(config);
  const tasks = new Map();
  const events = [];
  const counters = {
    submitted: 0,
    evaluated: 0,
    iterations: 0,
    optimizeRequests: 0,
    accepted: 0,
    rejected: 0,
    // Numeric failure statistics derived from real session tool/result events.
    failures: 0,
  };

  function record(type, payload) {
    const entry = { type, at: Date.now(), ...payload };
    events.push(entry);
    if (events.length > 500) events.shift();
    if (typeof emit === 'function') {
      try { emit(entry); } catch { /* observer errors must not break the loop */ }
    }
    return entry;
  }

  function ensureTask(taskId) {
    if (typeof taskId !== 'string' || taskId.length === 0) {
      throw new TypeError('taskId must be a non-empty string');
    }
    let t = tasks.get(taskId);
    if (!t) {
      t = {
        taskId,
        candidates: [],
        iterations: 0,
        status: 'pending',
        best: null,
        lastDecision: null,
        instruction: null,
        createdAt: Date.now(),
      };
      tasks.set(taskId, t);
    }
    return t;
  }

  function applyDecision(t, decision) {
    t.lastDecision = decision;
    t.instruction = decision.needsOptimization === true && typeof decision.instruction === 'string' && decision.instruction.length > 0
      ? decision.instruction
      : null;
    if (decision.action === 'optimize' || decision.action === 'collect') {
      t.status = decision.action === 'optimize' ? 'optimizing' : 'collect';
      if (decision.action === 'optimize') counters.optimizeRequests += 1;
    } else {
      // The read-back contract exposes the locked state as 'accepted'.
      t.status = decision.action === 'accept' ? 'accepted' : decision.action;
      counters.accepted += 1;
    }
  }

  function submitCandidate(taskId, candidate) {
    const t = ensureTask(taskId);
    if (TERMINAL_STATUS.has(t.status)) {
      throw new Error(`task ${taskId} already finalized with status ${t.status}`);
    }
    const cand = normalizeCandidate(candidate);
    if (t.candidates.some((c) => c.id === cand.id)) {
      throw new Error(`duplicate candidate id ${cand.id} for task ${taskId}`);
    }
    const scored = scoreCandidate(cand, cfg);
    t.candidates.push(scored);
    counters.submitted += 1;
    counters.evaluated += 1;
    const ranked = [...t.candidates].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    t.best = ranked[0];
    const decision = decideNextAction(
      { taskId, iterations: t.iterations, candidateCount: t.candidates.length, bestScore: t.best.score },
      cfg,
    );
    applyDecision(t, decision);
    record('candidate/evaluated', {
      taskId,
      candidateId: cand.id,
      score: scored.score,
      bestId: t.best.id,
      bestScore: t.best.score,
      decision: decision.action,
      instruction: decision.instruction || null,
    });
    return {
      taskId,
      candidate: scored,
      best: t.best,
      decision,
      iterations: t.iterations,
      candidateCount: t.candidates.length,
    };
  }

  function beginIteration(taskId) {
    const t = ensureTask(taskId);
    if (TERMINAL_STATUS.has(t.status)) {
      throw new Error(`task ${taskId} already finalized`);
    }
    if (t.iterations >= cfg.maxIterations) {
      throw new Error(`task ${taskId} exhausted maxIterations=${cfg.maxIterations}`);
    }
    t.iterations += 1;
    t.status = 'optimizing';
    counters.iterations += 1;
    record('iteration/begin', { taskId, iteration: t.iterations });
    return { taskId, iteration: t.iterations, maxIterations: cfg.maxIterations };
  }

  function finalize(taskId) {
    const t = ensureTask(taskId);
    if (!t.best) {
      throw new Error(`task ${taskId} has no candidates to finalize`);
    }
    if (!TERMINAL_STATUS.has(t.status)) {
      const decision = decideNextAction(
        { taskId, iterations: t.iterations, candidateCount: t.candidates.length, bestScore: t.best.score },
        cfg,
      );
      if (decision.action === 'optimize' || decision.action === 'collect') {
        counters.rejected += 1;
        applyDecision(t, decision);
        record('finalize/rejected', { taskId, reason: decision.reason });
        return { taskId, finalized: false, decision };
      }
      applyDecision(t, decision);
    }
    t.instruction = null;
    record('task/finalized', { taskId, bestId: t.best.id, bestScore: t.best.score, status: t.status });
    return { taskId, finalized: true, best: t.best, status: t.status };
  }

  function getTaskState(taskId) {
    const t = tasks.get(taskId);
    if (!t) return null;
    return {
      taskId: t.taskId,
      status: t.status,
      iterations: t.iterations,
      candidateCount: t.candidates.length,
      best: t.best,
      lastDecision: t.lastDecision,
      instruction: t.instruction,
      candidates: t.candidates.map((c) => ({ id: c.id, score: c.score })),
    };
  }

  /**
   * Prompt-visible feedback for the Executor's next model request. Only
   * non-terminal tasks contribute, so accepting/finalizing a subtask removes
   * its instruction instead of leaving a static prompt behind.
   */
  function executorDirective() {
    const parts = [];
    for (const t of tasks.values()) {
      if (TERMINAL_STATUS.has(t.status)) continue;
      if (typeof t.instruction !== 'string' || t.instruction.length === 0) continue;
      parts.push(t.instruction);
    }
    if (parts.length === 0) return '';
    return 'Evaluation feedback (generated by the evaluationFeedbackLoop service for the next Executor step):\n\n'
      + parts.join('\n\n');
  }

  function observeSessionEvent(session, event) {
    if (!event || typeof event !== 'object') return;
    if (event.type !== 'tool/result') return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    const message = data.message;
    const toolError = data.error != null || (message && message.isError === true);
    const exitCode = toolError ? null : commandExitFailure(message);
    if (!toolError && exitCode === null) return;
    counters.failures += 1;
    record('session/tool-failure', {
      sessionId: session && typeof session === 'object' && session.id ? String(session.id) : null,
      toolCallId: message && message.toolCallId ? String(message.toolCallId) : null,
      error: data.error && data.error.code ? String(data.error.code) : null,
      reason: toolError ? 'tool-error' : 'command-exit',
      exitCode,
      failures: counters.failures,
    });
  }

  function snapshot() {
    return {
      config: {
        maxIterations: cfg.maxIterations,
        scoreThreshold: cfg.scoreThreshold,
        missingMetricPenalty: cfg.missingMetricPenalty,
        minCandidatesBeforeDecision: cfg.minCandidatesBeforeDecision,
        metrics: cfg.metrics.map((m) => ({ ...m })),
      },
      counters: { ...counters },
      tasks: [...tasks.values()].map((t) => getTaskState(t.taskId)),
      recentEvents: events.slice(-50),
    };
  }

  function getReport() {
    return aggregateTasks([...tasks.values()].map((t) => ({
      taskId: t.taskId,
      status: t.status,
      iterations: t.iterations,
      candidateCount: t.candidates.length,
      best: t.best,
    })));
  }

  return {
    submitCandidate,
    beginIteration,
    finalize,
    getTaskState,
    snapshot,
    getReport,
    executorDirective,
    observeSessionEvent,
    config: () => ({ ...cfg, metrics: cfg.metrics.map((m) => ({ ...m })) }),
  };
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH plugin context');
  }
  const cfg = normalizeConfig(config);
  const service = createLoopService(cfg, null);

  if (typeof ctx.provide === 'function') {
    ctx.provide('evaluationFeedbackLoop', service);
  }

  // Publish the current optimization decision into the next model-visible
  // system prompt. The text provider reads live service state, so the
  // instruction appears while a subtask is optimizing and disappears once the
  // subtask is accepted/terminal. The native Agent and agent loop are untouched.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    const register = () => ctx.systemPrompt.section({
      name: 'evaluation-feedback-loop:executor-directive',
      order: 525,
      interpolate: false,
      text: () => service.executorDirective(),
    });
    if (typeof ctx.effect === 'function') ctx.effect(register);
    else register();
  }

  // Real session events are the only source of failure statistics.
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      service.observeSessionEvent(session, event);
    });
  }

  return service;
}