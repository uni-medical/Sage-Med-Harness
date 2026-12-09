// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'dsh-orchestration-stepgraph';
export const inject = ['systemPrompt', 'tools'];

const PRODUCT_TYPES = new Set([
  'free-text',
  'latex',
  'structured-text',
  'binary-decision',
  'citations',
  'python-code',
  'numerical-data',
]);

const EXECUTOR_KINDS = new Set(['llm-performer', 'rule-based-tool']);

const STEP_STATUS = Object.freeze({
  PENDING: 'pending',
  READY: 'ready',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertStringArray(v, label) {
  if (!Array.isArray(v)) {
    throw new TypeError(`${label} must be an array`);
  }
  for (const item of v) {
    assertNonEmptyString(item, `${label}[]`);
  }
}

/**
 * Validate a single step definition. Throws on malformed input.
 * Returns a normalized frozen copy.
 */
export function normalizeStep(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('step must be a plain object');
  }
  assertNonEmptyString(raw.id, 'step.id');
  assertNonEmptyString(raw.title, 'step.title');
  assertStringArray(raw.inputs ?? [], 'step.inputs');
  assertStringArray(raw.outputs ?? [], 'step.outputs');
  if ((raw.outputs ?? []).length === 0) {
    throw new TypeError(`step ${raw.id} must declare at least one output product`);
  }
  if (!EXECUTOR_KINDS.has(raw.executor)) {
    throw new TypeError(`step ${raw.id} has invalid executor: ${String(raw.executor)}`);
  }
  const outputTypes = raw.outputTypes ?? {};
  if (!isPlainObject(outputTypes)) {
    throw new TypeError(`step ${raw.id} outputTypes must be an object`);
  }
  for (const out of raw.outputs) {
    const t = outputTypes[out];
    if (!PRODUCT_TYPES.has(t)) {
      throw new TypeError(`step ${raw.id} output ${out} has invalid product type: ${String(t)}`);
    }
  }
  const maxAttempts = raw.maxAttempts ?? 1;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError(`step ${raw.id} maxAttempts must be a positive integer`);
  }
  const goalDetermining = raw.goalDetermining === true;
  return Object.freeze({
    id: raw.id,
    title: raw.title,
    inputs: Object.freeze([...(raw.inputs ?? [])]),
    outputs: Object.freeze([...raw.outputs]),
    outputTypes: Object.freeze({ ...outputTypes }),
    executor: raw.executor,
    maxAttempts,
    goalDetermining,
  });
}

/**
 * Validate a full flow definition: unique step ids, unique product ids,
 * all inputs produced by some step (or declared as external), acyclic.
 * Returns { steps, order, producers }.
 */
export function compileFlow(rawFlow) {
  if (!isPlainObject(rawFlow)) {
    throw new TypeError('flow must be a plain object');
  }
  if (!Array.isArray(rawFlow.steps) || rawFlow.steps.length === 0) {
    throw new TypeError('flow.steps must be a non-empty array');
  }
  const external = rawFlow.externalProducts ?? [];
  assertStringArray(external, 'flow.externalProducts');

  const steps = rawFlow.steps.map(normalizeStep);
  const byId = new Map();
  for (const s of steps) {
    if (byId.has(s.id)) {
      throw new Error(`duplicate step id: ${s.id}`);
    }
    byId.set(s.id, s);
  }

  const producers = new Map();
  for (const s of steps) {
    for (const out of s.outputs) {
      if (producers.has(out)) {
        throw new Error(`product ${out} produced by both ${producers.get(out)} and ${s.id}`);
      }
      producers.set(out, s.id);
    }
  }
  for (const ext of external) {
    if (producers.has(ext)) {
      throw new Error(`external product ${ext} is also produced by ${producers.get(ext)}`);
    }
  }
  const available = new Set([...producers.keys(), ...external]);
  for (const s of steps) {
    for (const inp of s.inputs) {
      if (!available.has(inp)) {
        throw new Error(`step ${s.id} requires unknown product: ${inp}`);
      }
      if (producers.get(inp) === s.id) {
        throw new Error(`step ${s.id} consumes its own output: ${inp}`);
      }
    }
  }

  // Kahn topological sort over step dependencies.
  const deps = new Map();
  for (const s of steps) {
    const d = new Set();
    for (const inp of s.inputs) {
      const p = producers.get(inp);
      if (p && p !== s.id) d.add(p);
    }
    deps.set(s.id, d);
  }
  const indeg = new Map();
  for (const s of steps) indeg.set(s.id, deps.get(s.id).size);
  const dependents = new Map();
  for (const s of steps) dependents.set(s.id, []);
  for (const s of steps) {
    for (const d of deps.get(s.id)) {
      dependents.get(d).push(s.id);
    }
  }
  const queue = steps.filter((s) => indeg.get(s.id) === 0).map((s) => s.id);
  const order = [];
  while (queue.length > 0) {
    const id = queue.shift();
    order.push(id);
    for (const dep of dependents.get(id)) {
      indeg.set(dep, indeg.get(dep) - 1);
      if (indeg.get(dep) === 0) queue.push(dep);
    }
  }
  if (order.length !== steps.length) {
    throw new Error('flow contains a cycle');
  }

  return {
    steps,
    order,
    producers,
    external: Object.freeze([...external]),
    byId,
  };
}

