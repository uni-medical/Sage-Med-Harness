// LOCKED: false
export const name = 'med-gatekeeper-permissions';
export const inject = ['tools'];

const REFUSAL_PREFIX = '请求不符合固定披露策略，已拒绝：';

const DEFAULT_POLICY = Object.freeze({
  controlledTools: ['protected-info'],
  requestTextFields: ['query', 'request', 'question'],
  resourceField: 'resource',
  testField: 'test',
  requiresExplicitOrderFor: ['imaging'],
  confirmatoryTests: { 'pathognomonic-finding': ['exact-confirmatory-test'] },
  broadPatterns: [
    'everything',
    'all (info|information|details|findings|results)',
    '(vague|non-?specific)',
    '(全部|所有|完整|笼统)',
    '^(diagnosis|case|info|information|details?)[?？]?$'
  ],
  forbiddenPatterns: [
    'diagnostic impression',
    'differential diagnosis',
    'interpret (the )?(test|lab )?results?',
    'clinical hints?',
    '(诊断印象|鉴别诊断|检验解读|结果解读|临床.*提示|不可得.*提示)'
  ],
  refusalPrefix: REFUSAL_PREFIX
});

function stringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item) => typeof item === 'string');
}

function confirmatoryMap(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : DEFAULT_POLICY.confirmatoryTests;
  const out = {};
  for (const key of Object.keys(source)) {
    const rawList = source[key];
    out[String(key).trim().toLowerCase()] = Array.isArray(rawList)
      ? rawList.filter((item) => typeof item === 'string').map((item) => item.trim().toLowerCase())
      : [];
  }
  return out;
}

export function normalizePolicy(config = {}) {
  const raw = config && typeof config === 'object' && !Array.isArray(config)
    ? (config.policy && typeof config.policy === 'object' && !Array.isArray(config.policy) ? config.policy : config)
    : {};
  const textFields = stringList(raw.requestTextFields, DEFAULT_POLICY.requestTextFields)
    .filter((item) => item.trim() !== '');
  return Object.freeze({
    controlledTools: stringList(raw.controlledTools, DEFAULT_POLICY.controlledTools),
    requestTextFields: textFields.length > 0 ? textFields : [...DEFAULT_POLICY.requestTextFields],
    resourceField: typeof raw.resourceField === 'string' && raw.resourceField !== ''
      ? raw.resourceField
      : DEFAULT_POLICY.resourceField,
    testField: typeof raw.testField === 'string' && raw.testField !== ''
      ? raw.testField
      : DEFAULT_POLICY.testField,
    requiresExplicitOrderFor: stringList(raw.requiresExplicitOrderFor, DEFAULT_POLICY.requiresExplicitOrderFor)
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item !== ''),
    confirmatoryTests: confirmatoryMap(raw.confirmatoryTests),
    broadPatterns: stringList(raw.broadPatterns, DEFAULT_POLICY.broadPatterns),
    forbiddenPatterns: stringList(raw.forbiddenPatterns, DEFAULT_POLICY.forbiddenPatterns),
    refusalPrefix: typeof raw.refusalPrefix === 'string' ? raw.refusalPrefix : REFUSAL_PREFIX
  });
}

function parseArguments(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid tool arguments');
    }
    return parsed;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  throw new Error('invalid tool arguments');
}

function readText(args, fields) {
  const parts = [];
  for (const field of fields) {
    const value = args[field];
    if (typeof value === 'string' && value.trim() !== '') parts.push(value.trim());
  }
  return parts.join(' ');
}

function lowerField(args, field) {
  const value = args[field];
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function matchesAny(patterns, text) {
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue;
    if (new RegExp(pattern, 'i').test(text)) return true;
  }
  return false;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function deciderRequest(exec, policy) {
  const pol = policy && Array.isArray(policy.controlledTools)
    ? policy
    : normalizePolicy({});
  const reject = (detail) => ({
    allow: false,
    reason: (typeof pol.refusalPrefix === 'string' ? pol.refusalPrefix : REFUSAL_PREFIX) + detail
  });
  try {
    if (!exec || typeof exec !== 'object' || typeof exec.name !== 'string' || exec.name === '') {
      return reject('缺少工具标识。');
    }
    let controlled = false;
    for (const entry of pol.controlledTools) {
      if (entry === '*' || entry === exec.name) {
        controlled = true;
        break;
      }
    }
    if (!controlled) return { allow: true };
    const args = parseArguments(exec.arguments);
    const text = readText(args, pol.requestTextFields);
    const resource = lowerField(args, pol.resourceField);
    const test = lowerField(args, pol.testField);
    if (text !== '' && matchesAny(pol.forbiddenPatterns, text)) {
      return reject('策略禁止提供诊断印象、检验解读或临床不可得的提示。');
    }
    if (resource !== '' && hasOwn(pol.confirmatoryTests, resource)) {
      const exactTests = pol.confirmatoryTests[resource];
      if (test === '' || !exactTests.includes(test)) {
        return reject('该确诊性结果须在请求精确确认性检验后才可披露。');
      }
    }
    if (resource !== '' && pol.requiresExplicitOrderFor.includes(resource)) {
      const explicit = args.ordered === true || args.kind === 'order' || args.explicitOrder === true;
      if (!explicit) {
        return reject('该受保护资源须显式开单后才可请求。');
      }
    }
    const explicitTarget = resource !== '' || test !== '';
    if (text === '' && !explicitTarget) {
      return reject('缺少具体请求内容，请改写为具体查询或先显式请求对应检查。');
    }
    if (text !== '' && matchesAny(pol.broadPatterns, text)) {
      return reject('请求过于笼统或非特异，请改写为具体请求。');
    }
    return { allow: true };
  } catch (_error) {
    return reject('策略判断缺少必要信息。');
  }
}

export function apply(ctx, config = {}) {
  const policy = normalizePolicy(config);
  const dispose = ctx.tools.guard((exec) => {
    const decision = deciderRequest(exec, policy);
    return decision.allow ? undefined : decision.reason;
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
  });
}
