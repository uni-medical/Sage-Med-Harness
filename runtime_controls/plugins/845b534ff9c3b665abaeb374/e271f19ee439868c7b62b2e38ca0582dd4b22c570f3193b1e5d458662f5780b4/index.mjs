// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'lpt-bounded-stage-orchestrator';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'lptOrchestrator';
const PROMPT_PREFIX = 'lpt-orchestrator';

const DEFAULT_STAGES = ['target-selection', 'literature-analysis', 'structure-analysis', 'design'];
const DEFAULT_MAX_TOOL_TURNS = 30;
const DEFAULT_TOKEN_BUDGET = 150000;
const DEFAULT_PILOT_SCALE = 100;
const DEFAULT_CALIBRATION_SCALE = 570;
const DEFAULT_PRODUCTION_AIM = 50;
const DEFAULT_BUDGET_GPU_HOURS = 120;
const DEFAULT_MIN_HITS = 5;
const DEFAULT_PARTIAL_FACTOR = 1.5;
const DEFAULT_MIN_AIM_FRACTION = 0.1;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertNonNegativeNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new TypeError(`${label} must be a finite non-negative number`);
  }
  return v;
}

function assertPositiveInteger(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return v;
}

/**
 * Normalise a stage definition. Pure.
 */
export function normalizeStage(stage, index) {
  if (!isPlainObject(stage)) {
    throw new TypeError(`stage[${index}] must be an object`);
  }
  const id = assertNonEmptyString(stage.id, `stage[${index}].id`);
  const skill = assertNonEmptyString(stage.skill, `stage[${index}].skill`);
  const maxToolTurns = stage.maxToolTurns === undefined
    ? DEFAULT_MAX_TOOL_TURNS
    : assertPositiveInteger(stage.maxToolTurns, `stage[${index}].maxToolTurns`);
  const tokenBudget = stage.tokenBudget === undefined
    ? DEFAULT_TOKEN_BUDGET
    : assertPositiveInteger(stage.tokenBudget, `stage[${index}].tokenBudget`);
  const costBudget = stage.costBudget === undefined
    ? null
    : assertNonNegativeNumber(stage.costBudget, `stage[${index}].costBudget`);
  const requiredHandoffFields = stage.requiredHandoffFields === undefined
    ? []
    : stage.requiredHandoffFields;
  if (!Array.isArray(requiredHandoffFields) || requiredHandoffFields.some((f) => typeof f !== 'string' || f === '')) {
    throw new TypeError(`stage[${index}].requiredHandoffFields must be an array of non-empty strings`);
  }
  return Object.freeze({ id, skill, maxToolTurns, tokenBudget, costBudget, requiredHandoffFields: [...requiredHandoffFields] });
}

/**
 * Normalise the whole pipeline config. Pure.
 */
export function normalizeConfig(config = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be an object');
  }
  const rawStages = config.stages === undefined ? DEFAULT_STAGES.map((id) => ({ id, skill: id })) : config.stages;
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    throw new TypeError('config.stages must be a non-empty array');
  }
  const stages = rawStages.map((s, i) => normalizeStage(s, i));
  const seen = new Set();
  for (const s of stages) {
    if (seen.has(s.id)) throw new TypeError(`duplicate stage id: ${s.id}`);
    seen.add(s.id);
  }
  const design = isPlainObject(config.design) ? config.design : {};
  const designCfg = Object.freeze({
    pilotScale: design.pilotScale === undefined ? DEFAULT_PILOT_SCALE : assertPositiveInteger(design.pilotScale, 'design.pilotScale'),
    calibrationScale: design.calibrationScale === undefined ? DEFAULT_CALIBRATION_SCALE : assertPositiveInteger(design.calibrationScale, 'design.calibrationScale'),
    productionAim: design.productionAim === undefined ? DEFAULT_PRODUCTION_AIM : assertPositiveInteger(design.productionAim, 'design.productionAim'),
    budgetGpuHours: design.budgetGpuHours === undefined ? DEFAULT_BUDGET_GPU_HOURS : assertNonNegativeNumber(design.budgetGpuHours, 'design.budgetGpuHours'),
    minHits: design.minHits === undefined ? DEFAULT_MIN_HITS : assertPositiveInteger(design.minHits, 'design.minHits'),
    partialFactor: design.partialFactor === undefined ? DEFAULT_PARTIAL_FACTOR : assertNonNegativeNumber(design.partialFactor, 'design.partialFactor'),
    minAimFraction: design.minAimFraction === undefined ? DEFAULT_MIN_AIM_FRACTION : assertNonNegativeNumber(design.minAimFraction, 'design.minAimFraction'),
  });
  return Object.freeze({ stages: Object.freeze(stages), design: designCfg });
}