/**
 * Compute which steps are ready given the set of produced product ids.
 * A step is ready when all inputs are available and it is not yet done.
 */
export function readySteps(compiled, produced, statuses) {
  const ready = [];
  for (const id of compiled.order) {
    const s = compiled.byId.get(id);
    const st = statuses.get(id) ?? STEP_STATUS.PENDING;
    if (st !== STEP_STATUS.PENDING && st !== STEP_STATUS.READY) continue;
    if (s.inputs.every((inp) => produced.has(inp))) {
      ready.push(id);
    }
  }
  return ready;
}

/**
 * Validate a produced value against its declared product type.
 * Returns true/false; never throws for value shape.
 */
export function validateProduct(type, value) {
  switch (type) {
    case 'free-text':
    case 'latex':
      return typeof value === 'string' && value.length > 0;
    case 'structured-text':
      return isPlainObject(value);
    case 'binary-decision':
      return value === 0 || value === 1 || value === true || value === false;
    case 'citations':
      return Array.isArray(value) && value.every((c) => isPlainObject(c) && typeof c.id === 'string');
    case 'python-code':
      return typeof value === 'string' && value.trim().length > 0;
    case 'numerical-data':
      return isPlainObject(value) || Array.isArray(value);
    default:
      return false;
  }
}

function hashEntry(prevHash, payload) {
  const h = createHash('sha256');
  h.update(prevHash);
  h.update('\u0000');
  h.update(JSON.stringify(payload));
  return h.digest('hex');
}

/**
 * Append-only hash-chained run log. Deterministic and replayable.
 */
export class RunLog {
  constructor() {
    this.entries = [];
    this.head = 'genesis';
  }

  append(record) {
    if (!isPlainObject(record)) {
      throw new TypeError('log record must be a plain object');
    }
    const payload = { ...record, seq: this.entries.length };
    const hash = hashEntry(this.head, payload);
    const entry = Object.freeze({ ...payload, hash, prevHash: this.head });
    this.entries.push(entry);
    this.head = hash;
    return entry;
  }

  verify() {
    let prev = 'genesis';
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (e.seq !== i) return false;
      if (e.prevHash !== prev) return false;
      const { hash, prevHash, ...payload } = e;
      const expected = hashEntry(prev, payload);
      if (expected !== hash) return false;
      prev = hash;
    }
    return true;
  }

  toJSON() {
    return this.entries.map((e) => ({ ...e }));
  }
}

/**
 * The orchestrator: holds a compiled flow, produced products, statuses,
 * and a run log. Executors are injected by the host; this class never
 * calls models, network, or subprocesses itself.
 */
