// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'copilotj-leader-orchestrator';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'copilotjLeader';
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_MAX_STEPS = 24;
const VALID_ROLES = ['kernel', 'research', 'enhancement', 'general'];
const VALID_ROLE_SET = new Set(VALID_ROLES);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) throw new TypeError('tags must be an array of strings');
  const out = [];
  for (const t of tags) {
    if (typeof t !== 'string' || t.trim() === '') {
      throw new TypeError('each tag must be a non-empty string');
    }
    out.push(t.trim().toLowerCase());
  }
  return out;
}

function normalizeIds(ids, field) {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids)) throw new TypeError(`${field} must be an array of step ids`);
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string' || id.trim() === '') throw new TypeError(`each ${field} entry must be a non-empty string`);
    out.push(id.trim());
  }
  return out;
}

function normalizeStep(step, index) {
  if (!isPlainObject(step)) throw new TypeError(`step[${index}] must be an object`);
  const id = typeof step.id === 'string' && step.id.trim() !== '' ? step.id.trim() : `step-${index}`;
  const role = typeof step.role === 'string' ? step.role.trim().toLowerCase() : 'general';
  if (!VALID_ROLE_SET.has(role)) throw new TypeError(`step[${index}].role must be one of ${VALID_ROLES.join(', ')}`);
  const tags = normalizeTags(step.tags);
  const requires = normalizeIds(step.requires, 'requires');
  const maxAttempts = step.maxAttempts === undefined ? null : step.maxAttempts;
  if (maxAttempts !== null && (!Number.isInteger(maxAttempts) || maxAttempts < 1)) {
    throw new TypeError(`step[${index}].maxAttempts must be a positive integer`);
  }
  return { id, role, tags, requires, maxAttempts, payload: step.payload === undefined ? null : step.payload };
}

function normalizePlan(plan) {
  if (!isPlainObject(plan)) throw new TypeError('plan must be an object');
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    throw new TypeError('plan.steps must be a non-empty array');
  }
  const steps = plan.steps.map(normalizeStep);
  const seen = new Set();
  for (const s of steps) {
    if (seen.has(s.id)) throw new TypeError(`duplicate step id: ${s.id}`);
    seen.add(s.id);
  }
  for (const s of steps) {
    for (const dep of s.requires) {
      if (!seen.has(dep)) throw new TypeError(`step ${s.id} requires unknown step ${dep}`);
    }
  }
  return { steps };
}

function topoOrder(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const state = new Map();
  const order = [];
  const visit = (id, stack) => {
    const st = state.get(id);
    if (st === 'done') return;
    if (st === 'visiting') throw new Error(`cyclic dependency detected: ${[...stack, id].join(' -> ')}`);
    state.set(id, 'visiting');
    const step = byId.get(id);
    for (const dep of step.requires) visit(dep, [...stack, id]);
    state.set(id, 'done');
    order.push(step);
  };
  for (const s of steps) visit(s.id, []);
  return order;
}

function scoreHandler(handler, step) {
  let score = 0;
  if (handler.role === step.role) score += 10;
  for (const tag of step.tags) {
    if (handler.tags.includes(tag)) score += 3;
  }
  return score;
}

function selectHandler(handlers, step) {
  let best = null;
  let bestScore = -1;
  for (const h of handlers) {
    const s = scoreHandler(h, step);
    if (s > bestScore) {
      best = h;
      bestScore = s;
    }
  }
  if (!best || bestScore <= 0) return null;
  return best;
}

function validateResult(result) {
  if (!isPlainObject(result)) return { ok: false, reason: 'handler result must be an object' };
  if (result.ok === false) return { ok: false, reason: typeof result.reason === 'string' ? result.reason : 'handler reported failure' };
  if (result.ok !== true) return { ok: false, reason: 'handler result must set ok: true|false' };
  return { ok: true, reason: null };
}

