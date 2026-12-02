// LOCKED: false
// LOCKED: false
const PLUGIN_NAME = 'healthflow-orchestration';
const SERVICE_KEY = 'healthflowOrchestration';
const MEMORY_TYPES = ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'];
const OUTCOME_CLASSES = ['success', 'failed', 'recovered'];
const DEFAULT_WEIGHTS = { task: 0.2, dataset: 0.2, schema: 0.2, risk: 0.2, conf: 0.2 };
const DEFAULT_CONFIG = {
  maxAttempts: 3,
  successThreshold: 0.8,
  retrievalBudget: 6,
  perTypeBudget: 2,
  weights: DEFAULT_WEIGHTS,
};

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asStringArray(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const item of v) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

function clamp01(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function normalizeWeights(weights) {
  const base = isPlainObject(weights) ? weights : {};
  const merged = {};
  let sum = 0;
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const raw = base[key];
    const value = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_WEIGHTS[key];
    merged[key] = value;
    sum += value;
  }
  if (sum <= 0) return { ...DEFAULT_WEIGHTS };
  const out = {};
  for (const key of Object.keys(merged)) out[key] = merged[key] / sum;
  return out;
}

function normalizeConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  const maxAttempts = Number.isInteger(cfg.maxAttempts) && cfg.maxAttempts > 0 ? cfg.maxAttempts : DEFAULT_CONFIG.maxAttempts;
  const successThreshold =
    typeof cfg.successThreshold === 'number' && Number.isFinite(cfg.successThreshold)
      ? clamp01(cfg.successThreshold)
      : DEFAULT_CONFIG.successThreshold;
  const retrievalBudget =
    Number.isInteger(cfg.retrievalBudget) && cfg.retrievalBudget >= 0 ? cfg.retrievalBudget : DEFAULT_CONFIG.retrievalBudget;
  const perTypeBudget =
    Number.isInteger(cfg.perTypeBudget) && cfg.perTypeBudget >= 0 ? cfg.perTypeBudget : DEFAULT_CONFIG.perTypeBudget;
  return {
    maxAttempts,
    successThreshold,
    retrievalBudget,
    perTypeBudget,
    weights: normalizeWeights(cfg.weights),
  };
}

function overlapScore(a, b) {
  const left = new Set(asStringArray(a));
  const right = new Set(asStringArray(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const item of left) if (right.has(item)) shared += 1;
  return shared / Math.min(left.size, right.size);
}

function buildTaskContext(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('buildTaskContext requires a task descriptor object');
  }
  const taskFamily = typeof input.taskFamily === 'string' && input.taskFamily.length > 0 ? input.taskFamily : null;
  if (taskFamily === null) {
    throw new TypeError('buildTaskContext requires a non-empty taskFamily');
  }
  const datasetSignature =
    typeof input.datasetSignature === 'string' && input.datasetSignature.length > 0 ? input.datasetSignature : null;
  return {
    taskFamily,
    datasetSignature,
    schemaTags: asStringArray(input.schemaTags),
    riskTags: asStringArray(input.riskTags),
    failureModes: asStringArray(input.failureModes),
  };
}

function detectRisks(context) {
  if (!isPlainObject(context)) throw new TypeError('detectRisks requires a task context');
  const risks = [];
  const schema = asStringArray(context.schemaTags);
  const declared = asStringArray(context.riskTags);
  for (const tag of declared) risks.push({ tag, source: 'declared' });
  const hasTemporal = schema.some((t) => /time|date|timestamp/i.test(t));
  const hasPatient = schema.some((t) => /patient|subject|pid/i.test(t));
  const hasTarget = schema.some((t) => /target|label|outcome/i.test(t));
  if (hasTemporal && hasTarget && !declared.includes('target_leakage')) {
    risks.push({ tag: 'target_leakage', source: 'derived' });
  }
  if (hasPatient && !declared.includes('patient_level_split')) {
    risks.push({ tag: 'patient_level_split', source: 'derived' });
  }
  return risks;
}

function profileTask(input) {
  const context = buildTaskContext(input);
  const risks = detectRisks(context);
  const riskTags = [];
  for (const r of risks) if (!riskTags.includes(r.tag)) riskTags.push(r.tag);
  return { ...context, riskTags, detectedRisks: risks };
}

