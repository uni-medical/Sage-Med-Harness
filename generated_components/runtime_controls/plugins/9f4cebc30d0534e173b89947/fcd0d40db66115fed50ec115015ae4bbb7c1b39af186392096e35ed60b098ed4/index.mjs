// LOCKED: false
export const name = 'retry-schema-failure-once';
export const inject = [];
const SERVICE_NAME = 'medRetrySchemaFailureOnce';
const RETRY_TEMPERATURE = 0.2;
const META_ALLOWED = new Set(['$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', 'definitions', '$defs', 'readOnly', 'writeOnly', 'deprecated']);
const SUPPORTED_KEYWORDS = new Set(['type', 'const', 'enum', 'anyOf', 'oneOf', 'allOf', 'not', 'properties', 'required', 'additionalProperties', 'minProperties', 'maxProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']);
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a)) {
    if (!isPlainObject(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(key => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b);
}
function matchesType(value, type) {
  if (type === 'object') return isPlainObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  throw new Error('Invalid schema type: ' + type);
}
export function validateAgainstSchema(value, schema) {
  if (typeof schema === 'boolean') return schema;
  if (!isPlainObject(schema)) throw new Error('schema must be a JSON Schema object or boolean');
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(key) && !META_ALLOWED.has(key)) throw new Error('Unsupported schema keyword: ' + key);
  }
  if (Object.hasOwn(schema, 'const') && !deepEqual(value, schema.const)) return false;
  if (Object.hasOwn(schema, 'enum')) {
    if (!Array.isArray(schema.enum)) throw new Error('schema.enum must be an array');
    if (!schema.enum.some(option => deepEqual(value, option))) return false;
  }
  if (Object.hasOwn(schema, 'anyOf')) {
    if (!Array.isArray(schema.anyOf)) throw new Error('schema.anyOf must be an array');
    if (!schema.anyOf.some(sub => validateAgainstSchema(value, sub))) return false;
  }
  if (Object.hasOwn(schema, 'allOf')) {
    if (!Array.isArray(schema.allOf)) throw new Error('schema.allOf must be an array');
    if (!schema.allOf.every(sub => validateAgainstSchema(value, sub))) return false;
  }
  if (Object.hasOwn(schema, 'oneOf')) {
    if (!Array.isArray(schema.oneOf)) throw new Error('schema.oneOf must be an array');
    if (schema.oneOf.filter(sub => validateAgainstSchema(value, sub)).length !== 1) return false;
  }
  if (Object.hasOwn(schema, 'not')) {
    if (validateAgainstSchema(value, schema.not)) return false;
  }
  if (Object.hasOwn(schema, 'type')) {
    const expected = schema.type;
    if (Array.isArray(expected)) {
      if (expected.length === 0) throw new Error('schema.type must not be empty');
      if (expected.some(t => typeof t !== 'string')) throw new Error('schema.type must be a string or array of strings');
      if (!expected.some(t => matchesType(value, t))) return false;
    } else {
      if (typeof expected !== 'string') throw new Error('schema.type must be a string or array of strings');
      if (!matchesType(value, expected)) return false;
    }
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (Object.hasOwn(schema, 'required')) {
      if (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== 'string')) throw new Error('schema.required must be an array of strings');
      if (schema.required.some(key => !Object.hasOwn(value, key))) return false;
    }
    if (Object.hasOwn(schema, 'minProperties')) {
      if (typeof schema.minProperties !== 'number') throw new Error('schema.minProperties must be a number');
      if (keys.length < schema.minProperties) return false;
    }
    if (Object.hasOwn(schema, 'maxProperties')) {
      if (typeof schema.maxProperties !== 'number') throw new Error('schema.maxProperties must be a number');
      if (keys.length > schema.maxProperties) return false;
    }
    if (Object.hasOwn(schema, 'properties')) {
      if (!isPlainObject(schema.properties)) throw new Error('schema.properties must be an object');
      for (const key of Object.keys(schema.properties)) {
        if (Object.hasOwn(value, key) && !validateAgainstSchema(value[key], schema.properties[key])) return false;
      }
    }
    if (Object.hasOwn(schema, 'additionalProperties')) {
      const additional = schema.additionalProperties;
      const properties = Object.hasOwn(schema, 'properties') && isPlainObject(schema.properties) ? schema.properties : {};
      for (const key of keys) {
        if (Object.hasOwn(properties, key)) continue;
        if (additional === false) return false;
        if (additional === true) continue;
        if (isPlainObject(additional)) {
          if (!validateAgainstSchema(value[key], additional)) return false;
        } else {
          throw new Error('schema.additionalProperties must be a boolean or schema object');
        }
      }
    }
  }
  if (Array.isArray(value)) {
    if (Object.hasOwn(schema, 'items')) {
      if (Array.isArray(schema.items)) throw new Error('schema.items must be a schema object or boolean');
      for (const item of value) {
        if (!validateAgainstSchema(item, schema.items)) return false;
      }
    }
    if (Object.hasOwn(schema, 'minItems')) {
      if (typeof schema.minItems !== 'number') throw new Error('schema.minItems must be a number');
      if (value.length < schema.minItems) return false;
    }
    if (Object.hasOwn(schema, 'maxItems')) {
      if (typeof schema.maxItems !== 'number') throw new Error('schema.maxItems must be a number');
      if (value.length > schema.maxItems) return false;
    }
    if (Object.hasOwn(schema, 'uniqueItems')) {
      if (schema.uniqueItems !== true && schema.uniqueItems !== false) throw new Error('schema.uniqueItems must be a boolean in this validator');
      if (schema.uniqueItems === true) {
        for (let i = 0; i < value.length; i += 1) {
          for (let j = i + 1; j < value.length; j += 1) {
            if (deepEqual(value[i], value[j])) return false;
          }
        }
      }
    }
  }
  if (typeof value === 'string') {
    if (Object.hasOwn(schema, 'minLength')) {
      if (typeof schema.minLength !== 'number') throw new Error('schema.minLength must be a number');
      if (value.length < schema.minLength) return false;
    }
    if (Object.hasOwn(schema, 'maxLength')) {
      if (typeof schema.maxLength !== 'number') throw new Error('schema.maxLength must be a number');
      if (value.length > schema.maxLength) return false;
    }
    if (Object.hasOwn(schema, 'pattern')) {
      if (typeof schema.pattern !== 'string') throw new Error('schema.pattern must be a string');
      if (!new RegExp(schema.pattern).test(value)) return false;
    }
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Object.hasOwn(schema, 'minimum')) {
      if (typeof schema.minimum !== 'number') throw new Error('schema.minimum must be a number');
      if (value < schema.minimum) return false;
    }
    if (Object.hasOwn(schema, 'maximum')) {
      if (typeof schema.maximum !== 'number') throw new Error('schema.maximum must be a number');
      if (value > schema.maximum) return false;
    }
    if (Object.hasOwn(schema, 'exclusiveMinimum')) {
      if (typeof schema.exclusiveMinimum !== 'number') throw new Error('schema.exclusiveMinimum must be a number');
      if (value <= schema.exclusiveMinimum) return false;
    }
    if (Object.hasOwn(schema, 'exclusiveMaximum')) {
      if (typeof schema.exclusiveMaximum !== 'number') throw new Error('schema.exclusiveMaximum must be a number');
      if (value >= schema.exclusiveMaximum) return false;
    }
    if (Object.hasOwn(schema, 'multipleOf')) {
      if (typeof schema.multipleOf !== 'number' || schema.multipleOf <= 0) throw new Error('schema.multipleOf must be a positive number');
      const ratio = value / schema.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) return false;
    }
  }
  return true;
}
function getPrior(sessions, sessionId, stepId) {
  const session = sessions.get(sessionId);
  if (!session) return undefined;
  return session.get(stepId);
}
function storeRecord(sessions, sessionId, stepId, record) {
  let session = sessions.get(sessionId);
  if (!session) {
    session = new Map();
    sessions.set(sessionId, session);
  }
  session.set(stepId, record);
}
function cachedResult(record) {
  const result = { applied: false, cached: true, retried: record.retried, status: record.status };
  if (record.retried) result.temperature = RETRY_TEMPERATURE;
  if (record.status === 'accepted') result.value = record.value;
  else result.missing = true;
  return result;
}
export function clearSessionState(sessions, sessionId) {
  if (!(sessions instanceof Map)) throw new Error('sessions must be a Map');
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new Error('sessionId must be a non-empty string');
  sessions.delete(sessionId);
}
export async function processModelOutput(input, sessions = new Map(), options = {}) {
  if (!isPlainObject(input)) throw new Error('input must be an object');
  if (!(sessions instanceof Map)) throw new Error('sessions must be a Map');
  if (!isPlainObject(options)) throw new Error('options must be an object');
  if (options.ruleEnabled !== undefined && typeof options.ruleEnabled !== 'boolean') throw new Error('options.ruleEnabled must be a boolean');
  if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') throw new Error('sessionId must be a non-empty string');
  if (typeof input.stepId !== 'string' || input.stepId.trim() === '') throw new Error('stepId must be a non-empty string');
  if (typeof input.isLocal !== 'boolean') throw new Error('isLocal must be a boolean');
  if (typeof input.canSetTemperature !== 'boolean') throw new Error('canSetTemperature must be a boolean');
  if (!Object.hasOwn(input, 'output')) throw new Error('output is required');
  if (typeof input.schema !== 'boolean' && !isPlainObject(input.schema)) throw new Error('schema must be a JSON Schema object or boolean');
  if (input.invokeRetry !== undefined && typeof input.invokeRetry !== 'function') throw new Error('invokeRetry must be a function');
  if (input.modelId !== undefined && typeof input.modelId !== 'string') throw new Error('modelId must be a string when provided');
  if (!input.isLocal || !input.canSetTemperature) {
    return { applied: false, retried: false, status: 'unhandled', reason: 'out-of-scope' };
  }
  const prior = getPrior(sessions, input.sessionId, input.stepId);
  if (prior) return cachedResult(prior);
  if (validateAgainstSchema(input.output, input.schema)) {
    storeRecord(sessions, input.sessionId, input.stepId, { retried: false, status: 'accepted', value: input.output });
    return { applied: false, retried: false, status: 'accepted', value: input.output };
  }
  const ruleEnabled = options.ruleEnabled ?? true;
  if (!ruleEnabled) {
    storeRecord(sessions, input.sessionId, input.stepId, { retried: false, status: 'missing' });
    return { applied: false, retried: false, status: 'missing', missing: true, reason: 'rule-disabled' };
  }
  if (typeof input.invokeRetry !== 'function') throw new Error('invokeRetry function is required for a schema failure');
  const callOptions = { temperature: RETRY_TEMPERATURE, sessionId: input.sessionId, stepId: input.stepId };
  if (input.modelId !== undefined) callOptions.modelId = input.modelId;
  let retryOutput;
  try {
    retryOutput = await input.invokeRetry(callOptions);
  } catch (error) {
    storeRecord(sessions, input.sessionId, input.stepId, { retried: true, status: 'missing' });
    return { applied: true, retried: true, status: 'missing', missing: true, temperature: RETRY_TEMPERATURE, reason: 'retry-call-failed' };
  }
  if (validateAgainstSchema(retryOutput, input.schema)) {
    storeRecord(sessions, input.sessionId, input.stepId, { retried: true, status: 'accepted', value: retryOutput });
    return { applied: true, retried: true, status: 'accepted', value: retryOutput, temperature: RETRY_TEMPERATURE };
  }
  storeRecord(sessions, input.sessionId, input.stepId, { retried: true, status: 'missing' });
  return { applied: true, retried: true, status: 'missing', missing: true, temperature: RETRY_TEMPERATURE, reason: 'retry-schema-failed' };
}
export function apply(ctx, config = {}) {
  const ruleEnabled = config?.ruleEnabled ?? true;
  if (typeof ruleEnabled !== 'boolean') throw new Error('ruleEnabled must be a boolean');
  const sessions = new Map();
  ctx.provide(SERVICE_NAME, {
    processModelOutput: (input) => processModelOutput(input, sessions, { ruleEnabled }),
    clearSession: (sessionId) => clearSessionState(sessions, sessionId),
  });
  ctx.effect(() => () => {
    sessions.clear();
  });
}