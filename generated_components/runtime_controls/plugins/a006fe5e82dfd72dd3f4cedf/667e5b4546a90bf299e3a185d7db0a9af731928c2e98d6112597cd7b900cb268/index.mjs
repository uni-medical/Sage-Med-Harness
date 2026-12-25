// LOCKED: false
export const name = 'exemplar-memory-curation';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_SESSION_KEY = '__default__';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function readSessionKey(source) {
  if (typeof source === 'string' && source.length > 0) return source;
  if (!isRecord(source)) return DEFAULT_SESSION_KEY;
  const agent = isRecord(source.agent) ? source.agent : null;
  const session = isRecord(source.session) ? source.session : null;
  const candidates = [
    agent ? agent.id : undefined,
    agent ? agent.sessionId : undefined,
    session ? session.id : undefined,
    session ? session.sessionId : undefined,
    agent && isRecord(agent.session) ? agent.session.id : undefined,
    agent && isRecord(agent.session) ? agent.session.sessionId : undefined,
    agent && typeof agent.session === 'string' ? agent.session : undefined,
    typeof source.session === 'string' ? source.session : undefined,
    typeof source.sessionId === 'string' ? source.sessionId : undefined
  ];
  for (const id of candidates) {
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return DEFAULT_SESSION_KEY;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map((entry) => canonicalJson(entry)).join(',') + ']';
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  return 'null';
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    for (const tag of tags) {
      if (typeof tag !== 'string' || tag.length === 0) return null;
    }
    return { value: tags.slice() };
  }
  if (isRecord(tags)) {
    const result = {};
    for (const key of Object.keys(tags)) {
      if (typeof tags[key] !== 'boolean') return null;
      result[key] = tags[key];
    }
    return { value: result };
  }
  return null;
}

function sameMemoryItem(left, right) {
  return left.taskType === right.taskType &&
    left.specialization === right.specialization &&
    left.cue === right.cue &&
    left.report === right.report &&
    canonicalJson(left.tags) === canonicalJson(right.tags);
}

function validateCurationInput(input) {
  if (!isRecord(input)) return ['input'];
  const invalid = [];
  if (typeof input.taskType !== 'string') invalid.push('taskType');
  if (typeof input.specialization !== 'string') invalid.push('specialization');
  if (typeof input.query !== 'string') invalid.push('query');
  if (input.patientContext === undefined) invalid.push('patientContext');
  if (input.metadata === undefined) invalid.push('metadata');
  if (typeof input.finalReport !== 'string') invalid.push('finalReport');
  if (typeof input.highQuality !== 'boolean') invalid.push('highQuality');
  if (typeof input.systemError !== 'boolean') invalid.push('systemError');
  return invalid;
}

export function shouldCurate(highQuality, systemError) {
  return highQuality === true && systemError === false;
}