function memoryEligible(memory, context) {
  if (!isPlainObject(memory)) return false;
  const type = memory.type;
  if (!MEMORY_TYPES.includes(type)) return false;
  if (type === 'safeguard') return overlapScore(memory.riskTags, context.riskTags) > 0;
  if (type === 'dataset_anchor') {
    return typeof memory.datasetSignature === 'string' && memory.datasetSignature === context.datasetSignature;
  }
  if (type === 'workflow') {
    return typeof memory.taskFamily === 'string' && memory.taskFamily === context.taskFamily;
  }
  if (type === 'code_snippet') {
    return overlapScore(memory.schemaTags, context.schemaTags) > 0 || overlapScore(memory.riskTags, context.riskTags) > 0;
  }
  return false;
}

function scoreMemory(memory, context, weights) {
  const w = normalizeWeights(weights);
  const stask = typeof memory.taskFamily === 'string' && memory.taskFamily === context.taskFamily ? 1 : 0;
  const sdataset =
    typeof memory.datasetSignature === 'string' && memory.datasetSignature === context.datasetSignature ? 1 : 0;
  const sschema = overlapScore(memory.schemaTags, context.schemaTags);
  const srisk = overlapScore(memory.riskTags, context.riskTags);
  const sconf = clamp01(typeof memory.confidence === 'number' ? memory.confidence : 0);
  return w.task * stask + w.dataset * sdataset + w.schema * sschema + w.risk * srisk + w.conf * sconf;
}

function conflictKey(memory) {
  return [memory.type, memory.routingCategory ?? '', memory.applicabilityScope ?? ''].join('\u0000');
}

function retrieveMemories(memories, context, options) {
  if (!Array.isArray(memories)) throw new TypeError('retrieveMemories requires a memory array');
  if (!isPlainObject(context)) throw new TypeError('retrieveMemories requires a task context');
  const cfg = normalizeConfig(options);
  const scored = [];
  for (const memory of memories) {
    if (!memoryEligible(memory, context)) continue;
    scored.push({ memory, score: scoreMemory(memory, context, cfg.weights) });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.memory.id ?? '').localeCompare(String(b.memory.id ?? ''));
  });
  const winners = new Map();
  for (const entry of scored) {
    const key = conflictKey(entry.memory);
    if (!winners.has(key)) winners.set(key, entry);
  }
  const perType = new Map();
  const selected = [];
  for (const entry of scored) {
    if (selected.length >= cfg.retrievalBudget) break;
    const key = conflictKey(entry.memory);
    if (winners.get(key) !== entry) continue;
    const used = perType.get(entry.memory.type) ?? 0;
    if (used >= cfg.perTypeBudget) continue;
    perType.set(entry.memory.type, used + 1);
    selected.push({ id: entry.memory.id ?? null, type: entry.memory.type, score: entry.score, memory: entry.memory });
  }
  return selected;
}

function normalizeVerdict(verdict) {
  if (!isPlainObject(verdict)) throw new TypeError('evaluator verdict must be an object');
  const status = verdict.status;
  if (status !== 'success' && status !== 'needs_retry' && status !== 'stop') {
    throw new TypeError('evaluator verdict.status must be success, needs_retry or stop');
  }
  const score = clamp01(typeof verdict.score === 'number' ? verdict.score : 0);
  return {
    status,
    score,
    failureType: typeof verdict.failureType === 'string' ? verdict.failureType : null,
    violatedConstraints: asStringArray(verdict.violatedConstraints),
    repairInstructions: asStringArray(verdict.repairInstructions),
  };
}

function isAccepted(verdict, successThreshold) {
  const v = normalizeVerdict(verdict);
  return v.status === 'success' && v.score >= clamp01(successThreshold);
}

function shouldStop(verdict, attemptIndex, config) {
  const cfg = normalizeConfig(config);
  const v = normalizeVerdict(verdict);
  if (v.status === 'stop') return { stop: true, reason: 'evaluator-stop' };
  if (isAccepted(v, cfg.successThreshold)) return { stop: true, reason: 'accepted' };
  if (attemptIndex + 1 >= cfg.maxAttempts) return { stop: true, reason: 'attempt-budget-exhausted' };
  return { stop: false, reason: 'retry' };
}

