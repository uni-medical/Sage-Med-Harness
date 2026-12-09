// LOCKED: false
// LOCKED: false
//
// OncoAgent guideline-aware two-phase plan/execute orchestration extension
// (arXiv:2603.09448v2, Sec. 2.1-2.3, 4.1).
//
// Kept mechanism (paper Sec. 2.1-2.3):
//   planning: the injectable planner receives tool definitions, the free-text
//             guideline and patient information and returns an ordered JSON
//             array of tool calls;
//   validation + bounded self-refine: the deterministic JSON-schema subset
//             validator reports structured {path, message} violations, feeds
//             them back to the planner and rejects the plan with diagnostics
//             after maxRefineRounds;
//   execution: a deterministic engine dispatches the calls in plan order,
//             stores each step output by call id and resolves {$ref: id}
//             parameters from the already executed steps;
//   host tools: segment / union / dilate / subtract (and any other op) are
//             delegated to executors the host registers on the service;
//   post-processing: contour smoothing (drop isolated voxels) and hole
//             filling run once after the whole plan completed.
//
// Integration level: orchestration *extension*. `ctx.provide('oncoagentPlanExecute')`
// serves the planner/engine, and the same algorithm is reachable from a real
// Agent turn through the model-visible `oncoagent_plan_execute` tool. The tool
// returns schema violations as normal (non-error) content so they drive the
// model's next request, and delegates a conforming plan to the host executors.
// This file never replaces or registers an AgentFactory: the native ReAct loop
// stays in charge of the Agent turn.
export const name = 'oncoagent-plan-execute';
export const inject = ['tools', 'systemPrompt'];

export const SERVICE_KEY = 'oncoagentPlanExecute';
export const PROMPT_SECTION = 'oncoagentPlanExecute.guidelineOrder';
export const TOOL_NAME = 'oncoagent_plan_execute';
export const DEFAULT_MAX_REFINE_ROUNDS = 2;

export const DEFAULT_ORDER_TEMPLATE = [
  'query existing ROIs and segmentation models',
  'segment: delineate required OARs',
  'union: OARs -> unified exclusion mask',
  'dilate: GTV -> CTV base',
  'subtract: CTV base - exclusion mask -> final CTV',
  'dilate: CTV -> PTV',
  'validate against schema; self-refine if violations found',
];

function isPlainObject(v) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function matchesType(value, expected) {
  const actual = typeOf(value);
  if (expected === 'integer') return actual === 'number' && Number.isInteger(value);
  if (expected === 'number') return actual === 'number' && Number.isFinite(value);
  if (expected === 'object') return actual === 'object';
  return actual === expected;
}

