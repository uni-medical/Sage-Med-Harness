// LOCKED: false
// LOCKED: false
const NAME = 'autodna-orchestrator';
const PREFIX = 'autodnaOrchestrator';

export const name = NAME;
export const inject = ['systemPrompt'];

// ---------- 纯逻辑 ----------

const DEFAULT_LIMITS = {
  maxIterations: 5,
  maxSteps: 64,
  maxElapsedMs: null,
};

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertGoal(goal) {
  if (!goal || typeof goal !== 'object') {
    throw new TypeError('goal must be an object');
  }
  if (!isNonEmptyString(goal.text)) {
    throw new TypeError('goal.text must be a non-empty string');
  }
}

function normalizeObjectives(objectives) {
  if (objectives === undefined || objectives === null) return [];
  if (!Array.isArray(objectives)) {
    throw new TypeError('objectives must be an array');
  }
  return objectives.map((o, i) => {
    if (!o || typeof o !== 'object') {
      throw new TypeError(`objectives[${i}] must be an object`);
    }
    if (!isNonEmptyString(o.metric)) {
      throw new TypeError(`objectives[${i}].metric must be a non-empty string`);
    }
    const dir = o.direction === undefined ? 'max' : o.direction;
    if (dir !== 'max' && dir !== 'min') {
      throw new TypeError(`objectives[${i}].direction must be 'max' or 'min'`);
    }
    const target = o.target === undefined ? null : o.target;
    if (target !== null && typeof target !== 'number') {
      throw new TypeError(`objectives[${i}].target must be a number or null`);
    }
    const priority = o.priority === undefined ? i : o.priority;
    if (typeof priority !== 'number' || !Number.isFinite(priority)) {
      throw new TypeError(`objectives[${i}].priority must be a finite number`);
    }
    return { metric: o.metric, direction: dir, target, priority };
  });
}

// 由目标文本与目标指标生成候选步骤序列。
// 步骤类型固定为流水线阶段，不依赖模型。
export function planSteps(goal, options = {}) {
  assertGoal(goal);
  const objectives = normalizeObjectives(options.objectives);
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  if (!Number.isInteger(limits.maxIterations) || limits.maxIterations < 1) {
    throw new TypeError('limits.maxIterations must be a positive integer');
  }
  if (!Number.isInteger(limits.maxSteps) || limits.maxSteps < 1) {
    throw new TypeError('limits.maxSteps must be a positive integer');
  }
  const text = goal.text.trim();
  const steps = [];
  let idx = 0;
  const push = (kind, detail) => {
    if (steps.length >= limits.maxSteps) return;
    steps.push({ id: `s${idx++}`, kind, detail });
  };
  push('plan', { goal: text, objectives: objectives.map((o) => o.metric) });
  push('retrieve', { query: text });
  push('checkResources', { required: Array.isArray(options.requiredResources) ? [...options.requiredResources] : [] });
  push('generateCode', { target: 'atomic-services' });
  push('execute', { mode: 'scheduled' });
  push('validate', { objectives: objectives.map((o) => o.metric) });
  return {
    goal: text,
    objectives,
    limits,
    steps,
    iteration: 0,
  };
}

// 用检索证据与资源库存过滤候选。
// evidence: [{ id, supports: [stepKind], confidence }]
// inventory: { [resourceName]: count }
export function screenCandidates(plan, { evidence = [], inventory = {} } = {}) {
  if (!plan || !Array.isArray(plan.steps)) {
    throw new TypeError('plan.steps must be an array');
  }
  if (!Array.isArray(evidence)) {
    throw new TypeError('evidence must be an array');
  }
  if (!inventory || typeof inventory !== 'object') {
    throw new TypeError('inventory must be an object');
  }
  const supportedKinds = new Set();
  for (const e of evidence) {
    if (!e || typeof e !== 'object') continue;
    if (!Array.isArray(e.supports)) continue;
    const conf = typeof e.confidence === 'number' ? e.confidence : 1;
    if (conf <= 0) continue;
    for (const k of e.supports) supportedKinds.add(k);
  }
  const kept = [];
  const rejected = [];
  for (const step of plan.steps) {
    if (step.kind === 'checkResources') {
      const required = Array.isArray(step.detail?.required) ? step.detail.required : [];
      const missing = required.filter((r) => {
        const n = inventory[r];
        return !(typeof n === 'number' && n > 0);
      });
      if (missing.length > 0) {
        rejected.push({ stepId: step.id, reason: 'missing-resources', missing });
        continue;
      }
    }
    if (step.kind === 'retrieve' && evidence.length === 0) {
      // 无证据时保留步骤但标记降级，不静默丢弃
      kept.push({ ...step, degraded: true });
      continue;
    }
    kept.push(step);
  }
  return { kept, rejected, supportedKinds: [...supportedKinds] };
}