function buildPlanRequest({ task, context, retrieved, previousFeedback, attemptIndex }) {
  if (!isPlainObject(task)) throw new TypeError('buildPlanRequest requires a task object');
  if (!isPlainObject(context)) throw new TypeError('buildPlanRequest requires a task context');
  const safeguards = (Array.isArray(retrieved) ? retrieved : [])
    .filter((r) => r && r.type === 'safeguard')
    .map((r) => r.id);
  return {
    attemptIndex: Number.isInteger(attemptIndex) ? attemptIndex : 0,
    task,
    context,
    retrieved: Array.isArray(retrieved) ? retrieved : [],
    constraints: safeguards,
    previousFeedback: previousFeedback ? normalizeVerdict(previousFeedback) : null,
  };
}

function outcomeClass(terminalVerdict, recovered) {
  const v = normalizeVerdict(terminalVerdict);
  if (v.status !== 'success') return 'failed';
  return recovered === true ? 'recovered' : 'success';
}

function permissibleMemoryTypes(outcome, recovered) {
  if (!OUTCOME_CLASSES.includes(outcome)) throw new TypeError('unknown outcome class: ' + String(outcome));
  if (outcome === 'success') return ['workflow', 'dataset_anchor', 'code_snippet'];
  if (outcome === 'failed') return ['safeguard'];
  return ['safeguard', 'workflow', 'code_snippet'];
}

function applyLifecycle(memories, updates) {
  if (!Array.isArray(memories)) throw new TypeError('applyLifecycle requires a memory array');
  const list = Array.isArray(updates) ? updates : [];
  const retire = new Set();
  const adjust = new Map();
  for (const u of list) {
    if (!isPlainObject(u) || typeof u.id !== 'string') continue;
    if (u.action === 'retire') retire.add(u.id);
    else if (u.action === 'strengthen' || u.action === 'weaken') adjust.set(u.id, u.action);
  }
  const kept = [];
  for (const memory of memories) {
    if (!isPlainObject(memory)) continue;
    if (retire.has(memory.id)) continue;
    const action = adjust.get(memory.id);
    if (action === 'strengthen') {
      kept.push({ ...memory, confidence: clamp01(clamp01(memory.confidence ?? 0) + 0.1) });
    } else if (action === 'weaken') {
      kept.push({ ...memory, confidence: clamp01(clamp01(memory.confidence ?? 0) - 0.1) });
    } else {
      kept.push({ ...memory });
    }
  }
  return kept;
}

function reflect({ trajectory, terminalVerdict, recovered, newMemories, updates }) {
  const outcome = outcomeClass(terminalVerdict, recovered);
  const allowed = permissibleMemoryTypes(outcome, Boolean(recovered));
  const incoming = Array.isArray(newMemories) ? newMemories : [];
  const accepted = [];
  const rejected = [];
  for (const memory of incoming) {
    if (isPlainObject(memory) && allowed.includes(memory.type)) accepted.push(memory);
    else rejected.push(memory);
  }
  return {
    outcome,
    allowedTypes: allowed,
    accepted,
    rejected,
    lifecycle: Array.isArray(updates) ? updates : [],
    trajectoryLength: Array.isArray(trajectory) ? trajectory.length : 0,
  };
}

function createOrchestrator(config) {
  const cfg = normalizeConfig(config);
  const state = {
    attempts: [],
    terminalVerdict: null,
    stopped: false,
    stopReason: null,
  };
  return {
    config: cfg,
    state,
    profileTask,
    retrieve: (memories, context) => retrieveMemories(memories, context, cfg),
    planRequest: (args) => buildPlanRequest(args),
    recordAttempt(attempt) {
      if (!isPlainObject(attempt)) throw new TypeError('recordAttempt requires an attempt object');
      const verdict = normalizeVerdict(attempt.verdict);
      state.attempts.push({ ...attempt, verdict });
      const decision = shouldStop(verdict, state.attempts.length - 1, cfg);
      if (decision.stop) {
        state.stopped = true;
        state.stopReason = decision.reason;
        state.terminalVerdict = verdict;
      }
      return decision;
    },
    reflect: (args) => reflect({ ...args, terminalVerdict: args && args.terminalVerdict ? args.terminalVerdict : state.terminalVerdict }),
    applyLifecycle: (memories, updates) => applyLifecycle(memories, updates),
    createOrchestrator: (override) => createOrchestrator(override),
  };
}

