// LOCKED: false
// EvoMDT coordinator-mediated orchestration (paper 024_evomdt).
//
// Diagnostic / Treatment / Safety / Monitoring roles emit structured conclusions
// (recommendation, confidence, risk, feasibility, evidence, optional veto). The
// coordinator forms D_final = sum(w_i * D_i * C_i), computes the conflict severity
// S = alpha*D_semantic + beta*R_risk + gamma*I_implementation and resolves conflicts
// safety-first. Feedback changes role weights, the enabled role set and the
// serial/parallel execution order; every decision and plan evolution is recorded in
// an audit history. The mechanism is exposed both as the injectable service
// `evomdtConsensusOrchestration` and as the model-callable coordinator tool
// `evomdt_coordinator_decide`, so a real Agent turn can actually run it.
//
// This is a deterministic decision-mechanism reimplementation; it is not a medical
// device and does not claim clinical validity.
import { randomUUID } from 'node:crypto';

export const name = 'evomdt-consensus-orchestration';
export const inject = ['agents', 'tools'];

export const SERVICE_NAME = 'evomdtConsensusOrchestration';
export const TOOL_NAME = 'evomdt_coordinator_decide';

const ROLES = Object.freeze(['diagnostic', 'treatment', 'safety', 'monitoring']);
const DEFAULT_WEIGHTS = Object.freeze({
  diagnostic: 0.25,
  treatment: 0.3,
  safety: 0.3,
  monitoring: 0.15,
});
const DEFAULT_CONFLICT_WEIGHTS = Object.freeze({ semantic: 0.4, risk: 0.35, implementation: 0.25 });
const DEFAULT_CONFLICT_THRESHOLD = 0.5;
const DEFAULT_SAFETY_VETO_THRESHOLD = 0.7;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonNegativeNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function clamp01(v) {
  if (typeof v !== 'number' || Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

/**
 * Normalize the weights of `roles` so they sum to 1. Disabled roles are excluded
 * from the denominator: keeping them would let an inactive role keep diluting the
 * enabled roles. When a role has no positive weight the frozen default weight is
 * used before the final normalization.
 */
function normalizeWeights(weights, roles = ROLES) {
  const requested = Array.isArray(roles) ? roles.filter((role) => ROLES.includes(role)) : [];
  const active = requested.length > 0 ? requested : ROLES.slice();
  const out = {};
  let sum = 0;
  for (const role of active) {
    const raw = isPlainObject(weights) ? weights[role] : undefined;
    const w = isNonNegativeNumber(raw) ? raw : 0;
    out[role] = w;
    sum += w;
  }
  if (sum <= 0) {
    let fallback = 0;
    for (const role of active) {
      out[role] = DEFAULT_WEIGHTS[role];
      fallback += out[role];
    }
    for (const role of active) out[role] = out[role] / fallback;
    return out;
  }
  for (const role of active) out[role] = out[role] / sum;
  return out;
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

function jaccard(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  const union = sa.size + sb.size - inter;
  if (union === 0) return 1;
  return inter / union;
}

/**
 * 语义分歧：角色建议文本两两 Jaccard 距离的加权平均。
 * 输入 contributions 为已校验的角色贡献数组。
 */
export function semanticDisagreement(contributions) {
  if (!Array.isArray(contributions) || contributions.length < 2) return 0;
  const toks = contributions.map((c) => tokenize(c.recommendation));
  let total = 0;
  let pairs = 0;
  for (let i = 0; i < toks.length; i += 1) {
    for (let j = i + 1; j < toks.length; j += 1) {
      total += 1 - jaccard(toks[i], toks[j]);
      pairs += 1;
    }
  }
  if (pairs === 0) return 0;
  return clamp01(total / pairs);
}

/**
 * 风险冲突：Safety 角色风险等级与其他角色风险等级的最大差，
 * 叠加 Safety 显式否决标记。
 */
export function riskConflict(contributions) {
  if (!Array.isArray(contributions) || contributions.length === 0) return 0;
  const safety = contributions.find((c) => c.role === 'safety');
  if (!safety) return 0;
  const safetyRisk = clamp01(safety.riskLevel);
  let maxGap = 0;
  for (const c of contributions) {
    if (c.role === 'safety') continue;
    const gap = Math.abs(safetyRisk - clamp01(c.riskLevel));
    if (gap > maxGap) maxGap = gap;
  }
  const vetoBoost = safety.veto ? 1 : 0;
  return clamp01(Math.max(maxGap, vetoBoost));
}

/**
 * 可实施性冲突：各角色 feasibility 与加权均值的最大偏离。
 */
export function implementationConflict(contributions) {
  if (!Array.isArray(contributions) || contributions.length === 0) return 0;
  let sum = 0;
  for (const c of contributions) sum += clamp01(c.feasibility);
  const mean = sum / contributions.length;
  let maxDev = 0;
  for (const c of contributions) {
    const dev = Math.abs(clamp01(c.feasibility) - mean);
    if (dev > maxDev) maxDev = dev;
  }
  return clamp01(maxDev * 2);
}

/**
 * 冲突严重度 S = α·D_semantic + β·R_risk + γ·I_implementation
 */
export function conflictSeverity(contributions, conflictWeights) {
  const w = isPlainObject(conflictWeights) ? conflictWeights : DEFAULT_CONFLICT_WEIGHTS;
  const alpha = isNonNegativeNumber(w.semantic) ? w.semantic : DEFAULT_CONFLICT_WEIGHTS.semantic;
  const beta = isNonNegativeNumber(w.risk) ? w.risk : DEFAULT_CONFLICT_WEIGHTS.risk;
  const gamma = isNonNegativeNumber(w.implementation) ? w.implementation : DEFAULT_CONFLICT_WEIGHTS.implementation;
  const d = semanticDisagreement(contributions);
  const r = riskConflict(contributions);
  const i = implementationConflict(contributions);
  return {
    semantic: d,
    risk: r,
    implementation: i,
    severity: clamp01(alpha * d + beta * r + gamma * i),
  };
}

/**
 * 校验单个角色贡献。非法输入抛错，不静默修补。
 */
export function validateContribution(c) {
  if (!isPlainObject(c)) throw new Error('contribution must be an object');
  if (!ROLES.includes(c.role)) throw new Error(`unknown role: ${String(c.role)}`);
  if (typeof c.recommendation !== 'string' || c.recommendation.trim() === '') {
    throw new Error(`role ${c.role} requires non-empty recommendation`);
  }
  if (typeof c.confidence !== 'number' || Number.isNaN(c.confidence) || c.confidence < 0 || c.confidence > 1) {
    throw new Error(`role ${c.role} confidence must be a number in [0,1]`);
  }
  return {
    role: c.role,
    recommendation: c.recommendation,
    confidence: c.confidence,
    riskLevel: clamp01(typeof c.riskLevel === 'number' ? c.riskLevel : 0),
    feasibility: clamp01(typeof c.feasibility === 'number' ? c.feasibility : 1),
    veto: c.veto === true,
    evidence: Array.isArray(c.evidence) ? c.evidence.map((item) => String(item)) : [],
  };
}

/**
 * 加权共识：D_final = Σ w_i · D_i · C_i，按角色权重与置信度归一化。
 * 返回每个角色的有效权重与合成得分，以及主导角色。
 *
 * `weights` 是计划声明的有效角色权重（已按启用角色归一化）；这里只对
 * 实际参与本轮的角色做有效权重归一，不重新分配计划权重。
 */
export function weightedConsensus(contributions, weights) {
  if (!Array.isArray(contributions) || contributions.length === 0) {
    throw new Error('weightedConsensus requires at least one contribution');
  }
  const w = isPlainObject(weights) ? weights : {};
  const rows = [];
  let denom = 0;
  for (const c of contributions) {
    const weight = isNonNegativeNumber(w[c.role]) ? w[c.role] : 0;
    const eff = weight * c.confidence;
    denom += eff;
    rows.push({ role: c.role, weight, confidence: c.confidence, effective: eff });
  }
  if (denom <= 0) {
    throw new Error('weightedConsensus: total effective weight is zero');
  }
  for (const r of rows) r.share = r.effective / denom;
  let lead = rows[0];
  for (const r of rows) if (r.share > lead.share) lead = r;
  return { rows, totalEffective: denom, leadRole: lead.role, leadShare: lead.share };
}

/**
 * 分层裁决：安全优先。
 * 1) Safety 否决且风险冲突高 → 采纳 Safety 建议并标记 safety-veto。
 * 2) 冲突严重度超阈值 → 在非 Safety 角色中按有效权重选主导，但若 Safety 风险等级高于主导角色则改由 Safety 主导。
 * 3) 否则按加权共识主导角色。
 */
export function resolveDecision(contributions, options) {
  const opts = isPlainObject(options) ? options : {};
  const weights = opts.weights;
  const conflictWeights = opts.conflictWeights;
  const threshold =
    typeof opts.conflictThreshold === 'number' && opts.conflictThreshold >= 0 && opts.conflictThreshold <= 1
      ? opts.conflictThreshold
      : DEFAULT_CONFLICT_THRESHOLD;
  const vetoThreshold =
    typeof opts.safetyVetoThreshold === 'number' && opts.safetyVetoThreshold > 0 && opts.safetyVetoThreshold <= 1
      ? opts.safetyVetoThreshold
      : DEFAULT_SAFETY_VETO_THRESHOLD;

  const validated = contributions.map(validateContribution);
  const consensus = weightedConsensus(validated, weights);
  const conflict = conflictSeverity(validated, conflictWeights);
  const safety = validated.find((c) => c.role === 'safety');

  const trace = [];
  let chosenRole = consensus.leadRole;
  let resolution = 'weighted-consensus';

  if (safety && safety.veto && conflict.risk >= vetoThreshold) {
    chosenRole = 'safety';
    resolution = 'safety-veto';
    trace.push({ step: 'safety-veto', detail: `risk=${conflict.risk.toFixed(3)} >= ${vetoThreshold}` });
  } else if (conflict.severity >= threshold) {
    resolution = 'hierarchical-conflict';
    trace.push({ step: 'conflict-detected', detail: `severity=${conflict.severity.toFixed(3)} >= ${threshold}` });
    const lead = validated.find((c) => c.role === chosenRole);
    if (safety && lead && safety.riskLevel > lead.riskLevel) {
      chosenRole = 'safety';
      trace.push({ step: 'safety-priority', detail: `safety risk ${safety.riskLevel} > lead risk ${lead.riskLevel}` });
    } else {
      trace.push({ step: 'lead-retained', detail: `lead=${chosenRole}` });
    }
  } else {
    trace.push({ step: 'no-conflict', detail: `severity=${conflict.severity.toFixed(3)} < ${threshold}` });
  }

  const chosen = validated.find((c) => c.role === chosenRole);
  return {
    decision: {
      role: chosen.role,
      recommendation: chosen.recommendation,
      confidence: chosen.confidence,
      evidence: chosen.evidence.slice(),
    },
    resolution,
    conflict,
    consensus,
    trace,
  };
}

/**
 * 根据反馈调整编排计划：启用/停用角色、调整权重、切换串行/并行。
 * feedback: { disableRoles?: string[], enableRoles?: string[], weightDeltas?: {role:number}, mode?: 'serial'|'parallel' }
 *
 * 权重语义：计划权重是启用角色的有效权重（恒和为 1）。停用角色后只用剩余
 * 启用角色重新归一；重新启用一个当前不在计划中的角色时回退到其默认权重，
 * 再与其余启用角色一起归一。
 */
export function evolvePlan(plan, feedback) {
  const base = isPlainObject(plan) ? plan : {};
  const fb = isPlainObject(feedback) ? feedback : {};
  const enabled = new Set(Array.isArray(base.enabledRoles) ? base.enabledRoles : ROLES);
  for (const role of enabled) {
    if (!ROLES.includes(role)) throw new Error(`unknown role in plan: ${String(role)}`);
  }
  const baseWeights = isPlainObject(base.weights) ? base.weights : {};
  const weights = {};
  for (const role of ROLES) {
    weights[role] = isNonNegativeNumber(baseWeights[role]) ? baseWeights[role] : DEFAULT_WEIGHTS[role];
  }
  const mode = base.mode === 'serial' || base.mode === 'parallel' ? base.mode : 'parallel';

  if (Array.isArray(fb.disableRoles)) {
    for (const role of fb.disableRoles) {
      if (!ROLES.includes(role)) throw new Error(`unknown role in disableRoles: ${String(role)}`);
      enabled.delete(role);
    }
  }
  if (Array.isArray(fb.enableRoles)) {
    for (const role of fb.enableRoles) {
      if (!ROLES.includes(role)) throw new Error(`unknown role in enableRoles: ${String(role)}`);
      enabled.add(role);
    }
  }
  if (isPlainObject(fb.weightDeltas)) {
    for (const [role, delta] of Object.entries(fb.weightDeltas)) {
      if (!ROLES.includes(role)) throw new Error(`unknown role in weightDeltas: ${role}`);
      if (typeof delta !== 'number' || !Number.isFinite(delta)) {
        throw new Error(`weight delta for ${role} must be a finite number`);
      }
      weights[role] = Math.max(0, weights[role] + delta);
    }
  }
  let nextMode = mode;
  if (fb.mode === 'serial' || fb.mode === 'parallel') nextMode = fb.mode;

  const enabledRoles = ROLES.filter((role) => enabled.has(role));
  if (enabledRoles.length === 0) throw new Error('evolvePlan: at least one role must remain enabled');
  return { enabledRoles, weights: normalizeWeights(weights, enabledRoles), mode: nextMode };
}

/**
 * 按计划生成执行顺序：serial 为逐角色顺序（固定角色顺序），parallel 为单批并发。
 */
export function executionBatches(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.enabledRoles) || plan.enabledRoles.length === 0) {
    throw new Error('executionBatches requires plan.enabledRoles');
  }
  for (const role of plan.enabledRoles) {
    if (!ROLES.includes(role)) throw new Error(`unknown role in plan: ${String(role)}`);
  }
  if (plan.mode === 'serial') return plan.enabledRoles.map((role) => [role]);
  return [plan.enabledRoles.slice()];
}

function planSnapshot(plan) {
  return {
    enabledRoles: plan.enabledRoles.slice(),
    weights: { ...plan.weights },
    mode: plan.mode,
  };
}

function createService(config) {
  const cfg = isPlainObject(config) ? config : {};
  const conflictWeights = isPlainObject(cfg.conflictWeights)
    ? { ...DEFAULT_CONFLICT_WEIGHTS, ...cfg.conflictWeights }
    : { ...DEFAULT_CONFLICT_WEIGHTS };
  const conflictThreshold = isNonNegativeNumber(cfg.conflictThreshold) ? cfg.conflictThreshold : DEFAULT_CONFLICT_THRESHOLD;
  const safetyVetoThreshold = isNonNegativeNumber(cfg.safetyVetoThreshold)
    ? cfg.safetyVetoThreshold
    : DEFAULT_SAFETY_VETO_THRESHOLD;

  let plan = evolvePlan(
    {
      enabledRoles: Array.isArray(cfg.enabledRoles) ? cfg.enabledRoles : ROLES,
      weights: isPlainObject(cfg.weights) ? cfg.weights : DEFAULT_WEIGHTS,
      mode: cfg.mode === 'serial' ? 'serial' : 'parallel',
    },
    {},
  );
  const history = [];

  return {
    roles: ROLES.slice(),
    getPlan() {
      return planSnapshot(plan);
    },
    batches() {
      return executionBatches(plan);
    },
    evolve(feedback) {
      plan = evolvePlan(plan, feedback);
      history.push({ at: Date.now(), kind: 'plan', feedback: { ...(isPlainObject(feedback) ? feedback : {}) }, plan: planSnapshot(plan) });
      return planSnapshot(plan);
    },
    decide(contributions) {
      const enabled = new Set(plan.enabledRoles);
      const filtered = (Array.isArray(contributions) ? contributions : []).filter(
        (c) => isPlainObject(c) && enabled.has(c.role),
      );
      if (filtered.length === 0) throw new Error('decide: no contributions from enabled roles');
      const result = resolveDecision(filtered, {
        weights: plan.weights,
        conflictWeights,
        conflictThreshold,
        safetyVetoThreshold,
      });
      history.push({
        at: Date.now(),
        kind: 'decision',
        decision: result.decision.role,
        resolution: result.resolution,
        severity: result.conflict.severity,
      });
      return result;
    },
    history() {
      return history.map((row) => (row.plan ? { ...row, plan: planSnapshot(row.plan) } : { ...row }));
    },
  };
}

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    contributions: {
      type: 'array',
      description:
        'One structured conclusion per MDT role: role, recommendation, confidence, riskLevel, feasibility, evidence, optional veto.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          role: { type: 'string', enum: ROLES.slice() },
          recommendation: { type: 'string' },
          confidence: { type: 'number' },
          riskLevel: { type: 'number' },
          feasibility: { type: 'number' },
          veto: { type: 'boolean' },
          evidence: { type: 'array', items: { type: 'string' } },
        },
        required: ['role', 'recommendation', 'confidence'],
      },
    },
    feedback: {
      type: 'object',
      additionalProperties: false,
      description: 'Optional orchestration feedback applied before this consensus round.',
      properties: {
        disableRoles: { type: 'array', items: { type: 'string', enum: ROLES.slice() } },
        enableRoles: { type: 'array', items: { type: 'string', enum: ROLES.slice() } },
        weightDeltas: { type: 'object', additionalProperties: true },
        mode: { type: 'string', enum: ['serial', 'parallel'] },
      },
    },
  },
  required: ['contributions'],
};

