// LOCKED: false
// LOCKED: false
/**
 * PlanningCopilot orchestration extension.
 *
 * The entry exposes the paper's bounded evaluate -> supervise -> plan -> execute
 * loop as an orchestration extension only:
 *
 * 1. The evaluator turns a structured metric readout into a deterministic
 *    pass/fail report against explicit constraints.
 * 2. The supervisor recomputes that report and rejects a caller-supplied report
 *    whose items, statuses, values, or aggregate verdict disagree with the live
 *    metrics, before any action is released.
 * 3. The planner picks exactly one action from a caller-supplied restricted
 *    registry, targeting the highest-severity unmet goal with an incremental
 *    step fraction that is clamped by configuration.
 * 4. The executor dispatches that action through the host tool the action names
 *    (`planningcopilot.run`), or through the caller's PlanAct callbacks
 *    (`planningcopilot.orchestrator.run`), and the metrics are re-read after
 *    every action so the next round observes the measured effect.
 *
 * The extension never installs an Agent factory, never replaces the agent loop,
 * and never invents an action outside the registry: an uncovered worst goal is
 * reported as `stalled` with zero executions.
 */
import { randomUUID } from 'node:crypto';

export const name = 'planningcopilot-orchestrator';
export const inject = ['systemPrompt', 'tools'];

/** Service key used by callers to reach the loop state and the run entry point. */
export const SERVICE = 'planningcopilot.orchestrator';
/** System-prompt context that makes the live loop state visible to the model. */
export const CONTEXT_NAME = 'planningcopilot.orchestrator.state';
/** Model-visible tool that drives the loop and dispatches the chosen action. */
export const TOOL_NAME = 'planningcopilot.run';
export const DEFAULT_MAX_ITERATIONS = 20;
export const DEFAULT_MAX_STEP_FRACTION = 0.25;
/** Hard cap on iterations a single tool call may request. */
export const MAX_TOOL_ITERATIONS = 100;

const METRIC_READOUT_ERROR = 'the dispatched host tool did not return a JSON metric readout';
const MAX_RECORDED_OUTPUT = 4000;

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeConstraint(c) {
  if (!c || typeof c !== 'object') throw new TypeError('constraint must be an object');
  const { id, metric, direction, limit } = c;
  if (typeof id !== 'string' || id.length === 0) throw new TypeError('constraint.id must be a non-empty string');
  if (typeof metric !== 'string' || metric.length === 0) throw new TypeError('constraint.metric must be a non-empty string');
  if (direction !== 'max' && direction !== 'min') throw new TypeError('constraint.direction must be "max" or "min"');
  if (typeof limit !== 'number' || !Number.isFinite(limit)) throw new TypeError('constraint.limit must be a finite number');
  return { id, metric, direction, limit };
}

export function normalizeConstraints(list) {
  if (!Array.isArray(list) || list.length === 0) throw new TypeError('constraints must be a non-empty array');
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const c = normalizeConstraint(raw);
    if (seen.has(c.id)) throw new TypeError(`duplicate constraint id: ${c.id}`);
    seen.add(c.id);
    out.push(c);
  }
  return out;
}

export function normalizeMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) throw new TypeError('metrics must be a plain object');
  const out = {};
  for (const [k, v] of Object.entries(metrics)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`metric ${k} must be a finite number`);
    out[k] = v;
  }
  return out;
}

/**
 * Validate a restricted action registry. Actions may bind a host tool
 * (`tool` + `arguments`); bindings are optional so a caller can supply its own
 * PlanAct executor through `service.run`.
 */
