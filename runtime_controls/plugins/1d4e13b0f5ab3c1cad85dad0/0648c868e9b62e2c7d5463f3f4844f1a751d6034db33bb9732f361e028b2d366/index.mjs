// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PLUGIN_NAME = 'drugharness-orchestration';
const SERVICE_KEY = 'drugharnessOrchestration';
const CONTEXT_NAME = 'drugharness-orchestration-state';

const CAPABILITY_CATEGORIES = Object.freeze([
  'biomedical-evidence-retrieval',
  'target-identity-and-structural-data',
  'receptor-ligand-and-pocket-preparation',
  'interaction-and-pharmacophore-analysis',
  'compound-sources-and-activity-evidence',
  'molecular-generation-and-fragment-linking',
  'docking-rescoring-and-binding-prediction',
  'molecular-processing-and-property-assessment',
  'molecular-editing-and-optimization-proposals',
  'retrosynthetic-analysis',
]);

const OBJECT_KINDS = Object.freeze([
  'candidate',
  'structure',
  'prediction',
  'artifact',
  'evidence',
  'deliverable',
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertStringArray(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of strings`);
  }
  for (const item of value) {
    assertNonEmptyString(item, `${label} entry`);
  }
  return value.slice();
}

function normalizeContract(contract, label) {
  if (!isPlainObject(contract)) {
    throw new TypeError(`${label} must be an object with inputs/outputs`);
  }
  const inputs = assertStringArray(contract.inputs ?? [], `${label}.inputs`);
  const outputs = assertStringArray(contract.outputs ?? [], `${label}.outputs`);
  if (inputs.length === 0 && outputs.length === 0) {
    throw new TypeError(`${label} must declare at least one input or output`);
  }
  return { inputs, outputs };
}

function normalizeOperation(spec) {
  if (!isPlainObject(spec)) {
    throw new TypeError('operation spec must be an object');
  }
  const name = assertNonEmptyString(spec.name, 'operation.name');
  const category = assertNonEmptyString(spec.category, 'operation.category');
  if (!CAPABILITY_CATEGORIES.includes(category)) {
    throw new RangeError(`operation.category must be one of ${CAPABILITY_CATEGORIES.join(', ')}`);
  }
  const contract = normalizeContract(spec.contract, `operation(${name}).contract`);
  const requires = assertStringArray(spec.requires ?? [], `operation(${name}).requires`);
  const produces = assertStringArray(spec.produces ?? [], `operation(${name}).produces`);
  const cost = spec.cost === undefined ? 1 : spec.cost;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    throw new RangeError(`operation(${name}).cost must be a non-negative finite number`);
  }
  const run = spec.run;
  if (typeof run !== 'function') {
    throw new TypeError(`operation(${name}).run must be a function`);
  }
  return {
    name,
    category,
    description: typeof spec.description === 'string' ? spec.description : '',
    contract,
    requires,
    produces,
    cost,
    run,
  };
}

function normalizeGoal(goal) {
  if (!isPlainObject(goal)) {
    throw new TypeError('goal must be an object');
  }
  const objective = assertNonEmptyString(goal.objective, 'goal.objective');
  const constraints = assertStringArray(goal.constraints ?? [], 'goal.constraints');
  const maxSteps = goal.maxSteps === undefined ? 8 : goal.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError('goal.maxSteps must be a positive integer');
  }
  return { objective, constraints, maxSteps };
}

function createObjectStore() {
  const objects = new Map();
  const order = [];

  function register(kind, payload, meta = {}) {
    if (!OBJECT_KINDS.includes(kind)) {
      throw new RangeError(`object kind must be one of ${OBJECT_KINDS.join(', ')}`);
    }
    if (payload === undefined) {
      throw new TypeError('object payload must be defined');
    }
    const id = typeof meta.id === 'string' && meta.id.trim() !== '' ? meta.id : randomUUID();
    if (objects.has(id)) {
      throw new Error(`object id already registered: ${id}`);
    }
    const record = {
      id,
      kind,
      payload,
      tags: assertStringArray(meta.tags ?? [], 'object.tags'),
      source: typeof meta.source === 'string' ? meta.source : null,
      createdAtStep: Number.isInteger(meta.createdAtStep) ? meta.createdAtStep : null,
    };
    objects.set(id, record);
    order.push(id);
    return record;
  }

  function get(id) {
    assertNonEmptyString(id, 'object id');
    const record = objects.get(id);
    if (!record) {
      throw new Error(`unknown object id: ${id}`);
    }
    return record;
  }

  function has(id) {
    return typeof id === 'string' && objects.has(id);
  }

  function list(filter = {}) {
    if (!isPlainObject(filter)) {
      throw new TypeError('filter must be an object');
    }
    const kind = filter.kind;
    if (kind !== undefined && !OBJECT_KINDS.includes(kind)) {
      throw new RangeError(`filter.kind must be one of ${OBJECT_KINDS.join(', ')}`);
    }
    const tag = filter.tag;
    if (tag !== undefined) {
      assertNonEmptyString(tag, 'filter.tag');
    }
    return order
      .map((id) => objects.get(id))
      .filter((record) => (kind === undefined ? true : record.kind === kind))
      .filter((record) => (tag === undefined ? true : record.tags.includes(tag)));
  }

  function size() {
    return objects.size;
  }

  return { register, get, has, list, size };
}

function createRegistry() {
  const operations = new Map();

  function add(spec) {
    const operation = normalizeOperation(spec);
    if (operations.has(operation.name)) {
      throw new Error(`operation already registered: ${operation.name}`);
    }
    operations.set(operation.name, operation);
    return operation;
  }

  function get(name) {
    assertNonEmptyString(name, 'operation name');
    const operation = operations.get(name);
    if (!operation) {
      throw new Error(`unknown operation: ${name}`);
    }
    return operation;
  }

  function has(name) {
    return typeof name === 'string' && operations.has(name);
  }

  function list(filter = {}) {
    if (!isPlainObject(filter)) {
      throw new TypeError('filter must be an object');
    }
    const category = filter.category;
    if (category !== undefined && !CAPABILITY_CATEGORIES.includes(category)) {
      throw new RangeError(`filter.category must be one of ${CAPABILITY_CATEGORIES.join(', ')}`);
    }
    const all = [...operations.values()];
    return category === undefined ? all : all.filter((op) => op.category === category);
  }

  function categories() {
    const present = new Set([...operations.values()].map((op) => op.category));
    return CAPABILITY_CATEGORIES.filter((category) => present.has(category));
  }

  return { add, get, has, list, categories, size: () => operations.size };
}

function requirementsSatisfied(operation, store) {
  return operation.requires.every((id) => store.has(id));
}

function scoreOperation(operation, goal, store) {
  let score = 0;
  const objective = goal.objective.toLowerCase();
  const haystack = `${operation.name} ${operation.description} ${operation.category}`.toLowerCase();
  for (const token of objective.split(/[^a-z0-9]+/).filter((t) => t.length >= 3)) {
    if (haystack.includes(token)) {
      score += 2;
    }
  }
  for (const constraint of goal.constraints) {
    const lowered = constraint.toLowerCase();
    if (haystack.includes(lowered)) {
      score += 1;
    }
  }
  for (const produced of operation.produces) {
    if (store.has(produced)) {
      score -= 3;
    }
  }
  score -= operation.cost * 0.01;
  return score;
}

function selectNextOperation(registry, goal, store, executedNames) {
  const candidates = registry
    .list()
    .filter((operation) => requirementsSatisfied(operation, store))
    .filter((operation) => !executedNames.has(operation.name));
  if (candidates.length === 0) {
    return null;
  }
  let best = null;
  let bestScore = -Infinity;
  for (const operation of candidates) {
    const score = scoreOperation(operation, goal, store);
    if (score > bestScore || (score === bestScore && best !== null && operation.name < best.name)) {
      best = operation;
      bestScore = score;
    }
  }
  return best;
}

function createOrchestrator(options = {}) {
  const registry = options.registry ?? createRegistry();
  const store = options.store ?? createObjectStore();
  const trajectories = [];

  async function runGoal(goalInput, context = {}) {
    const goal = normalizeGoal(goalInput);
    const executedNames = new Set();
    const steps = [];
    let stepIndex = 0;
    let stopReason = 'max-steps';

    while (stepIndex < goal.maxSteps) {
      const operation = selectNextOperation(registry, goal, store, executedNames);
      if (!operation) {
        stopReason = 'no-applicable-operation';
        break;
      }
      executedNames.add(operation.name);
      const inputIds = operation.requires.slice();
      const inputs = inputIds.map((id) => store.get(id));
      let observation;
      let status = 'ok';
      try {
        observation = await operation.run({
          goal: { objective: goal.objective, constraints: goal.constraints.slice() },
          inputs,
          store,
          step: stepIndex,
          context,
        });
      } catch (error) {
        status = 'error';
        observation = { error: error instanceof Error ? error.message : String(error) };
      }
      const registered = [];
      if (status === 'ok' && isPlainObject(observation) && Array.isArray(observation.objects)) {
        for (const entry of observation.objects) {
          if (!isPlainObject(entry)) {
            throw new TypeError(`operation(${operation.name}) returned a non-object entry`);
          }
          const record = store.register(entry.kind, entry.payload, {
            id: entry.id,
            tags: entry.tags ?? [],
            source: operation.name,
            createdAtStep: stepIndex,
          });
          registered.push(record.id);
        }
      }
      steps.push({
        step: stepIndex,
        operation: operation.name,
        category: operation.category,
        inputIds,
        status,
        registeredIds: registered,
        observation: status === 'ok' ? observation : observation,
      });
      stepIndex += 1;
      if (status === 'error') {
        stopReason = 'operation-error';
        break;
      }
    }

    const deliverables = store.list({ kind: 'deliverable' });
    const trajectory = {
      goal,
      steps,
      stopReason,
      deliverableIds: deliverables.map((record) => record.id),
      objectCount: store.size(),
    };
    trajectories.push(trajectory);
    return trajectory;
  }

  function describeState() {
    const lines = [];
    lines.push(`operations=${registry.size()} categories=${registry.categories().length}`);
    lines.push(`objects=${store.size()}`);
    for (const record of store.list()) {
      lines.push(`- ${record.kind}:${record.id}${record.tags.length ? ` [${record.tags.join(',')}]` : ''}`);
    }
    if (trajectories.length > 0) {
      const last = trajectories[trajectories.length - 1];
      lines.push(`lastTrajectory steps=${last.steps.length} stop=${last.stopReason}`);
    }
    return lines.join('\n');
  }

  return {
    registry,
    store,
    runGoal,
    describeState,
    trajectories: () => trajectories.slice(),
  };
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!isPlainObject(config)) {
    throw new TypeError('config must be an object');
  }
  const orchestrator = createOrchestrator();
  for (const spec of config.operations ?? []) {
    orchestrator.registry.add(spec);
  }
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, orchestrator);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => orchestrator.describeState(),
    });
  }
  return orchestrator;
}

export const __internals = {
  CAPABILITY_CATEGORIES,
  OBJECT_KINDS,
  createObjectStore,
  createRegistry,
  createOrchestrator,
  selectNextOperation,
  requirementsSatisfied,
  scoreOperation,
  normalizeGoal,
  normalizeOperation,
};