const TOOL_NAME = 'healthflow_orchestrate';

function createOrchestrationTool(service) {
  const memorySchema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      type: { type: 'string' },
      routingCategory: { type: 'string' },
      applicabilityScope: { type: 'string' },
      taskFamily: { type: 'string' },
      datasetSignature: { type: 'string' },
      schemaTags: { type: 'array', items: { type: 'string' } },
      riskTags: { type: 'array', items: { type: 'string' } },
      confidence: { type: 'number' },
    },
    required: ['id', 'type'],
    additionalProperties: true,
  };
  return {
    name: TOOL_NAME,
    description:
      'Profile a biomedical data-science task, retrieve only eligible orchestration memories, and build the next constrained plan. Use before acting on a data or modeling request, and pass prior evaluator feedback when retrying.',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'object',
          properties: {
            taskFamily: { type: 'string' },
            datasetSignature: { type: 'string' },
            schemaTags: { type: 'array', items: { type: 'string' } },
            riskTags: { type: 'array', items: { type: 'string' } },
            failureModes: { type: 'array', items: { type: 'string' } },
          },
          required: ['taskFamily'],
          additionalProperties: true,
        },
        memories: { type: 'array', items: memorySchema },
        previousFeedback: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['success', 'needs_retry', 'stop'] },
            score: { type: 'number' },
            failureType: { type: 'string' },
            violatedConstraints: { type: 'array', items: { type: 'string' } },
            repairInstructions: { type: 'array', items: { type: 'string' } },
          },
          required: ['status'],
          additionalProperties: true,
        },
        attemptIndex: { type: 'integer' },
      },
      required: ['task', 'memories'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      if (!isPlainObject(args)) throw new TypeError('healthflow_orchestrate requires an argument object');
      const profile = service.profileTask(args.task);
      const memories = Array.isArray(args.memories) ? args.memories : [];
      const retrieved = service.retrieve(memories, profile);
      const plan = service.planRequest({
        task: args.task,
        context: profile,
        retrieved,
        previousFeedback: args.previousFeedback,
        attemptIndex: args.attemptIndex,
      });
      return {
        taskFamily: profile.taskFamily,
        datasetSignature: profile.datasetSignature,
        riskTags: profile.riskTags,
        failureModes: profile.failureModes,
        selectedMemories: retrieved.map(({ id, type, score }) => ({ id, type, score })),
        plan: {
          constraints: plan.constraints,
          attemptIndex: plan.attemptIndex,
          previousFeedback: plan.previousFeedback
            ? {
                status: plan.previousFeedback.status,
                score: plan.previousFeedback.score,
                failureType: plan.previousFeedback.failureType,
                repairInstructions: plan.previousFeedback.repairInstructions,
              }
            : null,
        },
      };
    },
  };
}

function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply requires a DSH plugin context');
  if (typeof ctx.provide !== 'function') throw new TypeError('apply requires ctx.provide');
  const orchestrator = createOrchestrator(config);
  ctx.provide(SERVICE_KEY, orchestrator);
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createOrchestrationTool(orchestrator));
  }
  return orchestrator;
}

export const name = PLUGIN_NAME;
export const inject = ['tools'];
export { apply };
export {
  SERVICE_KEY,
  MEMORY_TYPES,
  DEFAULT_CONFIG,
  normalizeConfig,
  buildTaskContext,
  detectRisks,
  profileTask,
  memoryEligible,
  scoreMemory,
  retrieveMemories,
  normalizeVerdict,
  isAccepted,
  shouldStop,
  buildPlanRequest,
  outcomeClass,
  permissibleMemoryTypes,
  applyLifecycle,
  reflect,
  createOrchestrator,
};