// Deterministic JSON-schema subset validator. Returns [{path, message}].
// Supported keywords: type/required/properties/items/enum/minimum/maximum/
// minItems/maxItems/additionalProperties plus minLength/maxLength.
export function validateAgainstSchema(value, schema, path = '$') {
  const errors = [];
  if (!isPlainObject(schema)) return errors;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push({ path, message: `expected type ${types.join('|')}, got ${typeOf(value)}` });
      return errors;
    }
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) {
      errors.push({ path, message: 'schema.enum must be an array' });
    } else if (!schema.enum.some((e) => e === value)) {
      errors.push({ path, message: `value not in enum [${schema.enum.join(', ')}]` });
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({ path, message: `value ${value} < minimum ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({ path, message: `value ${value} > maximum ${schema.maximum}` });
    }
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push({ path, message: `string shorter than minLength ${schema.minLength}` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push({ path, message: `string longer than maxLength ${schema.maxLength}` });
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({ path, message: `array shorter than minItems ${schema.minItems}` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path, message: `array longer than maxItems ${schema.maxItems}` });
    }
    if (isPlainObject(schema.items)) {
      value.forEach((item, i) => {
        errors.push(...validateAgainstSchema(item, schema.items, `${path}[${i}]`));
      });
    }
  }
  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value)) errors.push({ path: `${path}.${key}`, message: `required property missing: ${key}` });
      }
    }
    if (isPlainObject(schema.properties)) {
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (key in value) errors.push(...validateAgainstSchema(value[key], sub, `${path}.${key}`));
      }
    }
    if (schema.additionalProperties === false && isPlainObject(schema.properties)) {
      for (const key of Object.keys(value)) {
        if (!(key in schema.properties)) {
          errors.push({ path: `${path}.${key}`, message: `additional property not allowed: ${key}` });
        }
      }
    }
  }
  return errors;
}

// Resolve {$ref: stepId} parameters against prior step outputs.
export function resolveParams(params, outputs) {
  if (Array.isArray(params)) return params.map((p) => resolveParams(p, outputs));
  if (isPlainObject(params)) {
    if (typeof params.$ref === 'string') {
      const key = params.$ref;
      if (!(key in outputs)) throw new Error(`unresolved $ref: ${key}`);
      return outputs[key];
    }
    const out = {};
    for (const [k, v] of Object.entries(params)) out[k] = resolveParams(v, outputs);
    return out;
  }
  return params;
}

// Deterministic mask data model: { voxels: Set<"x,y,z"> }.
// Accepts either "x,y,z" keys or [x, y, z] tuples.
export function makeMask(coords) {
  const voxels = new Set();
  for (const c of coords) voxels.add(typeof c === 'string' ? c : `${c[0]},${c[1]},${c[2]}`);
  return { voxels };
}

function isMask(value) {
  return isPlainObject(value) && value.voxels instanceof Set;
}

export function maskUnion(a, b) {
  const voxels = new Set(a.voxels);
  for (const v of b.voxels) voxels.add(v);
  return { voxels };
}

export function maskSubtract(a, b) {
  const voxels = new Set();
  for (const v of a.voxels) if (!b.voxels.has(v)) voxels.add(v);
  return { voxels };
}

export function maskIntersect(a, b) {
  const voxels = new Set();
  for (const v of a.voxels) if (b.voxels.has(v)) voxels.add(v);
  return { voxels };
}

// Direction-specific dilation: margin is {x,y,z} in voxels (non-negative).
export function maskDilate(mask, margin = {}) {
  const mx = Math.max(0, Math.floor(margin.x ?? 0));
  const my = Math.max(0, Math.floor(margin.y ?? 0));
  const mz = Math.max(0, Math.floor(margin.z ?? 0));
  const voxels = new Set();
  for (const key of mask.voxels) {
    const [x, y, z] = key.split(',').map(Number);
    for (let dx = -mx; dx <= mx; dx++) {
      for (let dy = -my; dy <= my; dy++) {
        for (let dz = -mz; dz <= mz; dz++) {
          voxels.add(`${x + dx},${y + dy},${z + dz}`);
        }
      }
    }
  }
  return { voxels };
}

// Hole filling: add voxels whose six axis neighbours are all inside the mask.
export function maskFillHoles(mask) {
  if (mask.voxels.size === 0) return { voxels: new Set() };
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const key of mask.voxels) {
    const [x, y, z] = key.split(',').map(Number);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const filled = new Set(mask.voxels);
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        const key = `${x},${y},${z}`;
        if (filled.has(key)) continue;
        const neighbours = [
          `${x - 1},${y},${z}`, `${x + 1},${y},${z}`,
          `${x},${y - 1},${z}`, `${x},${y + 1},${z}`,
          `${x},${y},${z - 1}`, `${x},${y},${z + 1}`,
        ];
        if (neighbours.every((n) => filled.has(n))) filled.add(key);
      }
    }
  }
  return { voxels: filled };
}

// Contour smoothing: drop voxels with fewer than `minNeighbours` 6-connected
// neighbours (an isolated spurious voxel has zero).
export function maskSmooth(mask, minNeighbours = 2) {
  const voxels = new Set();
  for (const key of mask.voxels) {
    const [x, y, z] = key.split(',').map(Number);
    const neighbours = [
      `${x - 1},${y},${z}`, `${x + 1},${y},${z}`,
      `${x},${y - 1},${z}`, `${x},${y + 1},${z}`,
      `${x},${y},${z - 1}`, `${x},${y},${z + 1}`,
    ];
    let count = 0;
    for (const n of neighbours) if (mask.voxels.has(n)) count++;
    if (count >= minNeighbours) voxels.add(key);
  }
  return { voxels };
}

// Default tool-call schema for one plan: a non-empty array of
// {id, op, params?} calls; unknown call properties are rejected.
export const DEFAULT_PLAN_SCHEMA = {
  type: 'array',
  minItems: 1,
  items: {
    type: 'object',
    required: ['id', 'op'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      op: { type: 'string', minLength: 1 },
      params: { type: 'object' },
    },
  },
};

// Schema validation plus duplicate-id (and optional allowed-op) checks.
export function validatePlan(plan, schema = DEFAULT_PLAN_SCHEMA, allowedOps = null) {
  const errors = validateAgainstSchema(plan, schema);
  if (errors.length > 0) return errors;
  const seen = new Set();
  plan.forEach((call, i) => {
    if (seen.has(call.id)) errors.push({ path: `$[${i}].id`, message: `duplicate id ${call.id}` });
    seen.add(call.id);
    if (allowedOps && !allowedOps.has(call.op)) {
      errors.push({ path: `$[${i}].op`, message: `unknown op ${call.op}` });
    }
  });
  return errors;
}

// Deterministic execution engine. Executors map op -> async (params, outputs).
export async function executePlan(plan, executors = {}, options = {}) {
  const outputs = {};
  const trace = [];
  for (const call of plan) {
    const executor = executors[call.op];
    if (typeof executor !== 'function') {
      throw new Error(`no executor registered for op "${call.op}" (call ${call.id})`);
    }
    const params = resolveParams(call.params ?? {}, outputs);
    const value = await executor(params, outputs);
    if (isMask(value)) {
      outputs[call.id] = { voxels: new Set(value.voxels) };
    } else {
      outputs[call.id] = value;
    }
    trace.push({ id: call.id, op: call.op });
  }

  let finalOutputs = outputs;
  if (options.postProcess !== false) {
    finalOutputs = {};
    for (const [id, value] of Object.entries(outputs)) {
      if (isMask(value)) {
        finalOutputs[id] = maskFillHoles(maskSmooth(value, options.minNeighbours));
      } else {
        finalOutputs[id] = value;
      }
    }
  }
  return { outputs: finalOutputs, trace };
}

function normalizeRounds(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError('maxRefineRounds must be a non-negative integer');
  }
  return value;
}

// Bounded plan -> validate -> self-refine -> deterministic execution loop.
export async function planAndExecute(input = {}) {
  if (!isPlainObject(input)) throw new TypeError('run input must be an object');
  if (typeof input.planner !== 'function') throw new TypeError('run requires an injectable planner function');
  const schema = input.schema ?? DEFAULT_PLAN_SCHEMA;
  const allowedOps = input.allowedOps ?? null;
  const maxRefineRounds = normalizeRounds(input.maxRefineRounds, DEFAULT_MAX_REFINE_ROUNDS);
  const executors = input.executors ?? {};
  const toolDefs = input.toolDefs ?? [];
  const guideline = input.guideline ?? '';
  const patient = input.patient ?? {};

  let feedback = null;
  let lastErrors = [];
  for (let round = 0; round <= maxRefineRounds; round++) {
    const plan = await input.planner({ toolDefs, guideline, patient, feedback });
    const errors = validatePlan(plan, schema, allowedOps);
    if (errors.length === 0) {
      const { outputs, trace } = await executePlan(plan, executors, {
        postProcess: input.postProcess !== false,
        minNeighbours: input.minNeighbours,
      });
      return { ok: true, plan, outputs, trace, rounds: round };
    }
    lastErrors = errors;
    feedback = errors;
  }
  return {
    ok: false,
    reason: `invalid plan rejected after ${maxRefineRounds + 1} planner attempt(s): `
      + `${lastErrors.length} schema violation(s)`,
    feedback: lastErrors,
    rounds: maxRefineRounds,
  };
}

// Fixed execution-order prompt (paper Fig. 2) with the fixed CTV/PTV templates.
export function buildOrderPrompt(template = DEFAULT_ORDER_TEMPLATE) {
  const steps = template.map((step, index) => `${index + 1}. ${step}`).join('\n');
  return [
    'You are an expert radiation oncology guideline-to-implementation agent.',
    'Mandatory template: CTV = (GTV + m_ctv) \\ OARs; PTV = CTV + m_ptv.',
    'Fixed execution order for a delineation plan:',
    steps,
    'Submit the ordered tool-call plan as a JSON array of {id, op, params}.',
    'Every step output is stored under its id and may be referenced by a later',
    'call as {$ref: id}; invalid plans are rejected with structured errors so the',
    'plan can be refined before execution.',
  ].join('\n');
}

// Lossless-JSON projection for tool results (masks become sorted voxel arrays).
export function toLosslessJson(value) {
  if (value instanceof Set) return [...value].sort();
  if (Array.isArray(value)) return value.map(toLosslessJson);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = toLosslessJson(value[key]);
    return out;
  }
  if (value === undefined) return null;
  return value;
}

// Service factory shared by apply() and the unit tests (no ctx required).
export function createPlanExecuteService(config = {}) {
  const orderTemplate = Array.isArray(config.orderTemplate) && config.orderTemplate.length > 0
    ? [...config.orderTemplate]
    : [...DEFAULT_ORDER_TEMPLATE];
  const schema = config.schema ?? DEFAULT_PLAN_SCHEMA;
  const allowedOps = config.allowedOps ? new Set(config.allowedOps) : null;
  const maxRefineRounds = normalizeRounds(config.maxRefineRounds, DEFAULT_MAX_REFINE_ROUNDS);
  const executors = { ...(config.executors ?? {}) };

  const service = {
    name: SERVICE_KEY,
    orderTemplate,
    schema,
    maxRefineRounds,
    listExecutors() { return Object.keys(executors); },
    registerExecutor(op, fn) {
      if (typeof op !== 'string' || op.length === 0) throw new TypeError('executor op must be a non-empty string');
      if (typeof fn !== 'function') throw new TypeError('executor must be a function');
      executors[op] = fn;
    },
    validatePlan(plan) { return validatePlan(plan, schema, allowedOps); },
    buildOrderPrompt() { return buildOrderPrompt(orderTemplate); },
    async execute(plan, options = {}) {
      const errors = validatePlan(plan, schema, allowedOps);
      if (errors.length > 0) throw new Error(`invalid plan: ${JSON.stringify(errors)}`);
      return executePlan(plan, executors, {
        postProcess: options.postProcess !== false,
        minNeighbours: options.minNeighbours,
      });
    },
    async run(input = {}) {
      return planAndExecute({
        ...input,
        schema,
        allowedOps,
        maxRefineRounds: normalizeRounds(input.maxRefineRounds, maxRefineRounds),
        executors: { ...executors, ...(input.executors ?? {}) },
      });
    },
  };
  return service;
}

// Model-visible wiring of the same plan/execute algorithm. Validation failures
// are normal tool content (not thrown) so the model can self-refine; a
// conforming plan is dispatched to the host-registered executors.
export function createPlanExecuteTool(service) {
  if (!service || typeof service.validatePlan !== 'function' || typeof service.execute !== 'function') {
    throw new TypeError('createPlanExecuteTool requires the oncoagentPlanExecute service');
  }
  return {
    name: TOOL_NAME,
    description:
      'Validate and deterministically execute an OncoAgent delineation plan: an ordered JSON array '
      + 'of tool calls {id, op, params}. Invalid calls are rejected with structured {path, message} '
      + 'errors so the plan can be refined; a valid plan is dispatched in order to the host tools '
      + '(segment/union/dilate/subtract/...), step outputs are addressable by id through {$ref: id}, '
      + 'and contour smoothing plus hole filling run afterwards. This extension keeps the native '
      + 'Agent loop and never replaces the AgentFactory.',
    parameters: {
      type: 'object',
      properties: {
        plan: {
          type: 'array',
          description: 'Ordered tool-call plan: [{id, op, params?}]. Later steps may use {$ref: id}.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable step id used by later $ref parameters.' },
              op: { type: 'string', description: 'Host tool name, e.g. segment, union, dilate, subtract.' },
              params: { type: 'object', description: 'Tool parameters; may contain {$ref: id} values.' },
            },
            required: ['id', 'op'],
          },
        },
      },
      required: ['plan'],
      additionalProperties: false,
    },
    output: {
      schema: {},
      render(_args, value) {
        const text = value && typeof value.text === 'string' ? value.text : JSON.stringify(value);
        return [{ type: 'text', text }];
      },
    },
    async execute(args) {
      if (!isPlainObject(args)) throw new TypeError(`${TOOL_NAME} arguments must be an object`);
      const errors = service.validatePlan(args.plan);
      if (errors.length > 0) {
        return {
          ok: false,
          status: 'invalid-plan',
          errors,
          text: 'Plan validation failed (invalid schema): '
            + JSON.stringify(errors)
            + '. Refine the plan to the tool-call schema and submit it again.',
        };
      }
      const result = await service.execute(args.plan);
      const outputs = toLosslessJson(result.outputs);
      return {
        ok: true,
        status: 'executed',
        plan: toLosslessJson(result.plan),
        trace: toLosslessJson(result.trace),
        outputs,
        text: 'Plan validated and executed in order: '
          + result.trace.map((step) => `${step.id}(${step.op})`).join(' -> ')
          + '. Contour smoothing and hole filling applied to the resulting masks. '
          + `Outputs: ${JSON.stringify(outputs)}`,
      };
    },
  };
}

// Plugin entry. Registers the extension service, the fixed-order prompt section
// and the model-visible tool; it never calls ctx.agents.setFactory.
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (typeof ctx.provide !== 'function') throw new TypeError('ctx.provide is required');
  const service = createPlanExecuteService(config);
  ctx.provide(SERVICE_KEY, service);
  ctx.systemPrompt.section({
    name: PROMPT_SECTION,
    order: 40,
    text: service.buildOrderPrompt(),
  });
  ctx.tools.register(createPlanExecuteTool(service));
  return service;
}

export default { name, inject, apply };