export function normalizeActions(actions, label = 'actions') {
  if (!Array.isArray(actions) || actions.length === 0) throw new TypeError(`${label} must be a non-empty array`);
  const seen = new Set();
  const out = [];
  for (const raw of actions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`${label} entries must be plain objects`);
    const id = raw.id;
    if (typeof id !== 'string' || id.length === 0) throw new TypeError(`${label}.id must be a non-empty string`);
    if (seen.has(id)) throw new TypeError(`duplicate ${label} id: ${id}`);
    seen.add(id);
    const targets = raw.targets;
    if (!Array.isArray(targets) || targets.length === 0) throw new TypeError(`${label} ${id} must list at least one constraint target`);
    for (const target of targets) {
      if (typeof target !== 'string' || target.length === 0) throw new TypeError(`${label} ${id} targets must be non-empty strings`);
    }
    const action = { id, targets: targets.slice() };
    if (raw.tool !== undefined) {
      if (typeof raw.tool !== 'string' || raw.tool.length === 0) throw new TypeError(`${label} ${id} tool must be a non-empty string`);
      action.tool = raw.tool;
    }
    if (raw.arguments !== undefined) {
      if (!raw.arguments || typeof raw.arguments !== 'object' || Array.isArray(raw.arguments)) {
        throw new TypeError(`${label} ${id} arguments must be a plain object`);
      }
      action.arguments = raw.arguments;
    }
    out.push(action);
  }
  return out;
}

function marginOf(constraint, value) {
  return constraint.direction === 'max' ? constraint.limit - value : value - constraint.limit;
}

function relativeSeverity(constraint, value) {
  const denom = Math.abs(constraint.limit) > 0 ? Math.abs(constraint.limit) : 1;
  const m = marginOf(constraint, value);
  return m >= 0 ? 0 : Math.min(1, -m / denom);
}

/** Evaluator role: deterministic pass/fail report from structured metrics. */
export function evaluatePlan(metrics, constraints) {
  const m = normalizeMetrics(metrics);
  const cs = normalizeConstraints(constraints);
  const items = [];
  for (const c of cs) {
    if (!(c.metric in m)) {
      items.push({ id: c.id, metric: c.metric, status: 'missing', value: null, limit: c.limit, direction: c.direction, margin: null, severity: 1 });
      continue;
    }
    const value = m[c.metric];
    const margin = marginOf(c, value);
    items.push({
      id: c.id,
      metric: c.metric,
      status: margin >= 0 ? 'pass' : 'fail',
      value,
      limit: c.limit,
      direction: c.direction,
      margin,
      severity: relativeSeverity(c, value),
    });
  }
  const failed = items.filter((i) => i.status !== 'pass');
  return {
    ok: failed.length === 0,
    total: items.length,
    passed: items.length - failed.length,
    failed: failed.length,
    items,
    unmet: failed.map((i) => i.id),
  };
}

/**
 * Supervisor role: independently recompute and cross-check a report before any
 * action is released. This is the gate that rejects a caller (model) supplied
 * report which does not match the live metric readout.
 */
export function validateReport(report, metrics, constraints) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!Array.isArray(report.items)) throw new TypeError('report.items must be an array');
  const recomputed = evaluatePlan(metrics, constraints);
  const issues = [];
  if (report.items.length !== recomputed.items.length) {
    issues.push({ kind: 'length-mismatch', expected: recomputed.items.length, actual: report.items.length });
  }
  const byId = new Map(recomputed.items.map((i) => [i.id, i]));
  for (const item of report.items) {
    const truth = byId.get(item && item.id);
    if (!truth) {
      issues.push({ kind: 'unknown-item', id: item && item.id });
      continue;
    }
    if (item.status !== truth.status) {
      issues.push({ kind: 'status-mismatch', id: item.id, expected: truth.status, actual: item.status });
    }
    if (typeof item.value === 'number' && Number.isFinite(item.value) && Math.abs(item.value - truth.value) > 1e-9) {
      issues.push({ kind: 'value-mismatch', id: item.id, expected: truth.value, actual: item.value });
    }
  }
  if (typeof report.ok === 'boolean' && report.ok !== recomputed.ok) {
    issues.push({ kind: 'ok-mismatch', expected: recomputed.ok, actual: report.ok });
  }
  return { approved: issues.length === 0, issues, recomputed };
}