export class StepGraphOrchestrator {
  constructor(flow, options = {}) {
    this.compiled = compileFlow(flow);
    this.mode = options.mode === 'fixed-goal' ? 'fixed-goal' : 'open-goal';
    this.produced = new Map();
    this.statuses = new Map();
    for (const s of this.compiled.steps) {
      this.statuses.set(s.id, STEP_STATUS.PENDING);
    }
    this.log = new RunLog();
    this.attempts = new Map();
    this.log.append({ kind: 'flow/start', mode: this.mode, steps: this.compiled.order });
  }

  /** Inject a human-provided product (e.g. fixed goal). */
  provide(productId, value) {
    assertNonEmptyString(productId, 'productId');
    if (!this.compiled.external.includes(productId) && !this.compiled.producers.has(productId)) {
      throw new Error(`unknown product: ${productId}`);
    }
    this.produced.set(productId, value);
    this.log.append({ kind: 'product/provided', productId });
    return this;
  }

  /** Mark goal-determining steps skipped in fixed-goal mode. */
  applyFixedGoal() {
    if (this.mode !== 'fixed-goal') return [];
    const skipped = [];
    for (const s of this.compiled.steps) {
      if (s.goalDetermining) {
        this.statuses.set(s.id, STEP_STATUS.SKIPPED);
        skipped.push(s.id);
        this.log.append({ kind: 'step/skipped', stepId: s.id, reason: 'fixed-goal' });
      }
    }
    return skipped;
  }

  nextReady() {
    return readySteps(this.compiled, this.produced, this.statuses);
  }

  /**
   * Execute one step using a host-provided executor.
   * executor(step, inputs) => Promise<{ outputs: Record<string, unknown> }>
   */
  async runStep(stepId, executor) {
    const step = this.compiled.byId.get(stepId);
    if (!step) throw new Error(`unknown step: ${stepId}`);
    const st = this.statuses.get(stepId);
    if (st === STEP_STATUS.DONE || st === STEP_STATUS.SKIPPED) {
      throw new Error(`step ${stepId} already ${st}`);
    }
    if (typeof executor !== 'function') {
      throw new TypeError('executor must be a function');
    }
    const missing = step.inputs.filter((inp) => !this.produced.has(inp));
    if (missing.length > 0) {
      throw new Error(`step ${stepId} missing inputs: ${missing.join(',')}`);
    }
    const inputs = {};
    for (const inp of step.inputs) inputs[inp] = this.produced.get(inp);

    const attempt = (this.attempts.get(stepId) ?? 0) + 1;
    this.attempts.set(stepId, attempt);
    this.statuses.set(stepId, STEP_STATUS.RUNNING);
    this.log.append({ kind: 'step/start', stepId, attempt, inputs: step.inputs });

    let result;
    try {
      result = await executor(step, inputs);
    } catch (err) {
      this.statuses.set(stepId, STEP_STATUS.FAILED);
      this.log.append({ kind: 'step/error', stepId, attempt, message: String(err && err.message ? err.message : err) });
      throw err;
    }

    if (!isPlainObject(result) || !isPlainObject(result.outputs)) {
      this.statuses.set(stepId, STEP_STATUS.FAILED);
      this.log.append({ kind: 'step/error', stepId, attempt, message: 'executor returned malformed result' });
      throw new Error(`step ${stepId} executor returned malformed result`);
    }
    for (const out of step.outputs) {
      if (!(out in result.outputs)) {
        this.statuses.set(stepId, STEP_STATUS.FAILED);
        this.log.append({ kind: 'step/error', stepId, attempt, message: `missing output ${out}` });
        throw new Error(`step ${stepId} missing declared output: ${out}`);
      }
      const type = step.outputTypes[out];
      if (!validateProduct(type, result.outputs[out])) {
        this.statuses.set(stepId, STEP_STATUS.FAILED);
        this.log.append({ kind: 'step/error', stepId, attempt, message: `invalid product ${out} for type ${type}` });
        throw new Error(`step ${stepId} output ${out} does not match type ${type}`);
      }
    }
    for (const out of step.outputs) {
      this.produced.set(out, result.outputs[out]);
    }
    this.statuses.set(stepId, STEP_STATUS.DONE);
    this.log.append({ kind: 'step/done', stepId, attempt, outputs: step.outputs });
    return result.outputs;
  }

