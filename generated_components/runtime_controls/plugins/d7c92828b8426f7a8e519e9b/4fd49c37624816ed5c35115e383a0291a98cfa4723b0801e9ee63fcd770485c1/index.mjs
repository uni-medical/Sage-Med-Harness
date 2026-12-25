// LOCKED: false
export const name = 'mask-legal-action-sampling';
export const inject = ['agents', 'tools'];

const DEFAULT_EARLY_EXIT = { earlyExit: true };

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonic(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonic(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonic(value[key])).join(',') + '}';
}

function parseCandidates(weights) {
  if (!Array.isArray(weights) || weights.length === 0) {
    throw Error('weights must be a non-empty array');
  }
  const candidates = [];
  const seen = new Set();
  for (let index = 0; index < weights.length; index += 1) {
    const item = weights[index];
    if (!isPlainObject(item)) {
      throw Error(`weights[${index}] must be an object`);
    }
    if (!isPlainObject(item.action)) {
      throw Error(`weights[${index}].action must be an object`);
    }
    if (typeof item.weight !== 'number' || !Number.isFinite(item.weight) || item.weight < 0) {
      throw Error(`weights[${index}].weight must be a non-negative finite number`);
    }
    const key = canonic(item.action);
    if (seen.has(key)) {
      throw Error(`weights[${index}] duplicates an existing action`);
    }
    seen.add(key);
    candidates.push({ action: item.action, weight: item.weight, key });
  }
  return candidates;
}

export function computeLegalActionKeys(state, edges, weights, earlyExitAction = DEFAULT_EARLY_EXIT) {
  if (!isPlainObject(state) || typeof state.currentContainer !== 'string' || state.currentContainer.length === 0) {
    throw Error('state.currentContainer must be a non-empty string');
  }
  if (!Array.isArray(edges)) {
    throw Error('edges must be an array');
  }
  const reachableContainers = new Set();
  for (let index = 0; index < edges.length; index += 1) {
    const edge = edges[index];
    if (!isPlainObject(edge)) {
      throw Error(`edges[${index}] must be an object`);
    }
    if (typeof edge.from !== 'string' || edge.from.length === 0) {
      throw Error(`edges[${index}].from must be a non-empty string`);
    }
    if (typeof edge.to !== 'string' || edge.to.length === 0) {
      throw Error(`edges[${index}].to must be a non-empty string`);
    }
    if (edge.from === state.currentContainer) {
      reachableContainers.add(edge.to);
    }
  }
  if (!isPlainObject(earlyExitAction)) {
    throw Error('earlyExitAction must be an object');
  }
  const earlyExitKey = canonic(earlyExitAction);
  const candidates = parseCandidates(weights);
  const keys = [];
  for (const candidate of candidates) {
    const action = candidate.action;
    if (candidate.key === earlyExitKey) {
      keys.push(candidate.key);
    } else if (
      typeof action.container === 'string' && action.container.length > 0 &&
      typeof action.tool === 'string' && action.tool.length > 0 &&
      reachableContainers.has(action.container)
    ) {
      keys.push(candidate.key);
    }
  }
  return keys;
}

export function buildDistribution(weights, legalKeys, applyMask = true) {
  if (typeof applyMask !== 'boolean') {
    throw Error('applyMask must be a boolean');
  }
  const candidates = parseCandidates(weights);
  const legalSet = applyMask
    ? (legalKeys instanceof Set ? legalKeys : new Set(legalKeys ?? []))
    : new Set();
  let total = 0;
  const weighted = candidates.map((candidate) => {
    const effectiveWeight = applyMask && !legalSet.has(candidate.key) ? 0 : candidate.weight;
    total += effectiveWeight;
    return { action: candidate.action, effectiveWeight };
  });
  if (!(total > 0)) {
    throw Error('no positive-weight candidate is legal');
  }
  return weighted.map((entry) => ({
    action: entry.action,
    probability: entry.effectiveWeight / total
  }));
}

function cryptoRandomUniform() {
  const uuid = globalThis.crypto.randomUUID();
  if (typeof uuid !== 'string') {
    throw Error('host randomUUID returned a non-string value');
  }
  const hex = uuid.replace(/-/g, '').slice(0, 13);
  const value = Number.parseInt(hex, 16);
  if (!Number.isFinite(value)) {
    throw Error('host randomUUID could not be parsed');
  }
  return value / 0x10000000000000;
}