// 把抽象步骤编译为原子服务调用序列。
// services: { [kind]: { service: string, requires?: string[] } }
export function compileSteps(plan, { services = {} } = {}) {
  if (!plan || !Array.isArray(plan.steps)) {
    throw new TypeError('plan.steps must be an array');
  }
  if (!services || typeof services !== 'object') {
    throw new TypeError('services must be an object');
  }
  const calls = [];
  const errors = [];
  for (const step of plan.steps) {
    const svc = services[step.kind];
    if (!svc) {
      errors.push({ stepId: step.id, kind: step.kind, reason: 'no-service-mapping' });
      continue;
    }
    if (!isNonEmptyString(svc.service)) {
      errors.push({ stepId: step.id, kind: step.kind, reason: 'invalid-service-name' });
      continue;
    }
    calls.push({
      stepId: step.id,
      kind: step.kind,
      service: svc.service,
      args: step.detail ?? {},
    });
  }
  return { calls, errors };
}

function normalizeCapacity(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = Math.floor(value);
    return n >= 1 ? n : 1;
  }
  return 1;
}

function normalizeEquivalent(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (isNonEmptyString(entry) && !out.includes(entry)) out.push(entry);
  }
  return out;
}

function earliestFree(slot) {
  return Math.min(...slot.busyUntil);
}

// 贪心时间片调度：按顺序为每个调用分配资源与起止时间。
// 竞争时优先改派到空闲的功能等价仪器（论文 Fig.4b：heater 被占用 → thermal cycler）；
// 没有等价仪器可用时才排队。
// resources: { [name]: { capacity: number, equivalent?: string[] } }
// durations: { [kind]: number } 毫秒
export function scheduleExecution(calls, { resources = {}, durations = {} } = {}) {
  if (!Array.isArray(calls)) {
    throw new TypeError('calls must be an array');
  }
  if (!resources || typeof resources !== 'object') {
    throw new TypeError('resources must be an object');
  }
  const usage = new Map();
  for (const [k, v] of Object.entries(resources)) {
    const capacity = normalizeCapacity(v?.capacity);
    usage.set(k, {
      capacity,
      busyUntil: new Array(capacity).fill(0),
      equivalent: normalizeEquivalent(v?.equivalent),
    });
  }
  const schedule = [];
  const conflicts = [];
  const substitutions = [];
  let clock = 0;
  for (const call of calls) {
    const need = Array.isArray(call?.args?.required) ? call.args.required : [];
    const rawDur = durations[call?.kind];
    const dur = typeof rawDur === 'number' && rawDur >= 0 ? rawDur : 0;
    let start = 0;
    const assigned = [];
    const assignedNames = new Set();
    for (const required of need) {
      const primary = usage.get(required);
      if (!primary) {
        conflicts.push({ stepId: call.stepId, resource: required, reason: 'unknown-resource' });
        continue;
      }
      let chosenName = required;
      let chosenSlot = primary;
      let chosenFree = earliestFree(primary);
      for (const altName of primary.equivalent) {
        const alt = usage.get(altName);
        if (!alt) continue;
        const altFree = earliestFree(alt);
        if (altFree < chosenFree) {
          chosenName = altName;
          chosenSlot = alt;
          chosenFree = altFree;
        }
      }
      if (chosenName !== required) {
        substitutions.push({
          stepId: call.stepId,
          from: required,
          to: chosenName,
          reason: 'functional-equivalent',
          start: chosenFree,
        });
      }
      start = Math.max(start, chosenFree);
      if (!assignedNames.has(chosenName)) {
        assignedNames.add(chosenName);
        assigned.push({ name: chosenName, slot: chosenSlot });
      }
    }
    for (const { slot } of assigned) {
      const i = slot.busyUntil.indexOf(earliestFree(slot));
      slot.busyUntil[i] = start + dur;
    }
    schedule.push({
      stepId: call.stepId,
      kind: call.kind,
      start,
      end: start + dur,
      resources: assigned.map((a) => a.name),
    });
    clock = Math.max(clock, start + dur);
  }
  return { schedule, conflicts, substitutions, makespan: clock };
}

// 依据目标判定是否继续优化。
// results: { [metric]: number }
export function evaluateOutcome(plan, results) {
  if (!plan || !Array.isArray(plan.objectives)) {
    throw new TypeError('plan.objectives must be an array');
  }
  if (!results || typeof results !== 'object') {
    throw new TypeError('results must be an object');
  }
  const sorted = [...plan.objectives].sort((a, b) => a.priority - b.priority);
  const unmet = [];
  for (const o of sorted) {
    const v = results[o.metric];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      unmet.push({ metric: o.metric, reason: 'missing-result' });
      continue;
    }
    if (o.target === null) continue;
    const ok = o.direction === 'max' ? v >= o.target : v <= o.target;
    if (!ok) unmet.push({ metric: o.metric, value: v, target: o.target, direction: o.direction });
  }
  const iteration = typeof plan.iteration === 'number' ? plan.iteration : 0;
  const maxIter = plan.limits?.maxIterations ?? DEFAULT_LIMITS.maxIterations;
  const exhausted = iteration >= maxIter;
  const decision = unmet.length === 0 ? 'satisfied' : exhausted ? 'stop-budget' : 'continue';
  return { decision, unmet, iteration, maxIterations: maxIter };
}