/**
 * Extract the trailing JSON handoff block from a stage report.
 * The block is the last fenced ```json ... ``` block, or the last balanced
 * top-level JSON object if no fence is present. Pure.
 */
export function extractHandoff(report) {
  if (typeof report !== 'string') {
    throw new TypeError('report must be a string');
  }
  const fenceRe = /```json\s*([\s\S]*?)```/g;
  let last = null;
  let m;
  while ((m = fenceRe.exec(report)) !== null) {
    last = m[1];
  }
  if (last !== null) {
    try {
      const parsed = JSON.parse(last.trim());
      if (!isPlainObject(parsed)) throw new Error('handoff must be a JSON object');
      return parsed;
    } catch (err) {
      throw new Error(`invalid JSON handoff block: ${err.message}`);
    }
  }
  // Fallback: scan for the last balanced top-level object.
  let lastObject = null;
  let start = -1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < report.length; i += 1) {
    const ch = report[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start !== -1) {
        const candidate = report.slice(start, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          if (isPlainObject(parsed)) lastObject = parsed;
        } catch {
          // Not valid JSON; keep scanning for a later balanced object.
        }
        start = -1;
      }
    }
  }
  if (lastObject === null) throw new Error('no JSON handoff block found in report');
  return lastObject;
}

/**
 * Deterministic handoff validation against required fields. Pure.
 */
export function validateHandoff(handoff, requiredFields = []) {
  if (!isPlainObject(handoff)) {
    return { ok: false, missing: ['<root>'] };
  }
  const missing = [];
  for (const field of requiredFields) {
    if (!(field in handoff) || handoff[field] === null || handoff[field] === undefined) {
      missing.push(field);
    }
  }
  return { ok: missing.length === 0, missing };
}

/**
 * Decide whether a stage loop must stop. Pure.
 * Returns { stop: boolean, reason: string|null }.
 * Boundaries are inclusive: reaching a budget stops the loop.
 */
export function evaluateLoopBudget({ toolTurns, tokensUsed, costUsed, maxToolTurns, tokenBudget, costBudget }) {
  assertNonNegativeNumber(toolTurns, 'toolTurns');
  assertNonNegativeNumber(tokensUsed, 'tokensUsed');
  assertNonNegativeNumber(costUsed, 'costUsed');
  assertPositiveInteger(maxToolTurns, 'maxToolTurns');
  assertPositiveInteger(tokenBudget, 'tokenBudget');
  if (toolTurns >= maxToolTurns) return { stop: true, reason: 'turn-limit' };
  if (tokensUsed >= tokenBudget) return { stop: true, reason: 'token-limit' };
  if (costBudget !== null && costBudget !== undefined && costUsed >= costBudget) {
    return { stop: true, reason: 'cost-limit' };
  }
  return { stop: false, reason: null };
}

/**
 * Deterministic calibration verdict. Pure.
 * hitRate: hits / evaluated; pessimisticGpuHours: projected cost for the full aim.
 */