function summarizeReport(report) {
  const lines = [];
  lines.push(`plan ${report.planId} status=${report.status}`);
  for (const s of report.steps) {
    lines.push(`- ${s.id} role=${s.role} handler=${s.handlerId ?? 'none'} attempts=${s.attempts} status=${s.status}`);
  }
  return lines.join('\n');
}

function createOrchestrator(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const maxSteps = config.maxSteps === undefined ? DEFAULT_MAX_STEPS : config.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new TypeError('config.maxSteps must be a positive integer');
  const defaultMaxAttempts = config.maxAttempts === undefined ? DEFAULT_MAX_ATTEMPTS : config.maxAttempts;
  if (!Number.isInteger(defaultMaxAttempts) || defaultMaxAttempts < 1) {
    throw new TypeError('config.maxAttempts must be a positive integer');
  }

  const handlers = new Map();
  const runs = new Map();
  let lastReport = null;

  function registerHandler(spec) {
    if (!isPlainObject(spec)) throw new TypeError('handler spec must be an object');
    const id = spec.id;
    if (typeof id !== 'string' || id.trim() === '') throw new TypeError('handler.id must be a non-empty string');
    const role = typeof spec.role === 'string' ? spec.role.trim().toLowerCase() : 'general';
    if (!VALID_ROLE_SET.has(role)) throw new TypeError(`handler.role must be one of ${VALID_ROLES.join(', ')}`);
    if (typeof spec.run !== 'function') throw new TypeError('handler.run must be a function');
    const tags = normalizeTags(spec.tags);
    const entry = { id: id.trim(), role, tags, run: spec.run };
    handlers.set(entry.id, entry);
    return entry.id;
  }

  function unregisterHandler(id) {
    return handlers.delete(id);
  }

  function listHandlers() {
    return [...handlers.values()].map((h) => ({ id: h.id, role: h.role, tags: [...h.tags] }));
  }

  async function executePlan(plan, options = {}) {
    const normalized = normalizePlan(plan);
    if (normalized.steps.length > maxSteps) {
      throw new Error(`plan has ${normalized.steps.length} steps, exceeding maxSteps=${maxSteps}`);
    }
    const ordered = topoOrder(normalized.steps);
    const planId = typeof options.planId === 'string' && options.planId.trim() !== '' ? options.planId.trim() : randomUUID();
    const report = { planId, status: 'running', steps: [], startedAt: Date.now(), finishedAt: null };
    runs.set(planId, report);
    const outputs = new Map();

    for (const step of ordered) {
      const record = { id: step.id, role: step.role, handlerId: null, attempts: 0, status: 'pending', error: null };
      report.steps.push(record);
      const handler = selectHandler([...handlers.values()], step);
      if (!handler) {
        record.status = 'unrouted';
        record.error = `no handler matched role=${step.role} tags=[${step.tags.join(',')}]`;
        report.status = 'failed';
        break;
      }
      record.handlerId = handler.id;
      const limit = step.maxAttempts === null ? defaultMaxAttempts : step.maxAttempts;
      let lastError = null;
      let succeeded = false;
      for (let attempt = 1; attempt <= limit; attempt += 1) {
        record.attempts = attempt;
        try {
          const deps = {};
          for (const dep of step.requires) deps[dep] = outputs.get(dep);
          const result = await handler.run({ step, deps, attempt, planId });
          const verdict = validateResult(result);
          if (verdict.ok) {
            outputs.set(step.id, result.value === undefined ? null : result.value);
            record.status = 'succeeded';
            succeeded = true;
            break;
          }
          lastError = verdict.reason;
        } catch (err) {
          lastError = err && err.message ? err.message : String(err);
        }
      }
      if (!succeeded) {
        record.status = 'failed';
        record.error = lastError;
        report.status = 'failed';
        break;
      }
    }

    if (report.status === 'running') report.status = 'succeeded';
    report.finishedAt = Date.now();
    const result = {
      planId,
      status: report.status,
      steps: report.steps.map((s) => ({ ...s })),
      outputs: Object.fromEntries(outputs),
    };
    lastReport = result;
    return { ...result, steps: result.steps.map((s) => ({ ...s })), outputs: { ...result.outputs } };
  }

  function getRun(planId) {
    const r = runs.get(planId);
    return r ? { ...r, steps: r.steps.map((s) => ({ ...s })) } : null;
  }

  function getLastReport() {
    return lastReport ? { ...lastReport, steps: lastReport.steps.map((s) => ({ ...s })), outputs: { ...lastReport.outputs } } : null;
  }

  function describeState() {
    const lines = [];
    const hs = listHandlers();
    if (hs.length === 0) {
      lines.push('Leader orchestration: no specialist handlers registered yet.');
    } else {
      lines.push('Leader orchestration: registered specialist handlers (route each subtask by role and capability tags):');
      for (const h of hs) lines.push(`- handler ${h.id} role=${h.role} tags=[${h.tags.join(',')}]`);
    }
    if (lastReport) {
      lines.push(`Active/latest plan ${lastReport.planId} status=${lastReport.status}`);
      for (const s of lastReport.steps) {
        lines.push(`- step ${s.id} role=${s.role} handler=${s.handlerId ?? 'none'} attempts=${s.attempts} status=${s.status}`);
      }
    } else {
      lines.push('No orchestration plan has executed in this session yet; call the leader orchestration tool with a plan when specialist dispatch is required.');
    }
    return lines.join('\n');
  }

  return { registerHandler, unregisterHandler, listHandlers, executePlan, getRun, getLastReport, describeState };
}

function stepItemSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      id: { type: 'string', description: 'Unique step id within the plan.' },
      role: { type: 'string', enum: [...VALID_ROLES], description: 'Specialist role expected to handle the step.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Capability tags used to route the step.' },
      requires: { type: 'array', items: { type: 'string' }, description: 'Step ids that must succeed before this step runs.' },
      maxAttempts: { type: 'integer', description: 'Per-step validation-gate retry budget (defaults to the service budget).' },
    },
  };
}

function planSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      steps: { type: 'array', items: stepItemSchema(), description: 'Plan steps; execution is ordered by their requires graph.' },
    },
    required: ['steps'],
  };
}

function createOrchestrationTool(orchestrator) {
  const parameters = {
    type: 'object',
    additionalProperties: false,
    properties: {
      planId: { type: 'string', description: 'Caller-supplied plan identity used in the run report.' },
      plan: planSchema(),
      steps: { type: 'array', items: stepItemSchema(), description: 'Alternative shorthand for plan.steps.' },
    },
    required: [],
  };

  return {
    name: 'copilotj_leader_orchestrate',
    description:
      'Run a CopilotJ-style leader orchestration plan: dispatch each step to a registered specialist handler by role and capability tags, execute in dependency order, retry a step when its validation gate fails up to maxAttempts, stop dependent steps after a failure, and return the structured run report.',
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) throw new Error('copilotj_leader_orchestrate aborted');
      const input = isPlainObject(args) ? args : {};
      const plan = isPlainObject(input.plan) ? input.plan : isPlainObject(input.steps) ? { steps: input.steps } : Array.isArray(input.steps) ? { steps: input.steps } : null;
      if (!plan) throw new TypeError('copilotj_leader_orchestrate requires plan.steps or steps');
      const report = await orchestrator.executePlan(plan, { planId: input.planId });
      if (exec && exec.signal && exec.signal.aborted) throw new Error('copilotj_leader_orchestrate aborted');
      return report;
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const orchestrator = createOrchestrator(config);
  const serviceName = `${PREFIX}Orchestrator`;
  if (typeof ctx.provide === 'function') ctx.provide(serviceName, orchestrator);

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createOrchestrationTool(orchestrator));
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}-plan`,
      order: 40,
      text: () => orchestrator.describeState(),
    });
  }

  return orchestrator;
}

export const __internal = {
  createOrchestrator,
  normalizePlan,
  topoOrder,
  selectHandler,
  validateResult,
  scoreHandler,
  createOrchestrationTool,
};