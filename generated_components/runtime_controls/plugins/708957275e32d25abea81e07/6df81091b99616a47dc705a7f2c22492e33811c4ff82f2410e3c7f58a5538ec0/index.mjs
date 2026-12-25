// LOCKED: false
export const name = 'arc-conflict-memory';
export const inject = ['systemPrompt'];

export const SERVICE_NAME = 'arcConflictMemory';
const SECTION_NAME = 'arcConflictMemory:dynamic-note';
const DEFAULT_KEY = 'default';
export const DEFAULT_CONFIG = { conflictBonus: 1.0, conflictPenalty: 1.0 };

function normaliseText(value) {
  return String(value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function findMatchingZones(query, triggerPhrases) {
  if (typeof query !== 'string') {
    throw new TypeError('query must be a string');
  }
  if (!isPlainObject(triggerPhrases)) {
    throw new TypeError('triggerPhrases must be an object mapping zone names to phrase arrays');
  }
  const text = normaliseText(query);
  const matched = [];
  for (const zoneName of Object.keys(triggerPhrases)) {
    const phrases = triggerPhrases[zoneName];
    if (!Array.isArray(phrases)) {
      throw new TypeError(`triggerPhrases[${zoneName}] must be an array`);
    }
    const normalised = phrases.map((phrase) => {
      if (typeof phrase !== 'string' || normaliseText(phrase) === '') {
        throw new TypeError(`triggerPhrases[${zoneName}] must contain non-empty strings`);
      }
      return normaliseText(phrase);
    });
    if (normalised.some((phrase) => text.includes(phrase))) {
      matched.push(zoneName);
    }
  }
  return matched;
}

function validateChunks(chunks) {
  if (!Array.isArray(chunks)) {
    throw new TypeError('chunks must be an array');
  }
  for (const [index, chunk] of chunks.entries()) {
    if (!isPlainObject(chunk)) {
      throw new TypeError(`chunks[${index}] must be an object`);
    }
    if (typeof chunk.sourceId !== 'string' || chunk.sourceId.trim() === '') {
      throw new TypeError(`chunks[${index}].sourceId must be a non-empty string`);
    }
    if (typeof chunk.baseScore !== 'number' || !Number.isFinite(chunk.baseScore)) {
      throw new TypeError(`chunks[${index}].baseScore must be a finite number`);
    }
    if (chunk.conflictAnnotation !== undefined && typeof chunk.conflictAnnotation !== 'boolean') {
      throw new TypeError(`chunks[${index}].conflictAnnotation must be a boolean when present`);
    }
  }
}

function validateRegistry(conflictRegistry) {
  if (!isPlainObject(conflictRegistry)) {
    throw new TypeError('conflictRegistry must be an object keyed by sourceId');
  }
  for (const sourceId of Object.keys(conflictRegistry)) {
    if (sourceId.trim() === '') {
      throw new TypeError('conflictRegistry sourceId keys must be non-empty');
    }
    const entry = conflictRegistry[sourceId];
    if (!isPlainObject(entry)) {
      throw new TypeError(`conflictRegistry[${sourceId}] must be an object`);
    }
    if (typeof entry.direction !== 'string' || entry.direction.trim() === '') {
      throw new TypeError(`conflictRegistry[${sourceId}].direction must be a non-empty string`);
    }
    if (entry.stance !== undefined && typeof entry.stance !== 'string') {
      throw new TypeError(`conflictRegistry[${sourceId}].stance must be a string when present`);
    }
  }
}

function resolveOptions(options) {
  if (options !== undefined && !isPlainObject(options)) {
    throw new TypeError('options must be an object when provided');
  }
  const bonus = options?.conflictBonus ?? DEFAULT_CONFIG.conflictBonus;
  const penalty = options?.conflictPenalty ?? DEFAULT_CONFIG.conflictPenalty;
  if (typeof bonus !== 'number' || !Number.isFinite(bonus) || bonus < 0) {
    throw new TypeError('conflictBonus must be a finite non-negative number');
  }
  if (typeof penalty !== 'number' || !Number.isFinite(penalty) || penalty < 0) {
    throw new TypeError('conflictPenalty must be a finite non-negative number');
  }
  return { bonus, penalty };
}

function buildNote(status, zones, directionEntries) {
  const zoneText = zones.join(', ');
  const directionText = directionEntries.map(([sourceId, direction]) => `${sourceId}: ${direction}`).join('; ');
  if (status === 'conflict') {
    return `[Conflict declaration] Registered retrieved sources disagree for triggered conflict zone(s): ${zoneText} (${directionText}). You must explicitly attribute conflicting claims to each source (dual-attribution) and state the disagreement.`;
  }
  return `[Consensus note] All registered retrieved sources share the same broad stance direction for triggered conflict zone(s): ${zoneText} (${directionText}).`;
}

export function evaluateConflictContext(input, options) {
  if (!isPlainObject(input)) {
    throw new TypeError('input must be an object');
  }
  const { query, chunks, triggerPhrases } = input;
  const conflictRegistry = input.conflictRegistry ?? input.confictRegistry;
  const confictRegistry = conflictRegistry;
  const triggeredZones = findMatchingZones(query, triggerPhrases);
  validateChunks(chunks);
  validateRegistry(confictRegistry);
  const { bonus, penalty } = resolveOptions(options);
  const sourceDirections = new Map();
  if (triggeredZones.length > 0) {
    for (const chunk of chunks) {
      if (sourceDirections.has(chunk.sourceId)) continue;
      if (!Object.prototype.hasOwnProperty.call(confictRegistry, chunk.sourceId)) continue;
      const entry = confictRegistry[chunk.sourceId];
      sourceDirections.set(chunk.sourceId, entry.direction.trim());
    }
  }
  const directions = [...new Set(sourceDirections.values())];
  let status;
  let note = '';
  let deltaFor;
  if (triggeredZones.length === 0) {
    status = 'no-trigger';
    deltaFor = (chunk) => chunk.conflictAnnotation === true ? -penalty : 0;
  } else if (directions.length > 1) {
    status = 'conflict';
    note = buildNote('conflict', triggeredZones, [...sourceDirections.entries()]);
    deltaFor = (chunk) => chunk.conflictAnnotation === true ? bonus : 0;
  } else if (directions.length === 1) {
    status = 'consensus';
    note = buildNote('consensus', triggeredZones, [...sourceDirections.entries()]);
    deltaFor = () => 0;
  } else {
    status = 'unresolved';
    deltaFor = () => 0;
  }
  const ordered = chunks.map((chunk, index) => {
    const adjustedScore = chunk.baseScore + deltaFor(chunk);
    return { chunk, index, adjustedScore };
  }).sort((a, b) => {
    const scoreDifference = b.adjustedScore - a.adjustedScore;
    return scoreDifference !== 0 ? scoreDifference : a.index - b.index;
  });
  const adjustedEvidence = ordered.map((item) => ({ ...item.chunk, adjustedScore: item.adjustedScore }));
  return {
    status,
    triggeredZones,
    sourceDirections: Object.fromEntries(sourceDirections),
    adjustedEvidence,
    note
  };
}

function resolveScope(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (isPlainObject(value)) {
    const candidate = value.scope ?? value.sessionId ?? value.session?.id ?? value.agent?.session?.id;
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return DEFAULT_KEY;
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function scopeKeyOf(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (!isPlainObject(value)) return DEFAULT_KEY;
  const agent = value.agent;
  const session = value.session;
  const candidates = [
    agent?.session?.id,
    agent?.sessionId,
    agent?.id,
    typeof agent?.session === 'string' ? agent.session : undefined,
    typeof session === 'string' ? session : session?.id,
    value.sessionId,
    value.agentId,
    value['scope'],
    value['scouse']
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return DEFAULT_KEY;
}

export function apply(ctx, config = {}) {
  const bonus = numberOr(config?.conflictBonus, DEFAULT_CONFIG.conflictBonus);
  const penalty = numberOr(config?.conflictPenalty, DEFAULT_CONFIG.conflictPenalty);
  const order = typeof config?.order === 'number' && Number.isFinite(config.order) ? config.order : 40;
  const state = new Map();
  let lastScope = null;
  const service = {
    processQuery(input) {
      const plan = evaluateConflictContext(input, { conflictBonus: bonus, conflictPenalty: penalty });
      const scopeKey = scopeKeyOf(input);
      state.set(scopeKey, plan);
      lastScope = scopeKey;
      return plan;
    },
    getPlan(scope) {
      return state.get(scopeKeyOf(scope)) ?? null;
    },
    clear(scope) {
      if (scope === undefined) {
        state.clear();
        lastScope = null;
      } else {
        state.delete(scopeKeyOf(scope));
      }
    }
  };
  ctx.provide(SERVICE_NAME, service);
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text: (assembleCtx) => {
      const requestedScope = scopeKeyOf(assembleCtx);
      let plan = state.get(requestedScope);
      if (plan === undefined && requestedScope === DEFAULT_KEY && lastScope !== null) {
        plan = state.get(lastScope);
      }
      return plan && typeof plan.note === 'string' ? plan.note : '';
    }
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { state.clear(); });
  }
}
