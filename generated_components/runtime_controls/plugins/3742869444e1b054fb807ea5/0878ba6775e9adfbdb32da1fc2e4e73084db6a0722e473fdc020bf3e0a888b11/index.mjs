// LOCKED: false
export const name = 'med-missing-var-conservative-fill';
export const inject = ['systemPrompt'];

const SERVICE_NAME = 'medMissingVarFill';
const SECTION_NAME = 'medMissingVarFill-section';

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function defineData(o, k, v) {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

function cloneJson(value, path, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (JSON.stringify(value) === 'null') throw new Error(`invalid JSON number at ${path}`);
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`cyclic JSON value at ${path}`);
    seen.add(value);
    const out = value.map((item, i) => cloneJson(item, `${path}[${i}]`, seen));
    seen.delete(value);
    return out;
  }
  if (isRecord(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new Error(`non-plain JSON object at ${path}`);
    if (seen.has(value)) throw new Error(`cyclic JSON value at ${path}`);
    seen.add(value);
    const out = {};
    for (const key of Object.keys(value)) defineData(out, key, cloneJson(value[key], `${path}.${key}`, seen));
    seen.delete(value);
    return out;
  }
  throw new Error(`invalid JSON value at ${path}`);
}

function normalizeRequired(required) {
  if (!Array.isArray(required)) throw new Error('invalid synthetic state: required must be an array');
  const out = [];
  const seen = new Set();
  for (const item of required) {
    if (typeof item !== 'string' || item.trim() === '') throw new Error('invalid required variable name');
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function normalizeDetermined(determined) {
  if (!Array.isArray(determined)) throw new Error('invalid synthetic state: determined must be an array');
  const out = [];
  const seen = new Set();
  for (let i = 0; i < determined.length; i += 1) {
    const item = determined[i];
    if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim() === '' || !hasOwn(item, 'value')) {
      throw new Error(`invalid determined variable at index ${i}`);
    }
    if (seen.has(item.name)) throw new Error(`duplicate determined variable: ${item.name}`);
    seen.add(item.name);
    out.push({ name: item.name, value: cloneJson(item.value, `determined[${i}].value`) });
  }
  return out;
}

export function conservariveFill(state, negativeDefaultMap) {
  if (!isRecord(state)) throw new Error('invalid synthetic state: expected object');
  if (!isRecord(negativeDefaultMap)) throw new Error('missing or invalid external policy: negativeDefaultMap');
  const required = normalizeRequired(state.required);
  const determined = normalizeDetermined(state.determined);
  const policy = cloneJson(negativeDefaultMap, 'negativeDefaultMap');
  const decisionInput = {};
  const present = new Set();
  for (const item of determined) {
    present.add(item.name);
    defineData(decisionInput, item.name, item.value);
  }
  const filled = [];
  const unresolved = [];
  for (const variable of required) {
    if (present.has(variable)) continue;
    if (!hasOwn(policy, variable)) {
      unresolved.push(variable);
      continue;
    }
    const defaultValue = policy[variable];
    defineData(decisionInput, variable, defaultValue);
    filled.push({ name: variable, value: defaultValue });
  }
  return { decisionInput, filled, unresolved };
}

export function renderConservatePrompt(result) {
  if (!isRecord(result) || !isRecord(result.decisionInput) || !Array.isArray(result.filled) || !Array.isArray(result.unresolved)) {
    throw new Error('invalid fill result');
  }
  const lines = ['[medMissingVarFill] 执行前缺失变量保守填补上下文'];
  if (result.filled.length > 0) {
    lines.push(`已按外部负向默认映射替换缺失必需变量（不得再由模型任意赋值）: ${JSON.stringify(result.filled)}`);
  } else {
    lines.push('未执行缺失变量默认值替换。');
  }
  if (result.unresolved.length > 0) {
    lines.push(`以下缺失变量未提供外部负向默认映射（不自行补造，需外部策略显式给出）: ${JSON.stringify(result.unresolved)}`);
  }
  lines.push(`送入后续执行步骤的变量输入: ${JSON.stringify(result.decisionInput)}`);
  return lines.join('\n');
}

function resolvePromptScope(assembleCtx) {
  if (!isRecord(assembleCtx)) return 'default';
  if (typeof assembleCtx.sessionId === 'string' && assembleCtx.sessionId.length > 0) return assembleCtx.sessionId;
  const session = assembleCtx.session;
  if (isRecord(session) && typeof session.id === 'string' && session.id.length > 0) return session.id;
  const agent = assembleCtx.agent;
  if (isRecord(agent)) {
    if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId;
    const agentSession = agent.session;
    if (isRecord(agentSession) && typeof agentSession.id === 'string' && agentSession.id.length > 0) return agentSession.id;
  }
  return 'default';
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') throw new Error('systemPrompt service is required');
  if (typeof ctx.provide !== 'function') throw new Error('ctx.provide is required');
  const sessions = new Map();
  const scopeId = (sessionId) => (typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'default');

  const service = {
    setInputs(input) {
      if (!isRecord(input)) throw new Error('invalid input: expected object');
      const sessionId = scopeId(input.sessionId);
      const required = normalizeRequired(input.required);
      const determined = normalizeDetermined(input.determined);
      if (!isRecord(input.negativeDefaultMap)) throw new Error('missing or invalid external policy: negativeDefaultMap');
      const negativeDefaultMap = cloneJson(input.negativeDefaultMap, 'negativeDefaultMap');
      sessions.set(sessionId, { required, determined, negativeDefaultMap });
      return conservariveFill({ required, determined }, negativeDefaultMap);
    },
    evaluate(sessionId) {
      const bucket = sessions.get(scopeId(sessionId));
      if (!bucket) return null;
      return conservariveFill({ required: bucket.required, determined: bucket.determined }, bucket.negativeDefaultMap);
    },
    clear(sessionId) {
      if (sessionId === undefined) {
        sessions.clear();
        return;
      }
      sessions.delete(scopeId(sessionId));
    }
  };

  ctx.provide(SERVICE_NAME, service);
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 500,
    text: (assembleCtx) => {
      const bucket = sessions.get(resolvePromptScope(assembleCtx));
      if (!bucket) return '';
      try {
        return renderConservatePrompt(conservariveFill({ required: bucket.required, determined: bucket.determined }, bucket.negativeDefaultMap));
      } catch (error) {
        return `[medMissingVarFill] 无法读取填补状态: ${error && error.message ? error.message : String(error)}`;
      }
    }
  });
}
