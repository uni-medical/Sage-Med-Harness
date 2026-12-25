// LOCKED: false
/**
 * @typedef {object} TaggedParameter
 * @property {string} name
 * @property {*} value
 * @property {string} proenanceTag - device-verified | patient-reported | EHR-derived | inferred
 */

export const name = 'veritas-provenance-context-filter';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'veritasProvenanceFilterContext';
export const VALID_PROVENANCE_TAGS = ['device-verified', 'patient-reported', 'EHR-derived', 'inferred'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasKey(object, key) {
  return Object.keys(object).includes(key);
}

export function parseProvenanceParameters(rawParameters) {
  let input = rawParameters;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch (error) {
      throw new Error('parameters 必须是数组或可解析为数组的 JSON 字符串: ' + error.message);
    }
  }
  if (!Array.isArray(input)) {
    throw new Error('parameters 必须是数组');
  }
  const validated = [];
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!isObject(item)) {
      throw new Error('parameters[' + index + '] 必须是对象');
    }
    if (typeof item.name !== 'string' || item.name.trim().length === 0) {
      throw new Error('parameters[' + index + '].name 必须是非空字符串');
    }
    if (!hasKey(item, 'value')) {
      throw new Error('parameters[' + index + '] 缺少 value');
    }
    const tag = item.provenanceTag;
    if (typeof tag !== 'string' || !VALID_PROVENANCE_TAGS.includes(tag)) {
      throw new Error('parameters[' + index + '].provenanceTag 必须是 ' + VALID_PROVENANCE_TAGS.join('、') + ' 之一；原文未定义缺标签或未知标签时的放行/排除规则');
    }
    validated.push(Object.assign({}, item));
  }
  return validated;
}

function keepNonInferred(items) {
  return items.filter((item) => item.provenanceTag !== 'inferred');
}

function formatValue(value) {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text;
}

function renderFilteredParameters(items) {
  if (items.length === 0) {
    return '';
  }
  const lines = ['[VeritasRecord provenance-filtered context]'];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    lines.push('- ' + item.name + ': ' + formatValue(item.value) + ' [' + item.provenanceTag + ']');
  }
  return lines.join('\n');
}

export function filterProvenanceParameters(rawParameters) {
  return keepNonInferred(parseProvenanceParameters(rawParameters));
}

export function buildFilteredPrompt(rawParameters) {
  return renderFilteredParameters(filterProvenanceParameters(rawParameters));
}

export function createContextStore() {
  return new Map();
}

export function setContextParameters(store, key, rawParameters) {
  const parsed = parseProvenanceParameters(rawParameters);
  store.set(key, parsed);
  return { totalCount: parsed.length, filtered: keepNonInferred(parsed) };
}

export function readContextPrompt(store, key) {
  if (!store.has(key)) {
    return '';
  }
  return renderFilteredParameters(keepNonInferred(store.get(key)));
}

function readSessionId(source) {
  if (source === null || typeof source !== 'object') {
    return null;
  }
  const candidates = [
    source.agent?.session?.id,
    source.agent?.session?.sessionId,
    source.session?.id,
    source.session?.sessionId,
    source.sessionId
  ];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return null;
}

function resolveStoreKey(source) {
  const sessionId = readSessionId(source);
  return sessionId === null ? 'default' : 'session:' + sessionId;
}

export function apply(ctx, config = {}) {
  const store = createContextStore();
  const order = typeof config?.order === 'number' ? config.order : 800;

  ctx.systemPrompt.section({
    name: name + '-context',
    order: order,
    text: (assembleCtx) => readContextPrompt(store, resolveStoreKey(assembleCtx))
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: '将带 proenanceTag 的 VeritasRecord 参数写入上下文前按 provenance tag 过滤：仅保留 device-verified、patient-reported、EHR-derived，排除 inferred（LLM-generated）；校验失败时不更新上下文状态。',
    parameters: {
      type: 'object',
      properties: {
        parameters: {
          description: '带 provenance tag 的参数数组，或该数组的 JSON 字符串；每项必须含 name、value 与 proenanceTag（四类标签之一）。'
        }
      },
      required: ['parameters']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const update = setContextParameters(store, resolveStoreKey(exec), args?.parameters);
      const filtered = update.filtered;
      return {
        filteredParameters: filtered,
        filteredPrompt: renderFilteredParameters(filtered),
        excludedInferredCount: update.totalCount - filtered.length
      };
    }
  });
}