export function calibrationVerdict({
  hits,
  evaluated,
  pessimisticGpuHours,
  budgetGpuHours,
  productionAim,
  minHits = DEFAULT_MIN_HITS,
  partialFactor = DEFAULT_PARTIAL_FACTOR,
  minAimFraction = DEFAULT_MIN_AIM_FRACTION,
}) {
  assertNonNegativeNumber(hits, 'hits');
  assertPositiveInteger(evaluated, 'evaluated');
  assertNonNegativeNumber(pessimisticGpuHours, 'pessimisticGpuHours');
  assertNonNegativeNumber(budgetGpuHours, 'budgetGpuHours');
  assertPositiveInteger(productionAim, 'productionAim');
  assertPositiveInteger(minHits, 'minHits');
  assertNonNegativeNumber(partialFactor, 'partialFactor');
  assertNonNegativeNumber(minAimFraction, 'minAimFraction');

  const hitRate = hits / evaluated;
  if (hits === 0) {
    return { verdict: 'STOP', hitRate, productionScale: 0, reducedAim: 0 };
  }
  if (hits < minHits) {
    return { verdict: 'ITERATE', hitRate, productionScale: 0, reducedAim: 0 };
  }
  if (pessimisticGpuHours <= budgetGpuHours) {
    return { verdict: 'SCALE_UP', hitRate, productionScale: productionAim, reducedAim: productionAim };
  }
  if (pessimisticGpuHours <= budgetGpuHours * partialFactor) {
    const affordableAim = Math.floor((budgetGpuHours / pessimisticGpuHours) * productionAim);
    const minAim = Math.ceil(productionAim * minAimFraction);
    if (affordableAim >= minAim) {
      return { verdict: 'SCALE_UP_PARTIAL', hitRate, productionScale: affordableAim, reducedAim: affordableAim };
    }
    return { verdict: 'ITERATE', hitRate, productionScale: 0, reducedAim: 0 };
  }
  return { verdict: 'ITERATE', hitRate, productionScale: 0, reducedAim: 0 };
}

/**
 * Project the production scale needed to reach the aim given a hit rate. Pure.
 */
export function projectProductionScale({ hitRate, productionAim }) {
  assertNonNegativeNumber(hitRate, 'hitRate');
  assertPositiveInteger(productionAim, 'productionAim');
  if (hitRate <= 0) return { feasible: false, scale: 0 };
  return { feasible: true, scale: Math.ceil(productionAim / hitRate) };
}

/**
 * Build the ordered stage plan with resolved prompts. Pure.
 */
export function buildStagePlan(config, userInput) {
  const cfg = normalizeConfig(config);
  assertNonEmptyString(userInput, 'userInput');
  return cfg.stages.map((stage, i) => ({
    index: i,
    id: stage.id,
    skill: stage.skill,
    systemPromptId: `${PROMPT_PREFIX}:${stage.skill}`,
    userPrompt: i === 0 ? userInput : null,
    maxToolTurns: stage.maxToolTurns,
    tokenBudget: stage.tokenBudget,
    costBudget: stage.costBudget,
    requiredHandoffFields: stage.requiredHandoffFields,
  }));
}

/**
 * Compose the model-visible stage prompt. The skill identifier is the stage's
 * system prompt, and the bounded-loop rules are restated so the real model sees
 * the turn/token limits that govern the stage. Pure.
 */
export function buildStagePrompt(stage, userPrompt) {
  if (!isPlainObject(stage)) throw new TypeError('stage must be an object');
  assertNonEmptyString(userPrompt, 'userPrompt');
  return [
    `Stage system prompt: ${stage.systemPromptId}`,
    `Stage id: ${stage.id}; skill: ${stage.skill}`,
    `Bounded stage loop: at most ${stage.maxToolTurns} tool turns and ${stage.tokenBudget} tokens; a response without a tool call ends the stage.`,
    'Finish the stage with a short report and its trailing JSON handoff object.',
    'Stage input:',
    userPrompt,
  ].join('\n');
}

/**
 * Create one identified user message for the host agent. No DSH package import is
 * required: the session accepts identified user-role messages.
 */
function stageUserMessage(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function usageTokens(usage) {
  if (!isPlainObject(usage)) return 0;
  if (typeof usage.totalTokens === 'number') return Math.max(0, usage.totalTokens);
  let total = 0;
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    if (typeof usage[key] === 'number' && Number.isFinite(usage[key])) total += Math.max(0, usage[key]);
  }
  return total;
}

/**
 * Run one bounded stage on a real DSH agent: deliver the stage prompt as a real
 * user turn, observe assistant tool turns and token usage through the host event
 * stream, and stop the stage when a budget is exhausted. A response without a
 * tool call ends the stage naturally; a further tool call after the budget is
 * exhausted cancels the active turn so the loop cannot exceed its bound.
 */