/** Planner role: pick exactly one action from a restricted registry, incrementally. */
export function selectAction(report, actions, options = {}) {
  if (!report || !Array.isArray(report.items)) throw new TypeError('report must be an object with items');
  if (!Array.isArray(actions) || actions.length === 0) throw new TypeError('actions must be a non-empty array');
  const maxStepFraction = typeof options.maxStepFraction === 'number' && Number.isFinite(options.maxStepFraction)
    ? Math.min(1, Math.max(0, options.maxStepFraction))
    : DEFAULT_MAX_STEP_FRACTION;
  const unmet = report.items.filter((i) => i.status !== 'pass');
  if (unmet.length === 0) return { action: null, reason: 'all-constraints-satisfied', stepFraction: 0 };
  const ranked = [...unmet].sort((a, b) => (b.severity - a.severity) || String(a.id).localeCompare(String(b.id)));
  const target = ranked[0];
  const candidates = actions.filter((a) => a && Array.isArray(a.targets) && a.targets.includes(target.id));
  if (candidates.length === 0) {
    return { action: null, reason: 'no-action-for-target', target: target.id, stepFraction: 0 };
  }
  const chosen = candidates[0];
  const stepFraction = Math.max(0.01, Math.min(maxStepFraction, target.severity * maxStepFraction));
  return { action: chosen.id, target: target.id, reason: 'highest-severity-unmet', stepFraction };
}

function makeState() {
  return { runId: null, iteration: 0, maxIterations: DEFAULT_MAX_ITERATIONS, status: 'idle', lastReport: null, lastAction: null, history: [], error: null };
}

function clampFraction(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

function positiveIntegerOr(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}



/**
 * Shared orchestration engine. Both the model-visible tool and
 * `service.run` drive this single loop so the live state, the state context,
 * and the reported trajectory always describe the same run.
 *
 * `collectMetrics` is re-read after every executed action; `executeAction`
 * returns optional `dispatch` evidence merged into the trajectory.
 */
async function runLoop(spec) {
  const { state, constraints, actions, limit, maxStepFraction, collectMetrics, executeAction } = spec;
  const submitted = spec.report;
  const history = [];
  const dispatched = [];

  state.runId = randomUUID();
  state.iteration = 0;
  state.maxIterations = limit;
  state.status = 'running';
  state.lastReport = null;
  state.lastAction = null;
  state.error = null;
  state.history = history;

  const finish = (status, iteration, report, validation, extra = {}) => {
    state.status = status;
    state.iteration = iteration;
    state.lastReport = report;
    return { status, iteration, report, validation, history: history.slice(), dispatched: dispatched.slice(), ...extra };
  };

  const fail = (error) => {
    state.status = 'failed';
    state.error = messageOf(error);
  };

  let metrics;
  try {
    metrics = normalizeMetrics(await collectMetrics({ iteration: 0 }));
  } catch (error) {
    fail(error);
    throw error;
  }

  for (let i = 0; i < limit; i += 1) {
    state.iteration = i;
    const evaluated = evaluatePlan(metrics, constraints);
    const candidate = i === 0 && submitted !== undefined ? submitted : evaluated;
    const check = validateReport(candidate, metrics, constraints);
    const released = check.recomputed;
    const validation = { approved: check.approved, issues: check.issues };

    if (!validation.approved) {
      // Supervisor gate: a report that disagrees with the live metrics never
      // releases an action, whether it came from the caller or from this loop.
      history.push({
        iteration: i,
        report: released,
        validation,
        action: null,
        ...(candidate !== evaluated ? { submitted: candidate } : {}),
      });
      return finish('supervisor-rejected', i, released, validation, candidate !== evaluated ? { submitted: candidate } : {});
    }

    if (released.ok) {
      history.push({ iteration: i, report: released, validation, action: null });
      return finish('satisfied', i, released, validation);
    }

    const decision = selectAction(released, actions, { maxStepFraction });
    if (!decision.action) {
      history.push({
        iteration: i,
        report: released,
        validation,
        action: null,
        decision: { reason: decision.reason, target: decision.target === undefined ? null : decision.target },
      });
      return finish('stalled', i, released, validation);
    }

    const actionDef = actions.find((entry) => entry && entry.id === decision.action);
    if (!actionDef) throw new TypeError(`selected action ${decision.action} is not in the action registry`);
    const call = { iteration: i, id: actionDef.id, target: decision.target, stepFraction: decision.stepFraction, action: actionDef };

    let executed = {};
    try {
      const outcome = await executeAction(call);
      if (outcome && typeof outcome === 'object' && !Array.isArray(outcome)) executed = outcome;
      metrics = normalizeMetrics(await collectMetrics({
        iteration: i + 1,
        lastAction: { id: call.id, target: call.target, stepFraction: call.stepFraction },
      }));
    } catch (error) {
      fail(error);
      throw error;
    }

    const action = { id: call.id, target: call.target, stepFraction: call.stepFraction };
    state.lastAction = action;
    dispatched.push({
      iteration: i,
      id: call.id,
      target: call.target,
      stepFraction: call.stepFraction,
      ...(executed.dispatch && typeof executed.dispatch === 'object' && !Array.isArray(executed.dispatch) ? executed.dispatch : {}),
    });
    history.push({ iteration: i, report: released, validation, action });
  }

  const finalReport = evaluatePlan(metrics, constraints);
  const finalCheck = validateReport(finalReport, metrics, constraints);
  return finish('iteration-limit', limit, finalReport, { approved: finalCheck.approved, issues: finalCheck.issues });
}

/** Concatenate the model-facing text blocks of one settled tool outcome. */
function contentText(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function truncateOutput(text) {
  return text.length > MAX_RECORDED_OUTPUT ? `${text.slice(0, MAX_RECORDED_OUTPUT)}…[truncated]` : text;
}

/**
 * Read the metrics back from a dispatched action's stdout. A non-JSON or a
 * non-numeric readout fails closed: the loop must never evaluate invented
 * metrics.
 */
function parseMetricsReadout(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  const candidates = [];
  if (raw.length > 0) {
    candidates.push(raw);
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) candidates.push(raw.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    try {
      return normalizeMetrics(parsed);
    } catch (error) {
      throw new Error(`${METRIC_READOUT_ERROR}: ${messageOf(error)}`);
    }
  }
  throw new Error(`${METRIC_READOUT_ERROR}: expected one JSON object of finite metric values on stdout`);
}

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    metrics: {
      type: 'object',
      description: 'Current measured metric readout, for example {"cordMax": 63, "ptvCover": 96}. Every value must be a finite number.',
    },
    constraints: {
      type: 'array',
      description: 'Planning constraints the readout is evaluated against.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          metric: { type: 'string' },
          direction: { type: 'string', enum: ['max', 'min'] },
          limit: { type: 'number' },
        },
        required: ['id', 'metric', 'direction', 'limit'],
      },
    },
    actions: {
      type: 'array',
      description: 'Restricted action registry. Each action names one model-visible host tool and the arguments to dispatch when the planner selects it.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          targets: { type: 'array', items: { type: 'string' } },
          tool: { type: 'string' },
          arguments: { type: 'object' },
        },
        required: ['id', 'targets'],
      },
    },
    maxIterations: { type: 'integer', description: 'Iteration budget for this loop (1-100). Defaults to the profile budget.' },
    maxStepFraction: { type: 'number', description: 'Upper bound of the per-round action step fraction (0-1). Defaults to the profile budget.' },
  },
  required: ['metrics', 'constraints', 'actions'],
};