// 依据未达标指标生成改进假设（维度来自论文中出现的可调因素）。
const HYPOTHESIS_DIMENSIONS = [
  { metric: 'yield', dimension: 'reagent-concentration', rationale: 'increase enzyme and terminator concentration' },
  { metric: 'yield', dimension: 'surface-activity', rationale: 'add surfactant to reduce bead aggregation' },
  { metric: 'yield', dimension: 'buffer-choice', rationale: 'switch washing buffer' },
  { metric: 'time', dimension: 'incubation-time', rationale: 'reduce incubation time' },
  { metric: 'cost', dimension: 'reagent-volume', rationale: 'reduce reagent volume' },
];

export function proposeHypotheses(unmet) {
  if (!Array.isArray(unmet)) {
    throw new TypeError('unmet must be an array');
  }
  const out = [];
  for (const u of unmet) {
    if (!u || typeof u !== 'object' || !isNonEmptyString(u.metric)) continue;
    const matches = HYPOTHESIS_DIMENSIONS.filter((h) => h.metric === u.metric);
    if (matches.length === 0) {
      out.push({ metric: u.metric, dimension: 'unspecified', rationale: 'no known dimension; requires literature retrieval' });
      continue;
    }
    for (const m of matches) {
      out.push({ metric: u.metric, dimension: m.dimension, rationale: m.rationale });
    }
  }
  return out;
}

// ---------- 插件 ----------

export function apply(ctx, config = {}) {
  const state = {
    plan: null,
    lastEvaluation: null,
    lastSchedule: null,
  };

  const service = {
    plan(goal, options) {
      state.plan = planSteps(goal, options);
      state.lastEvaluation = null;
      return state.plan;
    },
    screen(evidence, inventory) {
      if (!state.plan) throw new Error('no plan; call plan() first');
      return screenCandidates(state.plan, { evidence, inventory });
    },
    compile(services) {
      if (!state.plan) throw new Error('no plan; call compile() requires plan');
      return compileSteps(state.plan, { services });
    },
    // 兼容两种调用：schedule(calls, { resources, durations }) 与
    // schedule(calls, resourcesMap, durationsMap)。第二参数是选项对象时取其 resources。
    schedule(calls, options = {}, durations) {
      const opts = options && typeof options === 'object' ? options : {};
      const resources = opts.resources && typeof opts.resources === 'object' ? opts.resources : opts;
      const durationsMap = durations ?? opts.durations ?? {};
      state.lastSchedule = scheduleExecution(calls, { resources, durations: durationsMap });
      return state.lastSchedule;
    },
    evaluate(results) {
      if (!state.plan) throw new Error('no plan; call evaluate() requires plan');
      state.lastEvaluation = evaluateOutcome(state.plan, results);
      return state.lastEvaluation;
    },
    // 推进闭环到下一轮迭代：验收反馈后才能重新规划/评估。
    advance(feedback) {
      if (!state.plan) throw new Error('no plan; call advance() requires plan');
      const next = (typeof state.plan.iteration === 'number' ? state.plan.iteration : 0) + 1;
      state.plan = { ...state.plan, iteration: next };
      if (feedback !== undefined) {
        state.plan.feedback = [...(Array.isArray(state.plan.feedback) ? state.plan.feedback : []), feedback];
      }
      return state.plan;
    },
    hypotheses() {
      if (!state.lastEvaluation) return [];
      return proposeHypotheses(state.lastEvaluation.unmet);
    },
    snapshot() {
      return {
        plan: state.plan,
        evaluation: state.lastEvaluation,
        schedule: state.lastSchedule,
      };
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}State`,
      order: 50,
      text: () => {
        const snap = service.snapshot();
        if (!snap.plan) return 'No orchestration plan is active.';
        const lines = [
          `Orchestration goal: ${snap.plan.goal}`,
          `Iteration: ${snap.plan.iteration}/${snap.plan.limits.maxIterations}`,
          `Steps: ${snap.plan.steps.map((s) => s.kind).join(' -> ')}`,
        ];
        if (snap.plan.feedback && snap.plan.feedback.length > 0) {
          lines.push(`Feedback: ${snap.plan.feedback.length} observation(s) carried into this iteration`);
        }
        if (snap.lastSchedule) {
          lines.push(`Last schedule makespan: ${snap.lastSchedule.makespan} ms`);
          if (snap.lastSchedule.substitutions && snap.lastSchedule.substitutions.length > 0) {
            lines.push(`Instrument reroutes: ${snap.lastSchedule.substitutions.map((s) => `${s.from}->${s.to}`).join(', ')}`);
          }
        }
        if (snap.evaluation) {
          lines.push(`Last decision: ${snap.evaluation.decision}`);
          if (snap.evaluation.unmet.length > 0) {
            lines.push(`Unmet: ${snap.evaluation.unmet.map((u) => u.metric).join(', ')}`);
          }
        }
        return lines.join('\n');
      },
    });
  }

  return service;
}