export async function runStageOnAgent(stage, userPrompt, agent, ctx, { signal } = {}) {
  if (!isPlainObject(stage)) throw new TypeError('stage must be an object');
  assertNonEmptyString(userPrompt, 'userPrompt');
  if (!agent || typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
    throw new TypeError('a real DSH agent with followup/whenIdle is required to drive a stage');
  }
  if (!agent.session) throw new TypeError('the agent must own a real DSH session');
  const eventCtx = ctx && typeof ctx.on === 'function' ? ctx : agent.ctx;
  if (!eventCtx || typeof eventCtx.on !== 'function') {
    throw new TypeError('ctx.on is required to observe the real agent turn');
  }

  const state = {
    toolTurns: 0,
    tokensUsed: 0,
    costUsed: 0,
    report: '',
    lastTurnEnd: null,
    interruptReason: null,
    cancelled: false,
  };

  const budgetNow = () => evaluateLoopBudget({
    toolTurns: state.toolTurns,
    tokensUsed: state.tokensUsed,
    costUsed: state.costUsed,
    maxToolTurns: stage.maxToolTurns,
    tokenBudget: stage.tokenBudget,
    costBudget: stage.costBudget,
  });

  const observe = (event) => {
    if (!isPlainObject(event)) return;
    if (event.type === 'assistant/message') {
      const data = event.data ?? {};
      const content = Array.isArray(data.message?.content) ? data.message.content : [];
      const text = content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n');
      if (text.trim() !== '') state.report = text;
      state.tokensUsed += usageTokens(data.usage);
      const toolCalls = content.filter((block) => block && block.type === 'tool-call').length;
      const exhausted = budgetNow();
      if (exhausted.stop) {
        state.interruptReason = state.interruptReason ?? exhausted.reason;
        if (toolCalls > 0 && !state.cancelled) {
          // The budget was already exhausted and the model wants another tool turn:
          // abort the turn so the loop cannot consume more tool turns.
          state.cancelled = true;
          try {
            agent.cancel({ kind: 'user' });
          } catch {
            // Cancellation failures still leave the recorded interruption in place.
          }
        }
      } else if (toolCalls > 0) {
        state.toolTurns += 1;
      }
    } else if (event.type === 'tool/result') {
      const exhausted = budgetNow();
      if (exhausted.stop && !state.cancelled) {
        // The allowed tool turn has just run. Stop the loop before the next model
        // request so the stage can never exceed its declared bound.
        state.interruptReason = state.interruptReason ?? exhausted.reason;
        state.cancelled = true;
        try {
          agent.cancel({ kind: 'user' });
        } catch {
          // Cancellation failures still leave the recorded interruption in place.
        }
      }
    } else if (event.type === 'turn/end') {
      state.lastTurnEnd = event.data?.reason ?? null;
    }
  };

  const stopObserving = eventCtx.on('session/event', (session, event) => {
    if (session !== agent.session) return;
    observe(event);
  }, { global: true });

  try {
    if (signal && signal.aborted) throw new Error('stage aborted before start');
    agent.followup(stageUserMessage(buildStagePrompt(stage, userPrompt)));
    await agent.whenIdle();
  } finally {
    if (typeof stopObserving === 'function') stopObserving();
  }

  if (state.lastTurnEnd && state.lastTurnEnd.kind !== 'completed') {
    return {
      report: state.report || '(stage turn did not complete)',
      toolTurns: state.toolTurns,
      tokensUsed: state.tokensUsed,
      costUsed: state.costUsed,
      interrupted: true,
      interruptReason: state.interruptReason ?? 'turn-aborted',
    };
  }
  const exhausted = budgetNow();
  if (exhausted.stop || state.interruptReason !== null) {
    return {
      report: state.report || '(stage budget exhausted)',
      toolTurns: state.toolTurns,
      tokensUsed: state.tokensUsed,
      costUsed: state.costUsed,
      interrupted: true,
      interruptReason: state.interruptReason ?? exhausted.reason,
    };
  }
  if (state.report.trim() === '') {
    throw new Error(`stage ${stage.id} produced no assistant report`);
  }
  return {
    report: state.report,
    toolTurns: state.toolTurns,
    tokensUsed: state.tokensUsed,
    costUsed: state.costUsed,
    interrupted: false,
    interruptReason: null,
  };
}