function normalizeToolInput(args, configuredIterations, configuredStep) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError(`${TOOL_NAME} arguments must be an object`);
  const metrics = normalizeMetrics(args.metrics);
  const constraints = normalizeConstraints(args.constraints);
  const actions = normalizeActions(args.actions, 'actions');
  const requested = positiveIntegerOr(args.maxIterations, configuredIterations);
  return {
    metrics,
    constraints,
    actions,
    limit: Math.min(MAX_TOOL_ITERATIONS, requested),
    maxStepFraction: clampFraction(args.maxStepFraction, configuredStep),
  };
}

/**
 * Build the model-visible orchestration tool. Its `execute` drives the shared
 * loop and dispatches the planner's single chosen action through the host tool
 * named by the registry entry, then re-reads the metrics from that tool output.
 */
function createOrchestrationTool(ctx, state, configuredIterations, configuredStep) {
  return {
    name: TOOL_NAME,
    description:
      'Run one bounded PlanningCopilot loop: evaluate the supplied metric readout against the constraints, '
      + 're-validate the report as a supervisor, choose exactly one action from the supplied registry, execute it '
      + 'through the host tool that action names, re-read the metrics from that tool output, and repeat until the '
      + 'loop is satisfied, stalled, supervisor-rejected, or out of iterations. The tool never invents actions: it '
      + 'stalls when no registered action covers the worst unmet goal. Returns { status, iteration, report, '
      + 'validation, history, dispatched }.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: { type: 'object' },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    },
    async execute(args, exec) {
      const input = normalizeToolInput(args, configuredIterations, configuredStep);
      const execution = exec && typeof exec === 'object' ? exec : {};
      const signal = execution.signal === undefined ? new AbortController().signal : execution.signal;
      let readout = null;

      const collectMetrics = async () => (readout === null ? input.metrics : readout);

      const executeAction = async (call) => {
        const actionDef = call.action;
        const toolName = actionDef && actionDef.tool;
        if (typeof toolName !== 'string' || toolName.length === 0) {
          throw new TypeError(`action ${call.id} cannot be dispatched: the registry must bind it to a model-visible host tool with {"tool": name, "arguments": {...}}`);
        }
        if (toolName === TOOL_NAME) throw new Error(`action ${call.id} must not dispatch ${TOOL_NAME} recursively`);
        const actionArguments = actionDef.arguments === undefined ? {} : actionDef.arguments;
        const callId = `planningcopilot-${call.iteration}-${call.id}`;
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(actionArguments) }],
          signal,
          ...(execution.agent === undefined ? {} : { agent: execution.agent }),
        });
        const results = batch && Array.isArray(batch.results) ? batch.results : [];
        const settled = results.find((entry) => entry && entry.callId === callId) || results[0];
        const outcome = settled && settled.result;
        if (!outcome || typeof outcome !== 'object') {
          throw new Error(`host tool "${toolName}" produced no result for action ${call.id}`);
        }
        const text = contentText(outcome.content);
        if (outcome.isError === true) {
          const reason = text.length > 0 ? text : messageOf(outcome.error === undefined ? 'unknown failure' : outcome.error);
          throw new Error(`host tool "${toolName}" failed for action ${call.id}: ${reason}`);
        }
        readout = parseMetricsReadout(text);
        return {
          dispatch: {
            tool: toolName,
            arguments: actionArguments,
            output: truncateOutput(text),
            metrics: readout,
          },
        };
      };

      return runLoop({
        state,
        constraints: input.constraints,
        actions: input.actions,
        limit: input.limit,
        maxStepFraction: input.maxStepFraction,
        collectMetrics,
        executeAction,
        report: undefined,
      });
    },
  };
}