  /** Look up one normalized step of this run. */
  step(stepId) {
    const step = this.compiled.byId.get(stepId);
    if (!step) throw new Error(`unknown step: ${stepId}`);
    return step;
  }

  /** Number of recorded attempts for a step. */
  attemptsUsed(stepId) {
    this.step(stepId);
    return this.attempts.get(stepId) ?? 0;
  }

  /** Attempts the step's declared maxAttempts policy still allows. */
  retryBudget(stepId) {
    return Math.max(0, this.step(stepId).maxAttempts - this.attemptsUsed(stepId));
  }

  /** Whether a failed step may be retried under its declared attempt policy. */
  mayRetry(stepId) {
    this.step(stepId);
    return this.statuses.get(stepId) === STEP_STATUS.FAILED && this.retryBudget(stepId) > 0;
  }

  /** Whether a failed step exhausted its attempts, so the run cannot advance. */
  isStopped() {
    for (const s of this.compiled.steps) {
      if (this.statuses.get(s.id) !== STEP_STATUS.FAILED) continue;
      if (this.retryBudget(s.id) === 0) return true;
    }
    return false;
  }

  isComplete() {
    for (const s of this.compiled.steps) {
      const st = this.statuses.get(s.id);
      if (st !== STEP_STATUS.DONE && st !== STEP_STATUS.SKIPPED) return false;
    }
    return true;
  }

  snapshot() {
    return {
      mode: this.mode,
      statuses: Object.fromEntries(this.statuses),
      produced: [...this.produced.keys()],
      complete: this.isComplete(),
      logLength: this.log.entries.length,
    };
  }
}

const STEP_SUBMIT_TOOL_NAME = 'orchestration_step_submit';
const INSTRUCTIONS_SECTION = 'dsh-orchestration-stepgraph:instructions';
const SCHEDULED_STEP_CONTEXT = 'dsh-orchestration-stepgraph:scheduled-step';
const MAX_PRODUCT_CHARS = 600;

function clipValue(value, max = MAX_PRODUCT_CHARS) {
  let text;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = undefined;
    }
  }
  if (typeof text !== 'string') text = String(value);
  return text.length > max ? `${text.slice(0, max)} (+${text.length - max} chars)` : text;
}

/**
 * Registry of the orchestrator instances this Plugin created inside one host
 * context. The step graph, not the model, decides what runs next, so the
 * newest run is the one whose scheduled step is put in front of the model;
 * a host that juggles several runs can switch with activateRun.
 */
class RunRegistry {
  constructor() {
    this.entries = [];
    this.activeRunId = undefined;
    this.sequence = 0;
  }

  add(orchestrator) {
    this.sequence += 1;
    const runId = `run-${this.sequence}`;
    this.entries.push({ runId, orchestrator });
    this.activeRunId = runId;
    return runId;
  }

  active() {
    return this.entries.find((entry) => entry.runId === this.activeRunId);
  }

  get(runId) {
    const entry = this.entries.find((candidate) => candidate.runId === runId);
    if (!entry) throw new Error(`unknown step-graph run: ${runId}`);
    return entry;
  }

  activate(runId) {
    this.get(runId);
    this.activeRunId = runId;
    return runId;
  }

  list() {
    return this.entries.map(({ runId, orchestrator }) => ({
      runId,
      mode: orchestrator.mode,
      ready: orchestrator.nextReady(),
      complete: orchestrator.isComplete(),
      stopped: orchestrator.isStopped(),
      logLength: orchestrator.log.entries.length,
    }));
  }
}

function renderInstructions(registry) {
  if (registry.active() === undefined) return '';
  return [
    'Step-graph orchestration is active. The runtime context names the step the active run schedules next, the upstream products it may consume, and the products it must produce.',
    `Carry out only that scheduled step, then call the ${STEP_SUBMIT_TOOL_NAME} tool with the step id and the declared products.`,
    'The orchestrator validates every product against its declared type, records the attempt in the hash-chained run log, and only then schedules the next ready step. Never report a different step as scheduled.',
  ].join('\n');
}