/**
 * Run one bounded stage loop against an injected executor. Pure w.r.t. DSH.
 * executor({ systemPromptId, userPrompt, maxToolTurns, tokenBudget, costBudget, signal })
 *   -> { report, toolTurns, tokensUsed, costUsed, interrupted? }
 */
export async function runBoundedStage(stage, userPrompt, executor, { signal } = {}) {
  if (!isPlainObject(stage)) throw new TypeError('stage must be an object');
  if (typeof executor !== 'function') throw new TypeError('executor must be a function');
  assertNonEmptyString(userPrompt, 'userPrompt');
  const result = await executor({
    systemPromptId: stage.systemPromptId,
    userPrompt,
    maxToolTurns: stage.maxToolTurns,
    tokenBudget: stage.tokenBudget,
    costBudget: stage.costBudget,
    signal,
  });
  if (!isPlainObject(result)) throw new TypeError('executor must return an object');
  const report = assertNonEmptyString(result.report, 'executor result.report');
  const toolTurns = result.toolTurns === undefined ? 0 : assertNonNegativeNumber(result.toolTurns, 'executor result.toolTurns');
  const tokensUsed = result.tokensUsed === undefined ? 0 : assertNonNegativeNumber(result.tokensUsed, 'executor result.tokensUsed');
  const costUsed = result.costUsed === undefined ? 0 : assertNonNegativeNumber(result.costUsed, 'executor result.costUsed');
  const budget = evaluateLoopBudget({
    toolTurns,
    tokensUsed,
    costUsed,
    maxToolTurns: stage.maxToolTurns,
    tokenBudget: stage.tokenBudget,
    costBudget: stage.costBudget,
  });
  const interrupted = Boolean(result.interrupted) || budget.stop;
  return {
    report,
    toolTurns,
    tokensUsed,
    costUsed,
    interrupted,
    interruptReason: result.interrupted ? (result.interruptReason || 'executor-interrupted') : budget.reason,
  };
}

/**
 * Run the full pipeline with resumability. Pure w.r.t. DSH when an executor is
 * supplied; with { agent } it drives the real DSH agent stage by stage.
 * completed: Map<stageId, { report, handoff }> from a previous run.
 */
export async function runPipeline({ config, userInput, executor, completed = new Map(), signal, onStageComplete, agent, ctx } = {}) {
  const plan = buildStagePlan(config, userInput);
  if (typeof executor !== 'function' && !agent) {
    throw new TypeError('runPipeline requires either an executor or a real agent');
  }
  const results = [];
  let handoff = null;
  for (const stage of plan) {
    if (completed.has(stage.id)) {
      const cached = completed.get(stage.id);
      results.push({ id: stage.id, resumed: true, report: cached.report, handoff: cached.handoff });
      handoff = cached.handoff;
      continue;
    }
    const userPrompt = stage.index === 0 ? stage.userPrompt : JSON.stringify(handoff);
    const outcome = typeof executor === 'function'
      ? await runBoundedStage(stage, userPrompt, executor, { signal })
      : await runStageOnAgent(stage, userPrompt, agent, ctx, { signal });
    if (outcome.interrupted) {
      return {
        status: 'interrupted',
        stageId: stage.id,
        reason: outcome.interruptReason,
        results,
        completed: new Map(results.filter((r) => r.handoff).map((r) => [r.id, { report: r.report, handoff: r.handoff }])),
      };
    }
    let parsed;
    try {
      parsed = extractHandoff(outcome.report);
    } catch (error) {
      return {
        status: 'handoff-invalid',
        stageId: stage.id,
        missing: [],
        error: error instanceof Error ? error.message : String(error),
        results,
        completed: new Map(results.filter((r) => r.handoff).map((r) => [r.id, { report: r.report, handoff: r.handoff }])),
      };
    }
    const check = validateHandoff(parsed, stage.requiredHandoffFields);
    if (!check.ok) {
      return {
        status: 'handoff-invalid',
        stageId: stage.id,
        missing: check.missing,
        results,
        completed: new Map(results.filter((r) => r.handoff).map((r) => [r.id, { report: r.report, handoff: r.handoff }])),
      };
    }
    handoff = parsed;
    const entry = { id: stage.id, resumed: false, report: outcome.report, handoff: parsed, toolTurns: outcome.toolTurns, tokensUsed: outcome.tokensUsed, costUsed: outcome.costUsed };
    results.push(entry);
    if (typeof onStageComplete === 'function') {
      await onStageComplete(entry);
    }
  }
  return {
    status: 'completed',
    results,
    finalHandoff: handoff,
    completed: new Map(results.filter((r) => r.handoff).map((r) => [r.id, { report: r.report, handoff: r.handoff }])),
  };
}

