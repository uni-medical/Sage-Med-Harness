// LOCKED: false
export const name = 'final-input-selection';
export const inject = ['systemPrompt'];
export const serviceName = 'finalInputSelection';

const finalStage = 'finalSynthesis';
const DEFAULT_KEY = '__default__';
const MATERAL_FIELD = {
  low: 'initialResponse',
  moderate: 'conversationHistory',
  high: 'agentReports',
};

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export function normalizeComplexity(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'low' || normalized === 'moderate' || normalized === 'high') return normalized;
  return null;
}

export function normalizeMaterial(value) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value.length > 0 ? [value] : [];
  if (value && typeof value === 'object' && typeof value.length === 'number') {
    const out = [];
    for (const item of value) {
      if (typeof item !== 'string') throw new TypeError('material items must be strings');
      if (item.length > 0) out.push(item);
    }
    return out;
  }
  throw new TypeError('material must be a string or array of strings');
}

export function selectFinalInputs(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { active: false, selectedType: null, materials: [], reason: 'invalid-state' };
  }
  if (state.stage !== finalStage) {
    return { active: false, selectedType: null, materials: [], reason: 'not-final-synthesis' };
  }
  const complexity = normalizeComplexity(state.complexity);
  if (!complexity) {
    return { active: false, selectedType: null, materials: [], reason: 'unsupported-complexity', missingField: 'complexity' };
  }
  let field = MATERAL_FIELD[complexity];
  if (complexity === 'moderate' && state[field] === undefined) {
    const alternate = field === 'conversationHistory' ? 'convesationHistory' : 'conversationHistory';
    if (state[alternate] !== undefined) field = alternate;
  }
  let materials;
  try {
    materials = normalizeMaterial(state[field]);
  } catch {
    return { active: false, selectedType: complexity, materials: [], reason: 'invalid-material', missingField: field };
  }
  if (materials.length === 0) {
    return { active: false, selectedType: complexity, materials: [], reason: 'missing-material', missingField: field };
  }
  return { active: true, selectedType: complexity, materials, reason: 'selected' };
}

export function renderSelection(selection) {
  if (!selection || selection.active !== true) return '';
  const materials = Array.isArray(selection.materials) ? selection.materials : [];
  if (materials.length === 0) return '';
  const field = MATERAL_FIELD[selection.selectedType] ?? 'material';
  const lines = [
    '[finalInputSelection:start]',
    'Final synthesis input set (complexity=' + selection.selectedType + ', source=' + field + ')',
  ];
  for (let i = 0; i < materials.length; i += 1) {
    lines.push('[' + (i + 1) + '] ' + materials[i]);
  }
  lines.push('[finalInputSelection:end]');
  return lines.join('\n');
}

export function renderFinalInputs(state) {
  return renderSelection(selectFinalInputs(state));
}

export function createFinalInputSelectionService() {
  const states = new Map();

  const keyFor = (sessionId) => {
    if (sessionId === undefined || sessionId === null || sessionId === '') return DEFAULT_KEY;
    if (typeof sessionId !== 'string') throw new TypeError('sessionId must be a string');
    return 'session:' + sessionId;
  };

  const selection = (sessionId) => selectFinalInputs(states.get(keyFor(sessionId)));

  const configure = (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('configure input must be an object');
    }
    const sessionId = input.sessionId;
    const key = keyFor(sessionId);
    const next = { ...(states.get(key) ?? {}) };

    if (hasOwn(input, 'stage')) {
      if (input.stage === null) delete next.stage;
      else if (typeof input.stage !== 'string') throw new TypeError('stage must be a string');
      else next.stage = input.stage;
    }

    if (hasOwn(input, 'complexity')) {
      if (input.complexity === null) delete next.complexity;
      else {
        const complexity = normalizeComplexity(input.complexity);
        if (!complexity) throw new RangeError('complexity must be low, moderate or high');
        next.complexity = complexity;
      }
    }

    for (const field of ['initialResponse', 'conversationHistory', 'agentReports']) {
      if (!hasOwn(input, field)) continue;
      if (input[field] === null) delete next[field];
      else next[field] = normalizeMaterial(input[field]);
    }

    for (const aliasField of ['conversationHistory', 'convesationHistory']) {
      if (!hasOwn(input, aliasField)) continue;
      if (input[aliasField] === null) delete next[aliasField];
      else next[aliasField] = normalizeMaterial(input[aliasField]);
    }
    states.set(key, next);
    return { ok: true, sessionKey: key, selection: selectFinalInputs(next) };
  };

  const clear = (sessionId) => states.delete(keyFor(sessionId));
  const render = (sessionId) => renderSelection(selectFinalInputs(states.get(keyFor(sessionId))));
  const dispose = () => states.clear();

  return { configure, clear, selection, render, dispose };
}

function sessionIdFromAssemble(assembleCtx) {
  const ids = [
    assembleCtx?.session?.id,
    assembleCtx?.sessionId,
    assembleCtx?.session?.sessionId,
    assembleCtx?.agent?.session?.id,
  ];
  for (const id of ids) {
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  const service = createFinalInputSelectionService();
  ctx.provide(serviceName, service);
  ctx.systemPrompt.section({
    name: 'finalInputSelection.prompt',
    order: 50,
    text: (assembleCtx) => service.render(sessionIdFromAssemble(assembleCtx)),
  });
  ctx.effect(() => () => {
    service.dispose();
  });
}