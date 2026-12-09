// LOCKED: false
// LOCKED: false
const NAME = 'clinicalagents-mcts-orchestrator';
const PREFIX = 'clinicalagentsMcts';
const SERVICE = 'clinicalagentsMctsOrchestrator';
const STATE_KEY = `${PREFIX}State`;

const DEFAULT_CONFIG = {
  topK: 3,
  rollouts: 2,
  maxSteps: 4,
  lambda: 0.5,
  alpha: 1,
  beta: 1,
  gamma: 0.5,
  discount: 0.9,
  maxTrajectory: 64,
};

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG };
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (raw[key] !== undefined) cfg[key] = raw[key];
    }
  }
  if (!Number.isInteger(cfg.topK) || cfg.topK < 1) {
    throw new Error(`${NAME}: config.topK must be a positive integer`);
  }
  if (!Number.isInteger(cfg.rollouts) || cfg.rollouts < 1) {
    throw new Error(`${NAME}: config.rollouts must be a positive integer`);
  }
  if (!Number.isInteger(cfg.maxSteps) || cfg.maxSteps < 1) {
    throw new Error(`${NAME}: config.maxSteps must be a positive integer`);
  }
  if (!isFiniteNumber(cfg.lambda) || cfg.lambda < 0) {
    throw new Error(`${NAME}: config.lambda must be a non-negative number`);
  }
  for (const key of ['alpha', 'beta', 'gamma']) {
    if (!isFiniteNumber(cfg[key]) || cfg[key] < 0) {
      throw new Error(`${NAME}: config.${key} must be a non-negative number`);
    }
  }
  if (!isFiniteNumber(cfg.discount) || cfg.discount <= 0 || cfg.discount > 1) {
    throw new Error(`${NAME}: config.discount must be in (0, 1]`);
  }
  if (!Number.isInteger(cfg.maxTrajectory) || cfg.maxTrajectory < 1) {
    throw new Error(`${NAME}: config.maxTrajectory must be a positive integer`);
  }
  return cfg;
}

