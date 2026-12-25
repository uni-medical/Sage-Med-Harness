// LOCKED: false
export const name = 'finish-output-gate';
export const inject = ['tools'];
export const FINISH_TARGET = 'finish_output_gate_answer';

const PREFIX = 'finish-output-gate';
const VALID_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];

function isPlainObject(value) {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && Object.keys(obj).includes(key);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

export function findEmptyResult(value, path = 'answer') {
  if (value === undefined || value === null) return path;
  if (typeof value === 'string') return value.trim().length === 0 ? path : null;
  if (Array.isArray(value)) {
    if (value.length === 0) return path;
    for (let i = 0; i < value.length; i += 1) {
      const found = findEmptyResult(value[i], `${path}[${i}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return path;
    for (const key of keys) {
      const found = findEmptyResult(value[key], `${path}.${key}`);
      if (found !== null) return found;
    }
    return null;
  }
  return null;
}

function validateSchema(schema, path = 'outputSchema') {
  if (!isPlainObject(schema)) return `${path}: schema must be an object`;
  if (hasOwn(schema, 'type')) {
    const t = schema.type;
    if (typeof t === 'string') {
      if (!VALID_TYPES.includes(t)) return `${path}.type: unsupported type '${t}'`;
    } else if (Array.isArray(t)) {
      if (t.length === 0) return `${path}.type: must not be empty`;
      for (const item of t) {
        if (typeof item !== 'string' || !VALID_TYPES.includes(item)) return `${path}.type: unsupported type in array`;
      }
    } else {
      return `${path}.type: must be a string or array of strings`;
    }
  }
  if (hasOwn(schema, 'properties')) {
    if (!isPlainObject(schema.properties)) return `${path}.properties: must be an object`;
    for (const key of Object.keys(schema.properties)) {
      const problem = validateSchema(schema.properties[key], `${path}.properties.${key}`);
      if (problem !== null) return problem;
    }
  }
  if (hasOwn(schema, 'required')) {
    if (!Array.isArray(schema.required)) return `${path}.required: must be an array of strings`;
    for (const key of schema.required) {
      if (typeof key !== 'string') return `${path}.required: must be an array of strings`;
    }
  }
  if (hasOwn(schema, 'items')) {
    const problem = validateSchema(schema.items, `${path}.items`);
    if (problem !== null) return problem;
  }
  if (hasOwn(schema, 'additionalProperties')) {
    const ap = schema.additionalProperties;
    if (typeof ap !== 'boolean') {
      const problem = validateSchema(ap, `${path}.additionalProperties`);
      if (problem !== null) return problem;
    }
  }
  if (hasOwn(schema, 'enum') && !Array.isArray(schema.enum)) {
    return `${path}.enum: must be an array`;
  }
  return null;
}

function matchesType(value, type) {
  if (type === 'object') return isPlainObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  return false;
}

function typeNameOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isFinite(value) ? 'number' : 'non-finite number';
  if (isPlainObject(value)) return 'object';
  return typeof value;
}

function isNumericString(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length === 0) return false;
  return Number.isFinite(Number(text));
}

function validateNode(value, schema, path) {
  if (hasOwn(schema, 'type')) {
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    let matched = false;
    for (const typeName of expected) {
      if (matchesType(value, typeName)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      const numericExpected = expected.includes('number') || expected.includes('integer');
      if (numericExpected && !expected.includes('string') && isNumericString(value)) {
        return `${path}: expected ${expected.join('|')}, received numeric string (numbers must not be string-wrapped)`;
      }
      return `${path}: expected ${expected.join('|')}, got ${typeNameOf(value)}`;
    }
  }
  if (hasOwn(schema, 'const') && !deepEqual(value, schema.const)) {
    return `${path}: value does not equal const`;
  }
  if (hasOwn(schema, 'enum')) {
    let ok = false;
    for (const option of schema.enum) {
      if (deepEqual(value, option)) {
        ok = true;
        break;
      }
    }
    if (!ok) return `${path}: value is not in enum`;
  }
  const hasProperties = hasOwn(schema, 'properties');
  const hasRequired = hasOwn(schema, 'required');
  const hasAdditional = hasOwn(schema, 'additionalProperties');
  if (hasProperties || hasRequired || hasAdditional) {
    if (!isPlainObject(value)) return `${path}: expected object for object constraints`;
    const properties = hasProperties ? schema.properties : {};
    if (hasRequired) {
      for (const key of schema.required) {
        if (!hasOwn(value, key)) return `${path}: missing required field '${key}'`;
      }
    }
    for (const key of Object.keys(value)) {
      const childPath = `${path}.${key}`;
      if (hasOwn(properties, key)) {
        const problem = validateNode(value[key], properties[key], childPath);
        if (problem !== null) return problem;
      } else if (hasAdditional) {
        if (schema.additionalProperties === false) {
          return `${path}: field '${key}' is not allowed by additionalProperties`;
        }
        if (isPlainObject(schema.additionalProperties)) {
          const problem = validateNode(value[key], schema.additionalProperties, childPath);
          if (problem !== null) return problem;
        }
      }
    }
  }
  if (hasOwn(schema, 'items')) {
    if (!Array.isArray(value)) return `${path}: expected array for items`;
    for (let i = 0; i < value.length; i += 1) {
      const problem = validateNode(value[i], schema.items, `${path}[${i}]`);
      if (problem !== null) return problem;
    }
  }
  return null;
}

export function validateFinalAnswer(answer, outputSchema) {
  try {
    const schemaProblem = validateSchema(outputSchema, 'outputSchema');
    if (schemaProblem !== null) return { ok: false, reason: schemaProblem };
    const emptyAt = findEmptyResult(answer, 'answer');
    if (emptyAt !== null) return { ok: false, reason: `${emptyAt} is empty` };
    const problem = validateNode(answer, outputSchema, 'answer');
    if (problem !== null) return { ok: false, reason: problem };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `validation error: ${err && err.message ? err.message : String(err)}` };
  }
}

export function parseToolArguments(raw) {
  if (isPlainObject(raw)) return { ok: true, value: raw };
  if (typeof raw !== 'string') return { ok: false, reason: 'arguments must be a JSON object string or object' };
  try {
    const data = JSON.parse(raw);
    if (!isPlainObject(data)) return { ok: false, reason: 'arguments must parse to an object' };
    return { ok: true, value: data };
  } catch (err) {
    return { ok: false, reason: 'arguments are not valid JSON' };
  }
}

export function gateToolCall(call) {
  try {
    if (!call || call.name !== FINISH_TARGET) return undefined;
    const parsedArgs = parseToolArguments(call.arguments);
    if (!parsedArgs.ok) return `${PREFIX}: ${parsedArgs.reason}`;
    const args = parsedArgs.value;
    if (!hasOwn(args, 'outputSchema')) return `${PREFIX}: missing outputSchema`;
    if (!hasOwn(args, 'answer')) return `${PREFIX}: missing answer`;
    const result = validateFinalAnswer(args.answer, args.outputSchema);
    if (!result.ok) return `${PREFIX}: ${result.reason}`;
    return undefined;
  } catch (err) {
    return `${PREFIX}: ${err && err.message ? err.message : String(err)}`;
  }
}

export function completeFinalAnswer(answer) {
  const text = JSON.stringify(answer);
  const finalAnswer = text === undefined ? undefined : JSON.parse(text);
  return { accepted: true, finalAnswer: finalAnswer };
}

export function apply(ctx, config = {}) {
  const tools = ctx.tools;
  const guardFunction = typeof tools['guard'] === 'function'
    ? tools['guard'].bind(tools)
    : typeof tools['guarde'] === 'function'
      ? tools['guarde'].bind(tools)
      : null;
  if (guardFunction === null) throw new Error(`${PREFIX}: host tool guard API is unavailable`);
  const disposeGuard = guardFunction(exec => gateToolCall(exec));
  tools.register({
    name: FINISH_TARGET,
    description: 'finish-output-gate finish submission path. Always submit the final answer through this tool. The host tool guard validates the answer against the task-declared outputSchema before execution. Numbers wrapped as strings, missing required fields, empty results and structure or type violations are rejected. Valid payloads are returned as finalAnswer.',
    parameters: {
      type: 'object',
      properties: {
        outputSchema: {
          type: 'object',
          description: 'Task-declared structured output contract using the JSON Schema subset type, properties, required, items, enum, const and additionalProperties.'
        },
        answer: {
          description: 'Final answer JSON value to validate against outputSchema.'
        }
      },
      required: ['outputSchema', 'answer'],
      additionalProperties: false
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, _exec) => completeFinalAnswer(args.answer)
  });
  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
  });
}
