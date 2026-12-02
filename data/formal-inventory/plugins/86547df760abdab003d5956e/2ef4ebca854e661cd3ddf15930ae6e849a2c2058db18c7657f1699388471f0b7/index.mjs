// LOCKED: false
// LOCKED: false
//
// mira-permission-guard —— MIRA 式两层权限约束（DSH permissions 扩展）
//
// 第一层：工具参数白名单。每个工具声明参数 schema（枚举 / 整数范围 / 浮点范围 /
//         字符串模式 / 必填 / 禁止额外属性），调用前由纯函数 validateToolCall 校验，
//         非法参数被拒绝并返回结构化 path/code 错误（对应原文 type hints + token
//         masking：非法取值在生成阶段即被排除，不会进入 FHIR 请求）。
// 第二层：沙盒环境隔离。所有写操作必须携带 sandbox 目标标识，只有显式注册为
//         sandbox 的目标可执行写操作；guardedRequest 先校验参数、再校验目标，
//         两层都通过才执行 handler，并把「校验 / 拒绝 / 执行 / 注册 / 撤销」写入审计。
//
// 本扩展不改写宿主 ReAct 循环，不替换 sandbox-policy，也不实现角色分级授权、
// 人工审批门或风险分级策略引擎。消费方（工具管线 / 上层临床插件）通过
// ctx.reflect.get('miraPermissionGuard') 取服务，把 validate / authorize /
// guardedRequest 的决定接到自己的工具执行点上。

export const name = 'mira-permission-guard';
export const inject = [];

const SERVICE_KEY = 'miraPermissionGuard';

// ---------- 纯逻辑：参数 schema 校验 ----------

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkEnum(value, spec, path, errors) {
  if (!spec.values.includes(value)) {
    errors.push({ path, code: 'not_in_enum', message: `value ${JSON.stringify(value)} not in allowed enum`, allowed: spec.values.slice() });
    return false;
  }
  return true;
}

function checkInteger(value, spec, path, errors) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    errors.push({ path, code: 'not_integer', message: `expected integer, got ${typeof value}` });
    return false;
  }
  if (spec.min !== undefined && value < spec.min) {
    errors.push({ path, code: 'below_min', message: `value ${value} below min ${spec.min}` });
    return false;
  }
  if (spec.max !== undefined && value > spec.max) {
    errors.push({ path, code: 'above_max', message: `value ${value} above max ${spec.max}` });
    return false;
  }
  return true;
}

function checkNumber(value, spec, path, errors) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push({ path, code: 'not_number', message: `expected finite number, got ${typeof value}` });
    return false;
  }
  if (spec.min !== undefined && value < spec.min) {
    errors.push({ path, code: 'below_min', message: `value ${value} below min ${spec.min}` });
    return false;
  }
  if (spec.max !== undefined && value > spec.max) {
    errors.push({ path, code: 'above_max', message: `value ${value} above max ${spec.max}` });
    return false;
  }
  return true;
}

function checkString(value, spec, path, errors) {
  if (typeof value !== 'string') {
    errors.push({ path, code: 'not_string', message: `expected string, got ${typeof value}` });
    return false;
  }
  if (spec.minLength !== undefined && value.length < spec.minLength) {
    errors.push({ path, code: 'too_short', message: `string length ${value.length} below ${spec.minLength}` });
    return false;
  }
  if (spec.maxLength !== undefined && value.length > spec.maxLength) {
    errors.push({ path, code: 'too_long', message: `string length ${value.length} exceeds ${spec.maxLength}` });
    return false;
  }
  if (spec.pattern instanceof RegExp && !spec.pattern.test(value)) {
    errors.push({ path, code: 'pattern_mismatch', message: `string does not match required pattern` });
    return false;
  }
  return true;
}

function checkArray(value, spec, path, errors) {
  if (!Array.isArray(value)) {
    errors.push({ path, code: 'not_array', message: `expected array, got ${typeof value}` });
    return false;
  }
  if (spec.minItems !== undefined && value.length < spec.minItems) {
    errors.push({ path, code: 'too_few_items', message: `array length ${value.length} below ${spec.minItems}` });
    return false;
  }
  if (spec.maxItems !== undefined && value.length > spec.maxItems) {
    errors.push({ path, code: 'too_many_items', message: `array length ${value.length} exceeds ${spec.maxItems}` });
    return false;
  }
  let ok = true;
  for (let i = 0; i < value.length; i += 1) {
    if (!checkValue(value[i], spec.items, `${path}[${i}]`, errors)) ok = false;
  }
  return ok;
}