function assertStringArray(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${NAME}: ${label} must be an array of strings`);
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error(`${NAME}: ${label} must contain non-empty strings`);
    }
  }
}

function assertConfidence(value, label) {
  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    throw new Error(`${NAME}: ${label} must be a number in [0, 1]`);
  }
}

function createWorkingMemory(input) {
  if (!input || typeof input !== 'object') {
    throw new Error(`${NAME}: working memory input must be an object`);
  }
  const evidence = input.evidence === undefined ? [] : input.evidence;
  const hypotheses = input.hypotheses === undefined ? [] : input.hypotheses;
  const trajectory = input.trajectory === undefined ? [] : input.trajectory;
  assertStringArray(evidence, 'evidence');
  assertStringArray(hypotheses, 'hypotheses');
  assertStringArray(trajectory, 'trajectory');
  const confidence = input.confidence === undefined ? 0 : input.confidence;
  assertConfidence(confidence, 'confidence');
  const missing = input.missing === undefined ? [] : input.missing;
  assertStringArray(missing, 'missing');
  return {
    evidence: [...evidence],
    hypotheses: [...hypotheses],
    trajectory: [...trajectory],
    confidence,
    missing: [...missing],
  };
}

function cloneMemory(memory) {
  return {
    evidence: [...memory.evidence],
    hypotheses: [...memory.hypotheses],
    trajectory: [...memory.trajectory],
    confidence: memory.confidence,
    missing: [...memory.missing],
  };
}

function computeReward(prev, next, cfg) {
  const deltaMissing = prev.missing.length - next.missing.length;
  const deltaConfidence = next.confidence - prev.confidence;
  const gainMissing = Math.max(0, deltaMissing);
  const gainConfidence = Math.max(0, deltaConfidence);
  const uninformative = deltaMissing <= 0 && deltaConfidence <= 0 ? 1 : 0;
  return cfg.alpha * gainMissing + cfg.beta * gainConfidence - cfg.gamma * uninformative;
}

function discountedReturn(rewards, startIndex, cfg) {
  let total = 0;
  for (let i = startIndex; i < rewards.length; i += 1) {
    total += Math.pow(cfg.discount, i - startIndex) * rewards[i];
  }
  return total;
}

function shouldBacktrack(memory) {
  return memory.missing.length > 0;
}

function selectTopK(priors, topK) {
  if (!Array.isArray(priors) || priors.length === 0) {
    throw new Error(`${NAME}: priors must be a non-empty array`);
  }
  const scored = priors.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`${NAME}: prior entry at ${index} must be an object`);
    }
    if (typeof entry.action !== 'string' || entry.action.length === 0) {
      throw new Error(`${NAME}: prior entry at ${index} needs a non-empty action string`);
    }
    if (!isFiniteNumber(entry.prior) || entry.prior < 0) {
      throw new Error(`${NAME}: prior entry at ${index} needs a non-negative prior`);
    }
    return { action: entry.action, prior: entry.prior, index };
  });
  scored.sort((a, b) => (b.prior - a.prior) || (a.index - b.index));
  return scored.slice(0, Math.min(topK, scored.length));
}

function estimateQ(candidate, memory, cfg, rolloutFn) {
  if (typeof rolloutFn !== 'function') {
    throw new Error(`${NAME}: rollout function is required to estimate Q`);
  }
  let sum = 0;
  for (let i = 0; i < cfg.rollouts; i += 1) {
    const rewards = rolloutFn(candidate.action, cloneMemory(memory), i);
    if (!Array.isArray(rewards)) {
      throw new Error(`${NAME}: rollout must return an array of rewards`);
    }
    for (const r of rewards) {
      if (!isFiniteNumber(r)) {
        throw new Error(`${NAME}: rollout rewards must be finite numbers`);
      }
    }
    sum += discountedReturn(rewards, 0, cfg);
  }
  return sum / cfg.rollouts;
}

function selectAction(candidates, qValues, cfg) {
  let best = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const score = qValues[i] + cfg.lambda * candidates[i].prior;
    if (best === null || score > best.score) {
      best = { action: candidates[i].action, score, q: qValues[i], prior: candidates[i].prior };
    }
  }
  return best;
}

function planStep(input, cfg, rolloutFn) {
  if (!input || typeof input !== 'object') {
    throw new Error(`${NAME}: planStep input must be an object`);
  }
  const memory = createWorkingMemory(input.memory);
  const candidates = selectTopK(input.priors, cfg.topK);
  const qValues = candidates.map((c) => estimateQ(c, memory, cfg, rolloutFn));
  const chosen = selectAction(candidates, qValues, cfg);
  const backtrack = shouldBacktrack(memory);
  const stage = backtrack ? resolveBacktrackStage(memory, input.stageMap) : null;
  return {
    action: chosen.action,
    q: chosen.q,
    prior: chosen.prior,
    score: chosen.score,
    candidates: candidates.map((c, i) => ({ action: c.action, prior: c.prior, q: qValues[i] })),
    backtrack,
    backtrackStage: stage,
  };
}

function resolveBacktrackStage(memory, stageMap) {
  if (!stageMap || typeof stageMap !== 'object') return null;
  for (const item of memory.missing) {
    const mapped = stageMap[item];
    if (typeof mapped === 'string' && mapped.length > 0) return mapped;
  }
  return typeof stageMap.default === 'string' ? stageMap.default : null;
}

function advance(memory, update, cfg) {
  const prev = createWorkingMemory(memory);
  if (!update || typeof update !== 'object') {
    throw new Error(`${NAME}: update must be an object`);
  }
  const next = cloneMemory(prev);
  if (update.addEvidence !== undefined) {
    assertStringArray(update.addEvidence, 'addEvidence');
    for (const e of update.addEvidence) {
      if (!next.evidence.includes(e)) next.evidence.push(e);
    }
  }
  if (update.addHypotheses !== undefined) {
    assertStringArray(update.addHypotheses, 'addHypotheses');
    for (const h of update.addHypotheses) {
      if (!next.hypotheses.includes(h)) next.hypotheses.push(h);
    }
  }
  if (update.missing !== undefined) {
    assertStringArray(update.missing, 'missing');
    next.missing = [...update.missing];
  }
  if (update.confidence !== undefined) {
    assertConfidence(update.confidence, 'confidence');
    next.confidence = update.confidence;
  }
  if (update.action !== undefined) {
    if (typeof update.action !== 'string' || update.action.length === 0) {
      throw new Error(`${NAME}: update.action must be a non-empty string`);
    }
    next.trajectory.push(update.action);
    if (next.trajectory.length > cfg.maxTrajectory) {
      next.trajectory = next.trajectory.slice(next.trajectory.length - cfg.maxTrajectory);
    }
  }
  const reward = computeReward(prev, next, cfg);
  return { memory: next, reward };
}

function isTerminal(action, terminalActions) {
  if (typeof action !== 'string') return false;
  if (!Array.isArray(terminalActions)) return false;
  return terminalActions.includes(action);
}

function summarize(memory) {
  const m = createWorkingMemory(memory);
  const lines = [];
  lines.push(`evidence(${m.evidence.length}): ${m.evidence.join(', ') || 'none'}`);
  lines.push(`hypotheses(${m.hypotheses.length}): ${m.hypotheses.join(', ') || 'none'}`);
  lines.push(`missing(${m.missing.length}): ${m.missing.join(', ') || 'none'}`);
  lines.push(`confidence: ${m.confidence.toFixed(3)}`);
  lines.push(`trajectory(${m.trajectory.length}): ${m.trajectory.join(' -> ') || 'none'}`);
  return lines.join('\n');
}

function renderWorkingMemory(state) {
  if (state === undefined || state === null) {
    return `${PREFIX}: no working memory recorded yet.`;
  }
  try {
    return `${PREFIX} working memory snapshot:\n${summarize(state)}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `${PREFIX}: invalid working memory state (${message}).`;
  }
}