export function curateExemplar(state, input, options = {}) {
  if (!isRecord(state) || !Array.isArray(state.items)) throw new TypeError('Invalid memory state');
  const invalidInput = validateCurationInput(input);
  if (invalidInput.length > 0) throw new TypeError('Invalid curration input: ' + invalidInput.join(', '));
  const opts = isRecord(options) ? options : {};
  const items = state.items;
  if (!shouldCurate(input.highQuality, input.systemError)) {
    return {
      state: { items: items.slice() },
      result: { curated: false, added: false, reason: 'condition_not_met', memorySize: items.length }
    };
  }
  const missing = [];
  let rawCue;
  if (opts.cue !== undefined) {
    rawCue = opts.cue;
  } else if (typeof opts.cueFn === 'function') {
    rawCue = opts.cueFn(input.taskType, input.specialization, input.query, input.patientContext, input.metadata, input.finalReport);
  } else {
    missing.push('cue');
  }
  let rawTags;
  if (opts.tags !== undefined) {
    rawTags = opts.tags;
  } else if (typeof opts.tagFn === 'function') {
    rawTags = opts.tagFn(input.finalReport);
  } else {
    missing.push('tag');
  }
  if (missing.length > 0) {
    return {
      state: { items: items.slice() },
      result: { curated: false, added: false, reason: 'missing_configuration', missing, memorySize: items.length }
    };
  }
  const invalidConfig = [];
  if (typeof rawCue !== 'string' || rawCue.trim().length === 0) invalidConfig.push('cue');
  const normalized = normalizeTags(rawTags);
  if (!normalized) invalidConfig.push('tag');
  if (invalidConfig.length > 0) {
    return {
      state: { items: items.slice() },
      result: { curated: false, added: false, reason: 'invalid_configuration_value', invalid: invalidConfig, memorySize: items.length }
    };
  }
  const item = {
    taskType: input.taskType,
    specialization: input.specialization,
    cue: rawCue,
    report: input.finalReport,
    tags: normalized.value
  };
  let existing = -1;
  for (let index = 0; index < items.length; index += 1) {
    if (sameMemoryItem(items[index], item)) {
      existing = index;
      break;
    }
  }
  const nextItems = existing >= 0 ? items.slice() : items.concat([item]);
  return {
    state: { items: nextItems },
    result: {
      curated: true,
      added: existing < 0,
      item,
      memorySize: nextItems.length
    }
  };
}

export function selectTopK(state, query, options = {}) {
  if (!isRecord(state) || !Array.isArray(state.items)) throw new TypeError('Invalid memory state');
  if (!isRecord(query)) throw new TypeError('Invalid retrieval query');
  const invalidQuery = [];
  if (typeof query.taskType !== 'string') invalidQuery.push('taskType');
  if (typeof query.specialization !== 'string') invalidQuery.push('specialization');
  if (typeof query.cue !== 'string') invalidQuery.push('cue');
  if (typeof query.topK !== 'number' || query.topK % 1 !== 0 || query.topK < 1) invalidQuery.push('topK');
  if (invalidQuery.length > 0) throw new TypeError('Invalid retrieval query: ' + invalidQuery.join(', '));
  const opts = isRecord(options) ? options : {};
  const items = state.items;
  const eligible = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (isRecord(item) && item.taskType === query.taskType && item.specialization === query.specialization) {
      eligible.push(index);
    }
  }
  if (eligible.length === 0) {
    return { ok: true, selected: [], memorySize: items.length };
  }
  let scores = null;
  if (opts.scores !== undefined) {
    if (!Array.isArray(opts.scores) || opts.scores.length !== eligible.length || !opts.scores.every(isFiniteNumber)) {
      return { ok: false, selected: [], reason: 'invalid_configuration_value', invalid: ['scores'], memorySize: items.length };
    }
    scores = opts.scores;
  } else if (typeof opts.scoreFn !== 'function') {
    return { ok: false, selected: [], reason: 'missing_configuration', missing: ['score'], memorySize: items.length };
  }
  const scored = [];
  for (let slot = 0; slot < eligible.length; slot += 1) {
    const itemIndex = eligible[slot];
    const score = scores ? scores[slot] : opts.scoreFn(query.cue, query.taskType, query.specialization, items[itemIndex], itemIndex);
    if (!isFiniteNumber(score)) {
      return { ok: false, selected: [], reason: 'invalid_configuration_value', invalid: ['score'], memorySize: items.length };
    }
    scored.push({ index: itemIndex, score, item: items[itemIndex] });
  }
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return {
    ok: true,
    selected: scored.slice(0, query.topK).map((entry) => entry.item),
    memorySize: items.length
  };
}

function tagText(tags) {
  if (Array.isArray(tags)) return tags.join(', ');
  if (isRecord(tags)) return Object.keys(tags).filter((key) => tags[key]).join(', ');
  return '';
}