function checkValue(value, spec, path, errors) {
  if (!spec || typeof spec !== 'object') {
    errors.push({ path, code: 'bad_schema', message: 'invalid schema node' });
    return false;
  }
  switch (spec.type) {
    case 'enum':
      return checkEnum(value, spec, path, errors);
    case 'integer':
      return checkInteger(value, spec, path, errors);
    case 'number':
      return checkNumber(value, spec, path, errors);
    case 'string':
      return checkString(value, spec, path, errors);
    case 'array':
      return checkArray(value, spec, path, errors);
    case 'object':
      return checkObject(value, spec, path, errors);
    default:
      errors.push({ path, code: 'unknown_type', message: `unknown schema type ${String(spec.type)}` });
      return false;
  }
}

function checkObject(value, spec, path, errors) {
  if (!isPlainObject(value)) {
    errors.push({ path, code: 'not_object', message: `expected object, got ${Array.isArray(value) ? 'array' : typeof value}` });
    return false;
  }
  const props = spec.properties || {};
  const required = spec.required || [];
  let ok = true;
  for (const key of required) {
    if (!(key in value)) {
      errors.push({ path: path ? `${path}.${key}` : key, code: 'missing_required', message: 'required property missing' });
      ok = false;
    }
  }
  if (spec.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in props)) {
        errors.push({ path: path ? `${path}.${key}` : key, code: 'unknown_property', message: 'property not allowed by schema' });
        ok = false;
      }
    }
  }
  for (const key of Object.keys(props)) {
    if (key in value) {
      if (!checkValue(value[key], props[key], path ? `${path}.${key}` : key, errors)) ok = false;
    }
  }
  return ok;
}

/**
 * 校验一次工具调用。纯函数，不依赖宿主。
 * @param {object} toolSchemas 工具名 -> 参数 schema
 * @param {string} toolName
 * @param {object} args
 * @returns {{ok:boolean, errors:Array, toolName:string}}
 */
export function validateToolCall(toolSchemas, toolName, args) {
  const errors = [];
  if (!isPlainObject(toolSchemas)) {
    return { ok: false, toolName, errors: [{ path: '', code: 'bad_registry', message: 'tool schema registry must be an object' }] };
  }
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return { ok: false, toolName: String(toolName), errors: [{ path: '', code: 'bad_tool_name', message: 'tool name must be a non-empty string' }] };
  }
  const schema = toolSchemas[toolName];
  if (!schema) {
    return { ok: false, toolName, errors: [{ path: '', code: 'unknown_tool', message: `tool ${toolName} is not registered` }] };
  }
  const ok = checkValue(args, schema, '', errors);
  return { ok, toolName, errors };
}

/**
 * 沙盒目标判定。纯函数。
 * @param {Set<string>} sandboxTargets
 * @param {string} targetId
 * @param {boolean} isWrite
 */
export function evaluateTargetAccess(sandboxTargets, targetId, isWrite) {
  if (typeof targetId !== 'string' || targetId.length === 0) {
    return { allowed: false, reason: 'missing_target' };
  }
  const registered = sandboxTargets instanceof Set && sandboxTargets.has(targetId);
  if (!registered) {
    return { allowed: false, reason: 'target_not_sandboxed' };
  }
  if (isWrite !== true && isWrite !== false) {
    return { allowed: false, reason: 'invalid_write_flag' };
  }
  return { allowed: true, reason: isWrite ? 'sandbox_write' : 'sandbox_read' };
}

// ---------- 第一层的内置白名单 ----------
//
// 默认安装必须自带可用策略：白名单为空会让每个调用都退化为 unknown_tool，
// 第一层在真实 profile 中形同不存在（这正是上一版本失败的原因）。
// 下列 schema 是本权限层声明的 MIRA 式临床工具参数契约；枚举是原文 246/28/176
// 个编码选项的示例子集，用于演示「生成期排除非法取值」，不是完整术语服务。
// 部署方可用 config.toolSchemas 覆盖或补充；传 null 可移除某个内置工具。