function createOrchestrator(rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  return {
    config: { ...cfg },
    createWorkingMemory,
    planStep: (input, rolloutFn) => planStep(input, cfg, rolloutFn),
    advance: (memory, update) => advance(memory, update, cfg),
    computeReward: (prev, next) => computeReward(createWorkingMemory(prev), createWorkingMemory(next), cfg),
    shouldBacktrack: (memory) => shouldBacktrack(createWorkingMemory(memory)),
    isTerminal: (action, terminalActions) => isTerminal(action, terminalActions),
    summarize,
  };
}

export const name = NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error(`${NAME}: ctx is required`);
  }
  // 重复装配（同一 Profile 内再次加载同一 Entry）时复用已登记的服务，避免重复 provide。
  const installed = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE) : undefined;
  if (installed) return installed;
  const orchestrator = createOrchestrator(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE, orchestrator);
  }

  // 工作记忆状态通道：ctx[STATE_KEY] 是 prompt 上下文读取当前实例状态的唯一入口。
  // 宿主 ctx 是 cordis 服务代理，未声明的属性赋值会被拒绝（"cannot set property ... without provide"）。
  // 因此这里把通道登记为宿主 accessor，并在根上下文上加同名访问器，使观察用 facade
  // （以根上下文为原型、不拦截 set）上的赋值也能落到本实例的闭包状态上。
  let publishedMemory = null;
  const getState = () => publishedMemory;
  const setState = (value) => {
    publishedMemory = value === undefined ? null : value;
    return true;
  };
  if (typeof ctx.accessor === 'function') {
    try {
      ctx.accessor(STATE_KEY, { get: getState, set: setState });
    } catch (error) {
      // 同名属性已被声明时保留根上下文访问器，通道仍可用。
    }
  }
  try {
    const root = ctx.root ?? ctx;
    if (root && !Object.getOwnPropertyDescriptor(root, STATE_KEY)) {
      Object.defineProperty(root, STATE_KEY, {
        configurable: true,
        enumerable: false,
        get: getState,
        set: setState,
      });
    }
  } catch (error) {
    // 只读上下文无法定义访问器时，prompt 仍读取已发布状态。
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}WorkingMemory`,
      order: 60,
      text: () => renderWorkingMemory(getState()),
    });
  }
  return orchestrator;
}

export const __test = {
  normalizeConfig,
  createWorkingMemory,
  computeReward,
  discountedReturn,
  selectTopK,
  selectAction,
  planStep,
  advance,
  shouldBacktrack,
  isTerminal,
  summarize,
  renderWorkingMemory,
  createOrchestrator,
  DEFAULT_CONFIG,
};