export function formatFewShot(exemplars) {
  if (!Array.isArray(exemplars) || exemplars.length === 0) return '';
  const lines = exemplars.map((item, index) => {
    return `${index + 1}. taskType=${item.taskType}; specialization=${item.specialization}; cue=${item.cue}; tags=[${tagText(item.tags)}]; report=${item.report}`;
  });
  return 'Exemplar memory (few-shot exemplars selected by TopK(c,t,s)):\n' + lines.join('\n');
}

export function apply(ctx, config = {}) {
  const cfg = isRecord(config) ? config : {};
  const cueFn = typeof cfg.cue === 'function' ? cfg.cue : null;
  const tagFn = typeof cfg.tag === 'function' ? cfg.tag : null;
  const scoreFn = typeof cfg.score === 'function' ? cfg.score : null;
  let memory = { items: [] };
  const selectedByKey = new Map();

  function curationOptions(args) {
    const options = {};
    if (args.cue !== undefined) options.cue = args.cue;
    else if (cueFn) options.cueFn = cueFn;
    if (args.tags !== undefined) options.tags = args.tags;
    else if (tagFn) options.tagFn = tagFn;
    return options;
  }

  function retrievalOptions(args) {
    const options = {};
    if (args.scores !== undefined) options.scores = args.scores;
    else if (scoreFn) options.scoreFn = scoreFn;
    return options;
  }

  ctx.tools.register({
    name: 'exemplar_memory_curate',
    description: 'Curation entry for exemlar memory. Only when highQuality=true and systemError=false, obtains c_new from configured cue g or explicit cue, obtains tags_new from configured tag tau or explicit tags, forms m_new=(taskType,specialization,c_new,r_hat,tags_new), and updates M=M union {m_new}.',
    parameters: {
      type: 'object',
      properties: {
        taskType: { type: 'string' },
        specialization: { type: 'string' },
        query: { type: 'string' },
        patientContext: {},
        metadata: {},
        finalReport: { type: 'string' },
        highQuality: { type: 'boolean' },
        systemError: { type: 'boolean' },
        cue: { type: 'string' },
        tags: {}
      },
      required: ['taskType', 'specialization', 'query', 'patientContext', 'metadata', 'finalReport', 'highQuality', 'systemError']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const outcome = curateExemplar(memory, args, curationOptions(args));
      memory = outcome.state;
      return outcome.result;
    }
  });

  ctx.tools.register({
    name: 'exemplar_memory_retrieve',
    description: 'Selects at most topK few-shot exemplars from M for taskType/specialization and query cue c via configured score or explicit scores. Stores the selection for the current session/default store so the systemPrompt section injects it.',
    parameters: {
      type: 'object',
      properties: {
        taskType: { type: 'string' },
        specialization: { type: 'string' },
        cue: { type: 'string' },
        topK: { type: 'integer', minimum: 1 },
        scores: { type: 'array', items: { type: 'number' } }
      },
      required: ['taskType', 'specialization', 'cue', 'topK']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionKey = readSessionKey(exec);
      const query = {
        taskType: args.taskType,
        specialization: args.specialization,
        cue: args.cue,
        topK: args.topK
      };
      const outcome = selectTopK(memory, query, retrievalOptions(args));
      const selected = outcome.ok ? outcome.selected : [];
      selectedByKey.set(sessionKey, selected);
      selectedByKey.set(DEFAULT_SESSION_KEY, selected);
      return {
        ok: outcome.ok,
        selected,
        reason: outcome.ok ? null : outcome.reason,
        missing: outcome.missing ?? null,
        invalid: outcome.invalid ?? null,
        memorySize: memory.items.length
      };
    }
  });

  ctx.systemPrompt.section({
    name: 'exemplar-memory-curation-fewshot',
    order: typeof cfg.sectionOrder === 'number' ? cfg.sectionOrder : 100,
    text: (assembleCtx) => {
      const key = readSessionKey(assembleCtx);
      const selected = selectedByKey.get(key);
      if (!selected || selected.length === 0) return '';
      return formatFewShot(selected);
    }
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      return () => {
        selectedByKey.clear();
        memory = { items: [] };
      };
    });
  }
}