function renderScheduledStep(registry) {
  const run = registry.active();
  if (run === undefined) return '';
  const orch = run.orchestrator;
  const ready = orch.nextReady();
  const failed = orch.compiled.order.filter((id) => orch.statuses.get(id) === STEP_STATUS.FAILED);
  const retryable = failed.filter((id) => orch.mayRetry(id));
  const lines = [`<step-graph-orchestration run="${run.runId}" mode="${orch.mode}">`];
  if (ready.length > 0) {
    lines.push('Scheduled step (the step graph decides what runs next):');
    for (const stepId of ready) {
      const step = orch.step(stepId);
      lines.push(`- step "${step.id}" - ${step.title}`);
      lines.push(`  executor: ${step.executor}`);
      if (step.inputs.length === 0) {
        lines.push('  declared input products: none');
      } else {
        lines.push('  declared input products (already produced):');
        for (const input of step.inputs) {
          const producer = orch.compiled.producers.get(input);
          const type = producer ? orch.compiled.byId.get(producer).outputTypes[input] : 'external';
          lines.push(`  - ${input} (${type}) = ${clipValue(orch.produced.get(input))}`);
        }
      }
      lines.push('  required output products:');
      for (const output of step.outputs) lines.push(`  - ${output}: ${step.outputTypes[output]}`);
      lines.push(`  attempts: ${orch.attemptsUsed(stepId)} used, maxAttempts=${step.maxAttempts}`);
    }
  } else if (retryable.length > 0) {
    lines.push('No step is ready. These failed steps may be retried under their declared attempt budget:');
    for (const stepId of retryable) {
      lines.push(`- step "${stepId}" - ${orch.step(stepId).title} (attempts left: ${orch.retryBudget(stepId)})`);
    }
  } else if (failed.length > 0) {
    lines.push(`The run is stopped at step "${failed[0]}": its declared product contract was not satisfied and its attempt budget is exhausted. Do not report the run as complete.`);
  } else if (orch.isComplete()) {
    lines.push('The run is complete: every step is done or skipped, so no step is scheduled.');
  } else {
    lines.push('No step is ready yet: the declared input products of the remaining steps are unavailable, so the run cannot advance.');
  }
  const done = orch.compiled.steps.filter((s) => orch.statuses.get(s.id) === STEP_STATUS.DONE).length;
  lines.push(`Run progress: ${done}/${orch.compiled.steps.length} steps done.`);
  lines.push('</step-graph-orchestration>');
  return lines.join('\n');
}

/**
 * Write the Agent turn's products back into the active run. This is the
 * control path that turns model output into graph state: readiness, type
 * validation, attempt accounting, and retry/stop decisions all happen here
 * through the same orchestrator the host inspects.
 */
async function submitStepProducts(registry, args) {
  if (!isPlainObject(args)) throw new TypeError('arguments must be a plain object');
  const run = registry.active();
  if (run === undefined) throw new Error('no active step-graph run: create an orchestrator before submitting products');
  const orch = run.orchestrator;
  assertNonEmptyString(args.stepId, 'stepId');
  const step = orch.step(args.stepId);
  const ready = orch.nextReady();
  const retrying = orch.statuses.get(step.id) === STEP_STATUS.FAILED;
  if (!ready.includes(step.id) && !retrying) {
    throw new Error(`step ${step.id} is not scheduled now (ready: ${ready.length > 0 ? ready.join(', ') : 'none'})`);
  }
  if (retrying && !orch.mayRetry(step.id)) {
    throw new Error(`step ${step.id} exhausted its attempt budget (maxAttempts=${step.maxAttempts}); the run is stopped`);
  }
  if (!isPlainObject(args.products)) {
    throw new TypeError('products must be a plain object keyed by declared product id');
  }
  const declared = new Set(step.outputs);
  const unexpected = Object.keys(args.products).filter((key) => !declared.has(key));
  if (unexpected.length > 0) {
    throw new Error(`step ${step.id} unexpected product(s): ${unexpected.join(', ')}`);
  }
  try {
    await orch.runStep(step.id, async () => ({ outputs: { ...args.products } }));
  } catch (err) {
    const left = orch.retryBudget(step.id);
    const reason = err && err.message ? err.message : String(err);
    throw new Error(`step ${step.id} product rejected: ${reason}; ${left > 0 ? `${left} attempt(s) left` : 'attempt budget exhausted, the run is stopped'}`);
  }
  return {
    runId: run.runId,
    stepId: step.id,
    status: STEP_STATUS.DONE,
    produced: [...step.outputs],
    nextReady: orch.nextReady(),
    complete: orch.isComplete(),
    attempts: orch.attemptsUsed(step.id),
  };
}