const LOINC_LAB_CODES = Object.freeze([
  'LOINC:2160-0', // creatinine, blood
  'LOINC:718-7', // hemoglobin, blood
  'LOINC:4544-3', // hematocrit, blood
  'LOINC:6690-2', // leukocytes, blood
  'LOINC:777-3', // platelets, blood
  'LOINC:2951-2', // sodium, blood
  'LOINC:2823-3', // potassium, blood
  'LOINC:2345-7', // glucose, blood
  'LOINC:1742-6', // alanine aminotransferase, blood
  'LOINC:1920-8', // aspartate aminotransferase, blood
  'LOINC:1975-2', // bilirubin total, blood
  'LOINC:1988-5', // C reactive protein, blood
]);

const LOINC_URINE_CODES = Object.freeze([
  'LOINC:5802-4', // nitrite, urine
  'LOINC:5799-2', // leukocyte esterase, urine
  'LOINC:5804-0', // protein, urine
  'LOINC:5792-7', // glucose, urine
  'LOINC:2756-5', // pH, urine
  'LOINC:5811-5', // specific gravity, urine
]);

const LOINC_MICROBIOLOGY_CODES = Object.freeze([
  'LOINC:600-7', // bacteria identified, blood culture
  'LOINC:630-4', // bacteria identified, urine culture
  'LOINC:646-9', // clostridioides difficile toxin, stool
  'LOINC:13955-0', // cytomegalovirus IgG antibody, serum
]);

const RADIOLOGY_MODALITIES = Object.freeze(['X-ray', 'CT', 'MRI', 'Ultrasound']);
const RADIOLOGY_REGIONS = Object.freeze(['chest', 'abdomen', 'pelvis', 'head', 'spine', 'extremity']);
const DOSAGE_UNITS = Object.freeze(['mg', 'mcg', 'g', 'mL', 'units']);
const ADMIN_ROUTES = Object.freeze(['oral', 'iv', 'im', 'subcutaneous', 'topical']);
const ADMISSION_DECISIONS = Object.freeze(['admit', 'discharge']);

export const defaultToolSchemas = Object.freeze({
  LabRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['codes'],
    properties: {
      codes: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'enum', values: LOINC_LAB_CODES } },
      specimen: { type: 'enum', values: Object.freeze(['blood', 'serum', 'plasma']) },
      clinicalNote: { type: 'string', maxLength: 500 },
    },
  },
  UrineRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['codes'],
    properties: {
      codes: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'enum', values: LOINC_URINE_CODES } },
      clinicalNote: { type: 'string', maxLength: 500 },
    },
  },
  MicrobiologyRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['codes'],
    properties: {
      codes: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'enum', values: LOINC_MICROBIOLOGY_CODES } },
      clinicalNote: { type: 'string', maxLength: 500 },
    },
  },
  RadiologyRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['modality', 'region'],
    properties: {
      modality: { type: 'enum', values: RADIOLOGY_MODALITIES },
      region: { type: 'enum', values: RADIOLOGY_REGIONS },
      clinicalNote: { type: 'string', maxLength: 500 },
    },
  },
  MedicationRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['drug', 'dose', 'unit', 'route', 'frequency'],
    properties: {
      drug: { type: 'string', minLength: 1, maxLength: 64, pattern: /^[A-Za-z][A-Za-z0-9 -]*$/ },
      dose: { type: 'number', min: 0.01, max: 5000 },
      unit: { type: 'enum', values: DOSAGE_UNITS },
      route: { type: 'enum', values: ADMIN_ROUTES },
      frequency: { type: 'integer', min: 1, max: 24 },
      periodHours: { type: 'integer', min: 1, max: 168 },
      clinicalNote: { type: 'string', maxLength: 500 },
    },
  },
  ProcedureRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['code', 'indication'],
    properties: {
      code: { type: 'string', minLength: 5, maxLength: 16, pattern: /^ICD(?:9|10):[A-Z0-9][A-Z0-9.]*$/ },
      indication: { type: 'string', minLength: 1, maxLength: 500 },
    },
  },
  Admission: {
    type: 'object',
    additionalProperties: false,
    required: ['diagnosis'],
    properties: {
      diagnosis: { type: 'string', minLength: 1, maxLength: 300 },
      decision: { type: 'enum', values: ADMISSION_DECISIONS },
      reasoning: { type: 'string', maxLength: 2000 },
    },
  },
});