/**
 * Run the design scale decision: pilot -> calibration -> verdict. Pure w.r.t. DSH.
 */
export async function runDesignScaleDecision({ designConfig, runBatch, signal } = {}) {
  const cfg = normalizeConfig({ design: designConfig }).design;
  if (typeof runBatch !== 'function') throw new TypeError('runBatch must be a function');
  const pilot = await runBatch({ phase: 'pilot', scale: cfg.pilotScale, signal });
  if (!isPlainObject(pilot) || typeof pilot.ok !== 'boolean') {
    throw new TypeError('runBatch(pilot) must return { ok: boolean, ... }');
  }
  if (!pilot.ok) {
    return { phase: 'pilot', verdict: 'ITERATE', reason: 'pilot-failed', pilot };
  }
  const calibration = await runBatch({ phase: 'calibration', scale: cfg.calibrationScale, signal });
  if (!isPlainObject(calibration)) throw new TypeError('runBatch(calibration) must return an object');
  const hits = assertNonNegativeNumber(calibration.hits, 'calibration.hits');
  const evaluated = assertPositiveInteger(calibration.evaluated, 'calibration.evaluated');
  const pessimisticGpuHours = assertNonNegativeNumber(calibration.pessimisticGpuHours, 'calibration.pessimisticGpuHours');
  const verdict = calibrationVerdict({
    hits,
    evaluated,
    pessimisticGpuHours,
    budgetGpuHours: cfg.budgetGpuHours,
    productionAim: cfg.productionAim,
    minHits: cfg.minHits,
    partialFactor: cfg.partialFactor,
    minAimFraction: cfg.minAimFraction,
  });
  return { phase: 'calibration', pilot, calibration, ...verdict };
}

/**
 * 数据：宿主上下文与服务名；算法：先按 cordis 注入契约读取（`inject` 已声明），
 * 再回退到不要求注入的 `ctx.reflect.get`，使插件在精简测试宿主中也能装配。
 */
function readService(ctx, name) {
  try {
    const direct = ctx[name];
    if (direct) return direct;
  } catch {
    // cordis throws when a service is read without an inject declaration; fall through.
  }
  try {
    return (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(name, false) : null) ?? null;
  } catch {
    return null;
  }
}

/**
 * DSH plugin apply.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = normalizeConfig(config);

  const service = Object.freeze({
    config: cfg,
    buildStagePlan: (userInput, overrideConfig) => buildStagePlan(overrideConfig ?? config, userInput),
    runPipeline: (opts = {}) => runPipeline({ ...opts, config: opts.config ?? config, ctx }),
    runDesignScaleDecision: (opts = {}) => runDesignScaleDecision({ ...opts, designConfig: opts.designConfig ?? cfg.design }),
    extractHandoff,
    validateHandoff,
    calibrationVerdict,
    evaluateLoopBudget,
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  const systemPrompt = readService(ctx, 'systemPrompt');
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    systemPrompt.section({
      name: `${PROMPT_PREFIX}-policy`,
      order: 900,
      text: 'Bounded-stage orchestration is active: each stage runs a bounded agentic loop with a fixed tool-turn limit; a response without a tool call ends the stage; stage handoffs are JSON objects validated before downstream use.',
    });
  }

  return service;
}

export default { name, inject, apply };