function createSubmitTool(registry) {
  return {
    name: STEP_SUBMIT_TOOL_NAME,
    description: 'Submit the produced products for the step the active step-graph run schedules next. The orchestrator validates the declared product types, records the attempt in the hash-chained run log, and schedules the next ready step.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        stepId: {
          type: 'string',
          description: 'Id of the scheduled step, exactly as named in the runtime context.',
        },
        products: {
          type: 'object',
          additionalProperties: true,
          description: 'Object keyed by every declared output product id of that step. Use the declared type of each product.',
        },
      },
      required: ['stepId', 'products'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string' },
          stepId: { type: 'string' },
          status: { type: 'string' },
          produced: { type: 'array', items: { type: 'string' } },
          nextReady: { type: 'array', items: { type: 'string' } },
          complete: { type: 'boolean' },
          attempts: { type: 'integer' },
        },
        required: ['runId', 'stepId', 'status', 'produced', 'nextReady', 'complete', 'attempts'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Step ${value.stepId} ${value.status} (attempt ${value.attempts}). `
          + `Next ready: ${value.nextReady.length > 0 ? value.nextReady.join(', ') : 'none'}. `
          + `Run ${value.runId} complete: ${value.complete}.`,
      }],
    },
    async execute(args) {
      return submitStepProducts(registry, args);
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const prefix = 'dsh-orchestration-stepgraph';
  const registry = new RunRegistry();
  const service = {
    compileFlow,
    normalizeStep,
    readySteps,
    validateProduct,
    RunLog,
    StepGraphOrchestrator,
    createOrchestrator(flow, options) {
      const orchestrator = new StepGraphOrchestrator(flow, options);
      registry.add(orchestrator);
      return orchestrator;
    },
    productTypes: [...PRODUCT_TYPES],
    executorKinds: [...EXECUTOR_KINDS],
    activeRunId: () => registry.active()?.runId,
    activateRun: (runId) => registry.activate(runId),
    listRuns: () => registry.list(),
    scheduledStep() {
      const run = registry.active();
      if (run === undefined) return undefined;
      return {
        runId: run.runId,
        mode: run.orchestrator.mode,
        ready: run.orchestrator.nextReady(),
        complete: run.orchestrator.isComplete(),
        stopped: run.orchestrator.isStopped(),
      };
    },
    submitProducts(args) {
      return submitStepProducts(registry, args);
    },
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(`${prefix}:orchestrator`, service);
  }
  const prompt = ctx.systemPrompt;
  if (prompt && typeof prompt.section === 'function') {
    const register = () => prompt.section({
      name: INSTRUCTIONS_SECTION,
      order: 4500,
      interpolate: false,
      text: () => renderInstructions(registry),
    });
    if (typeof ctx.effect === 'function') ctx.effect(register);
    else register();
  }
  if (prompt && typeof prompt.context === 'function') {
    const register = () => prompt.context({
      name: SCHEDULED_STEP_CONTEXT,
      order: 130,
      required: true,
      interpolate: false,
      text: () => renderScheduledStep(registry),
    });
    if (typeof ctx.effect === 'function') ctx.effect(register);
    else register();
  }
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createSubmitTool(registry));
  }
  return service;
}