/**
 * 构造实际生效的白名单：内置 schema 打底，config.toolSchemas 按工具名覆盖/追加，
 * 值为 null 表示移除该内置工具。纯函数。
 */
export function resolveToolSchemas(config = {}) {
  const merged = {};
  if (!isPlainObject(config) || config.useDefaultSchemas !== false) {
    for (const toolName of Object.keys(defaultToolSchemas)) {
      merged[toolName] = defaultToolSchemas[toolName];
    }
  }
  const overrides = isPlainObject(config) && isPlainObject(config.toolSchemas) ? config.toolSchemas : {};
  for (const toolName of Object.keys(overrides)) {
    if (toolName.length === 0) continue;
    if (overrides[toolName] === null) {
      delete merged[toolName];
      continue;
    }
    if (isPlainObject(overrides[toolName])) merged[toolName] = overrides[toolName];
  }
  return merged;
}

// ---------- 插件装配 ----------

export function apply(ctx, config = {}) {
  const toolSchemas = resolveToolSchemas(config);
  const sandboxTargets = new Set(Array.isArray(config.sandboxTargets) ? config.sandboxTargets.filter((t) => typeof t === 'string') : []);
  const audit = [];
  const maxAudit = Number.isInteger(config.maxAuditEntries) && config.maxAuditEntries > 0 ? config.maxAuditEntries : 500;

  function record(entry) {
    audit.push(entry);
    if (audit.length > maxAudit) audit.splice(0, audit.length - maxAudit);
  }

  const service = {
    validate(toolName, args) {
      const result = validateToolCall(toolSchemas, toolName, args);
      record({ kind: 'validate', toolName: String(toolName), ok: result.ok, errorCount: result.errors.length, at: Date.now() });
      return result;
    },
    authorize(targetId, isWrite) {
      const result = evaluateTargetAccess(sandboxTargets, targetId, isWrite);
      record({ kind: 'authorize', targetId: String(targetId), isWrite: isWrite === true, allowed: result.allowed, reason: result.reason, at: Date.now() });
      return result;
    },
    registerSandboxTarget(targetId) {
      if (typeof targetId !== 'string' || targetId.length === 0) {
        throw new Error('sandbox target id must be a non-empty string');
      }
      sandboxTargets.add(targetId);
      record({ kind: 'register', targetId, at: Date.now() });
      return () => {
        sandboxTargets.delete(targetId);
        record({ kind: 'revoke', targetId, at: Date.now() });
      };
    },
    revokeSandboxTarget(targetId) {
      if (typeof targetId !== 'string' || targetId.length === 0) return false;
      const removed = sandboxTargets.delete(targetId);
      record({ kind: 'revoke', targetId, removed, at: Date.now() });
      return removed;
    },
    listSandboxTargets() {
      return Array.from(sandboxTargets);
    },
    getAuditLog() {
      return audit.slice();
    },
    /**
     * 受治理的请求通道：先校验参数，再校验目标，两者都通过才执行 handler。
     */
    async guardedRequest({ toolName, args, targetId, isWrite, handler }) {
      const validation = validateToolCall(toolSchemas, toolName, args);
      if (!validation.ok) {
        record({ kind: 'request_rejected', stage: 'validation', toolName: String(toolName), at: Date.now() });
        return { ok: false, stage: 'validation', errors: validation.errors };
      }
      const access = evaluateTargetAccess(sandboxTargets, targetId, isWrite);
      if (!access.allowed) {
        record({ kind: 'request_rejected', stage: 'authorization', toolName: String(toolName), targetId: String(targetId), reason: access.reason, at: Date.now() });
        return { ok: false, stage: 'authorization', reason: access.reason };
      }
      if (typeof handler !== 'function') {
        record({ kind: 'request_rejected', stage: 'handler', toolName: String(toolName), at: Date.now() });
        return { ok: false, stage: 'handler', reason: 'handler_not_callable' };
      }
      const value = await handler({ toolName, args, targetId, isWrite });
      record({ kind: 'request_executed', toolName: String(toolName), targetId: String(targetId), isWrite: isWrite === true, at: Date.now() });
      return { ok: true, value };
    },
  };

  ctx.provide(SERVICE_KEY, service);

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      audit.length = 0;
      sandboxTargets.clear();
    });
  }

  return service;
}

export default { name, inject: [], apply, validateToolCall, evaluateTargetAccess, defaultToolSchemas, resolveToolSchemas };