export function sampleDistribution(distribution, random = cryptoRandomUniform) {
  if (!Array.isArray(distribution) || distribution.length === 0) {
    throw Error('distribution must be a non-empty array');
  }
  if (typeof random !== 'function') {
    throw Error('random must be a function');
  }
  let total = 0;
  for (const row of distribution) {
    if (!isPlainObject(row) || !isPlainObject(row.action)) {
      throw Error('distribution entry is invalid');
    }
    if (typeof row.probability !== 'number' || !Number.isFinite(row.probability) || row.probability < 0) {
      throw Error('distribution probability must be a non-negative finite number');
    }
    total += row.probability;
  }
  if (!(total > 0)) {
    throw Error('distribution has no positive probability');
  }
  const draw = random();
  if (typeof draw !== 'number' || !Number.isFinite(draw) || draw < 0 || draw >= 1) {
    throw Error('random draw must be in [0, 1)');
  }
  let cumulative = 0;
  let lastPositive = null;
  for (const row of distribution) {
    if (row.probability <= 0) continue;
    lastPositive = row;
    cumulative += row.probability / total;
    if (draw < cumulative) {
      return { action: row.action, probability: row.probability / total };
    }
  }
  return { action: lastPositive.action, probability: lastPositive.probability / total };
}

export function selectLegalAction(input) {
  if (!isPlainObject(input)) {
    throw Error('input must be an object');
  }
  const earlyExitAction = input.earlyExitAction === undefined ? DEFAULT_EARLY_EXIT : input.earlyExitAction;
  const maskEnabled = input.maskEnabled === undefined ? true : input.maskEnabled;
  if (typeof maskEnabled !== 'boolean') {
    throw Error('maskEnabled must be a boolean');
  }
  const legalKeys = computeLegalActionKeys(input.state, input.edges, input.weights, earlyExitAction);
  const distribution = buildDistribution(input.weights, legalKeys, maskEnabled);
  let random = cryptoRandomUniform;
  if (input.draw !== undefined) {
    if (typeof input.draw !== 'number' || !Number.isFinite(input.draw) || input.draw < 0 || input.draw >= 1) {
      throw Error('draw must be in [0, 1)');
    }
    const draw = input.draw;
    random = () => draw;
  }
  const selected = sampleDistribution(distribution, random);
  return { action: selected.action, probability: selected.probability, distribution };
}

function toPickerInput(input) {
  if (!isPlainObject(input)) {
    throw Error('input must be an object');
  }
  const request = { state: input.state, edges: input.edges, weights: input.weights };
  if (input.earlyExitAction !== undefined) request.earlyExitAction = input.earlyExitAction;
  if (input.maskEnabled !== undefined) request.maskEnabled = input.maskEnabled;
  if (input.draw !== undefined) request.draw = input.draw;
  return request;
}

export function apply(ctx, config = {}) {
  const pick = (input) => selectLegalAction(toPickerInput(input));
  ctx.provide('maskLegalAction', { select: pick });
  ctx.tools.register({
    name: 'mask_legal_action_sample',
    description: 'Mask infeasible transitions in synthetic supernet G before normalizing candidate action weights, then sample one action from A(s_t) plus EARLY EXIT.',
    parameters: {
      type: 'object',
      properties: {
        state: {
          type: 'object',
          properties: {
            currentContainer: { type: 'string', description: 'Current container v_t.' }
          },
          required: ['currentContainer']
        },
        edges: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' }
            },
            required: ['from', 'to']
          }
        },
        weights: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: { type: 'object' },
              weight: { type: 'number' }
            },
            required: ['action', 'weight']
          }
        },
        earlyExitAction: { type: 'object', description: 'EARLY EXIT action identifier object; defaults to { earlyExit: true }.' },
        maskEnabled: { type: 'boolean', description: 'When false, turns off legal-action masking for negative control; defaults to true.' },
        draw: { type: 'number', description: 'Optional uniform draw in [0, 1) for deterministic verification.' }
      },
      required: ['state', 'edges', 'weights']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => pick(args)
  });
  ctx.on('agent/created', ({ agent }) => {
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) {
      return;
    }
    try {
      Object.defineProperty(agent, 'maskLegalActionSample', {
        value: (input) => pick(input),
        configurable: true,
        enumerable: false,
        writable: false
      });
    } catch {
      void 0;
    }
  }, { global: true });
}