/**
 * 构造协调器工具定义：把服务暴露为模型可调用的真实宿主工具。
 */
export function createCoordinatorTool(service) {
  if (!service || typeof service.decide !== 'function') {
    throw new Error('createCoordinatorTool requires the evomdt service');
  }
  return {
    name: TOOL_NAME,
    description:
      'EvoMDT coordinator: run one multidisciplinary consensus round over diagnostic, treatment, safety and monitoring conclusions. ' +
      'Applies weighted consensus D=sum(w_i*D_i*C_i), conflict severity scoring and safety-first conflict resolution (safety veto), ' +
      'returns the chosen role/recommendation with an audit trace, and can apply weight/role/mode orchestration feedback.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args) {
      const feedback = isPlainObject(args) ? args.feedback : undefined;
      if (isPlainObject(feedback) && Object.keys(feedback).length > 0) service.evolve(feedback);
      const contributions = isPlainObject(args) ? args.contributions : undefined;
      if (!Array.isArray(contributions)) throw new Error('evomdt coordinator requires a contributions array');
      const result = service.decide(contributions);
      return {
        decision: result.decision,
        resolution: result.resolution,
        conflict: result.conflict,
        consensus: result.consensus,
        trace: result.trace,
        plan: service.getPlan(),
        batches: service.batches(),
      };
    },
  };
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new Error('evomdt-consensus-orchestration: ctx.provide is required');
  }
  const service = createService(config);
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createCoordinatorTool(service));
  }
  ctx.provide(SERVICE_NAME, service);
  return service;
}

export const __internals = {
  ROLES,
  DEFAULT_WEIGHTS,
  DEFAULT_CONFLICT_WEIGHTS,
  DEFAULT_CONFLICT_THRESHOLD,
  DEFAULT_SAFETY_VETO_THRESHOLD,
  TOOL_PARAMETERS,
  normalizeWeights,
  createService,
  randomUUID,
};