export function apply(ctx, config = {}) {
  const configuredIterations = positiveIntegerOr(config.maxIterations, DEFAULT_MAX_ITERATIONS);
  const configuredStep = clampFraction(config.maxStepFraction, DEFAULT_MAX_STEP_FRACTION);
  const state = makeState();
  state.maxIterations = configuredIterations;

  const service = {
    getState() {
      return JSON.parse(JSON.stringify(state));
    },
    /**
     * Drive one bounded loop with caller-supplied PlanAct callbacks. When
     * `report` is supplied it is treated as an untrusted caller report and must
     * pass the supervisor gate before any action is released.
     */
    async run(input) {
      if (!input || typeof input !== 'object') throw new TypeError('run input must be an object');
      const constraints = normalizeConstraints(input.constraints);
      const actions = normalizeActions(input.actions, 'actions');
      if (typeof input.collectMetrics !== 'function') throw new TypeError('collectMetrics must be a function');
      if (typeof input.executeAction !== 'function') throw new TypeError('executeAction must be a function');
      const limit = positiveIntegerOr(input.maxIterations, configuredIterations);
      const step = clampFraction(input.maxStepFraction, configuredStep);
      return runLoop({
        state,
        constraints,
        actions,
        limit,
        maxStepFraction: step,
        collectMetrics: (context) => input.collectMetrics(context),
        executeAction: (call) => input.executeAction(call),
        report: input.report,
      });
    },
  };

  ctx.provide(SERVICE, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => {
        const s = state;
        if (!s.runId) return 'planningcopilot.orchestrator: idle (no active loop).';
        const unmet = s.lastReport ? s.lastReport.unmet.join(', ') : 'n/a';
        const error = s.status === 'failed' && s.error ? ` error=${s.error}` : '';
        return `planningcopilot.orchestrator: status=${s.status} iteration=${s.iteration}/${s.maxIterations} unmet=[${unmet}] lastAction=${s.lastAction ? s.lastAction.id : 'none'}${error}`;
      },
    });
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createOrchestrationTool(ctx, state, configuredIterations, configuredStep));
  }
}