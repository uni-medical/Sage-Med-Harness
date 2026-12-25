// LOCKED: false
export const name = 'decode-time-json-schema-enforce';
export const inject = ['tools'];
export const TOOL_NAME = 'decodeTimeJsonSchemaEnforce';
export const SERVICE_NAME = 'decodeTimeJsonSchemaEnforceEvaluation';

const DEFAULT_SCOPE = '__decode_schema_default__';
const MAX_ENTRIES_PER_SCOPE = 128;
const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key);
}

function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    if (Array.isArray(b)) return false;
    const akeys = Object.keys(a);
    const bkeys = Object.keys(b);
    if (akeys.length !== bkeys.length) return false;
    for (const key of akeys) {
      if (!hasOwn(b, key) || !jsonEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function matchesOneType(value, type) {
  if (type === 'object') return isPlainObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  return false;
}

function matchesType(value, type) {
  if (Array.isArray(type)) return type.some((item) => matchesOneType(value, item));
  return matchesOneType(value, type);
}

function validTypeSpec(type) {
  if (typeof type === 'string') return JSON_TYPES.has(type);
  if (Array.isArray(type) && type.length > 0) {
    return type.every((item) => typeof item === 'string' && JSON_TYPES.has(item));
  }
  return false;
}

function invalidSchema(reason) {
  return { ok: false, code: 'invalid-schema', reason };
}

export function normalizeSchema(schemaInput) {
  if (schemaInput === undefined || schemaInput === null) {
    return {
      ok: false,
      code: 'missing-schema',
      reason: 'schema is required: caller must supply config.schema or args.schema with exactly 14 required fields and categorical enums',
    };
  }
  let schema = schemaInput;
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema);
    } catch {
      return invalidSchema('schema string is not valid JSON');
    }
  }
  if (!isPlainObject(schema)) return invalidSchema('schema must be a JSON object');
  if (schema.type !== undefined && schema.type !== 'object') return invalidSchema('schema.type must be object when present');
  const required = schema.required;
  if (!Array.isArray(required) || required.length !== 14) {
    return invalidSchema('schema.required must contain exactly 14 fields');
  }
  const seen = new Set();
  for (const field of required) {
    if (typeof field !== 'string' || field.trim().length === 0) {
      return invalidSchema('schema.required entries must be non-empty strings');
    }
    if (seen.has(field)) return invalidSchema('schema.required entries must be unique');
    seen.add(field);
  }
  let properties = schema.properties;
  if (properties === undefined) properties = {};
  if (!isPlainObject(properties)) return invalidSchema('schema.properties must be an object');
  let enumCount = 0;
  for (const field of Object.keys(properties)) {
    const def = properties[field];
    if (!isPlainObject(def)) return invalidSchema('schema.properties entries must be objects');
    if (def.type !== undefined && !validTypeSpec(def.type)) {
      return invalidSchema('schema property type is not a supported JSON type');
    }
    for (const enumKey of ['enum', 'enums']) {
      const enumValues = def[enumKey];
      if (enumValues !== undefined) {
        if (!Array.isArray(enumValues) || enumValues.length === 0) {
          return invalidSchema('schema property enum must be a non-empty array');
        }
        if (seen.has(field)) enumCount += 1;
      }
    }
  }
  for (const field of required) {
    if (!hasOwn(properties, field)) {
      return invalidSchema('schema.properties must define every required field');
    }
  }
  if (enumCount === 0) {
    return invalidSchema('schema.properties must provide at least one categorical enum on a required field');
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    return invalidSchema('schema.additionalProperties must be a boolean');
  }
  return { ok: true, schema };
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map((item) => sortKeysDeep(item));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

export function schemaHash(schema) {
  const text = JSON.stringify(sortKeysDeep(schema));
  let h1 = 0x811b9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul((h1 ^ code) >>> 0, 0x01000193) >>> 0;
    h2 = Math.imul((h2 ^ code) >>> 0, 0x85ebca17) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export function validateTrialOutput(candidate, schemaInput) {
  const normalized = normalizeSchema(schemaInput);
  if (!normalized.ok) {
    const result = {
      accepted: false,
      event: 'constraint-rejection',
      decision: 'blocked',
      code: normalized.code,
      retry: false,
      configError: true,
      issues: [{ code: normalized.code, path: '$schema', message: normalized.reason }],
      schemaHash: null,
    };
    if (normalized.code === 'missing-schema') result.missingConfig = 'schema';
    return result;
  }
  const schema = normalized.schema;
  const properties = schema.properties;
  const sig = schemaHash(schema);
  const rejectCandidate = (issues) => ({
    accepted: false,
    event: 'constraint-rejection',
    decision: 'blocked',
    code: 'candidate-violation',
    retry: true,
    issues,
    schemaHash: sig,
  });
  let value = candidate;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return rejectCandidate([{ code: 'non-json', path: '$', message: 'candidate is not valid JSON text' }]);
    }
  }
  if (!isPlainObject(value)) {
    return rejectCandidate([{ code: 'not-object', path: '$', message: 'candidate must decode to a JSON object' }]);
  }
  const issues = [];
  for (const field of schema.required) {
    if (!hasOwn(value, field) || value[field] === undefined) {
      issues.push({ code: 'missing-required-field', path: field, message: 'required field is missing' });
    }
  }
  for (const field of Object.keys(properties)) {
    const def = properties[field];
    if (!hasOwn(value, field) || value[field] === undefined) continue;
    const actual = value[field];
    for (const enumKey of ['enum', 'enums']) {
      const enumValues = def[enumKey];
      if (enumValues !== undefined && !enumValues.some((item) => jsonEqual(item, actual))) {
        issues.push({ code: 'enum-violation', path: field, message: 'value is outside the enumerated vocabulary' });
        break;
      }
    }
    if (def.type !== undefined && !matchesType(actual, def.type)) {
      issues.push({ code: 'type-violation', path: field, message: 'value does not match the schema type' });
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!hasOwn(properties, key)) {
        issues.push({ code: 'extra-field', path: key, message: 'field is not defined in schema.properties' });
      }
    }
  }
  if (issues.length > 0) return rejectCandidate(issues);
  return {
    accepted: true,
    event: 'schema-accepted',
    decision: 'delivered',
    code: null,
    retry: false,
    issues: [],
    value,
    schemaHash: sig,
  };
}

export function reduceGateState(previous, result) {
  if (!isPlainObject(result) || typeof result.evaluationId !== 'string' || result.evaluationId.length === 0) {
    return previous ?? null;
  }
  if (previous && previous.lastEvaluationId === result.evaluationId) return previous;
  const accepted = result.accepted === true;
  let codes = [];
  if (!accepted) {
    if (Array.isArray(result.issues)) {
      codes = Array.from(new Set(result.issues.map((item) => item?.code).filter((code) => typeof code === 'string' && code.length > 0)));
    } else if (typeof result.code === 'string' && result.code.length > 0) {
      codes = [result.code];
    }
  }
  return {
    requestId: typeof result.requestId === 'string' ? result.requestId : (previous?.requestId ?? null),
    schemaHash: result.schemaHash ?? previous?.schemaHash ?? null,
    attempts: (previous?.attempts ?? 0) + 1,
    lastEvaluationId: result.evaluationId,
    lastStatus: accepted ? 'accepted' : 'rejected',
    state: accepted ? 'accepted' : (result.retry === true ? 'retry-required' : 'blocked'),
    retryRequired: accepted ? false : result.retry === true,
    issueCodes: codes,
    configError: result.configError === true,
  };
}

export function gateOutput(previous, input) {
  const safeInput = isPlainObject(input) ? input : {};
  const requestId = typeof safeInput.requestId === 'string' ? safeInput.requestId : null;
  const evaluationId = typeof safeInput.evaluationId === 'string' ? safeInput.evaluationId : null;
  const schemaInput = safeInput.schemaInput;
  const normalized = normalizeSchema(schemaInput);
  let result;
  if (normalized.ok && previous && typeof previous.schemaHash === 'string' && previous.schemaHash.length > 0) {
    const sig = schemaHash(normalized.schema);
    if (previous.schemaHash !== sig) {
      result = {
        accepted: false,
        event: 'constraint-rejection',
        decision: 'blocked',
        code: 'schema-pinned-conflict',
        retry: false,
        configError: true,
        issues: [{ code: 'schema-pinned-conflict', path: '$schema', message: 'a retry for the same requestId must reuse the fixed schema' }],
        schemaHash: previous.schemaHash,
      };
    } else {
      result = validateTrialOutput(safeInput.candidate, schemaInput);
    }
  } else {
    result = validateTrialOutput(safeInput.candidate, schemaInput);
  }
  result = Object.assign({}, result, {
    requestId,
    evaluationId,
    schemaHash: result.schemaHash ?? previous?.schemaHash ?? null,
  });
  const entry = reduceGateState(previous ?? null, result);
  return { result, entry };
}

function sessionKey(session) {
  const raw = session && (session.id ?? session.sessionId);
  return typeof raw === 'string' && raw.length > 0 ? raw : DEFAULT_SCOPE;
}

function scopeOfExec(exec) {
  return sessionKey(exec?.agent?.session);
}

function getScopeMap(scopes, scope) {
  let map = scopes.get(scope);
  if (!map) {
    map = new Map();
    scopes.set(scope, map);
  }
  return map;
}

function putEntry(map, requestId, entry) {
  if (!entry) return;
  map.delete(requestId);
  map.set(requestId, entry);
  if (map.size > MAX_ENTRIES_PER_SCOPE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function readCallToolName(data) {
  if (!isPlainObject(data)) return null;
  const candidates = [
    data.name,
    data.toolName,
    typeof data.tool === 'string' ? data.tool : data.tool?.name,
    data.call?.name,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

function resultContentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let text = '';
    for (const block of content) {
      if (typeof block === 'string') text += block;
      else if (isPlainObject(block) && typeof block.text === 'string') text += block.text;
    }
    return text.length > 0 ? text : null;
  }
  if (isPlainObject(content) && typeof content.text === 'string') return content.text;
  return null;
}

function parseToolResultContent(content) {
  if (isPlainObject(content) && typeof content.evaluationId === 'string') return content;
  const text = resultContentText(content);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function apply(ctx, config = {}) {
  const configuredSchema = config?.schema ?? null;
  const scopes = new Map();
  const pendingCalls = new Map();

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Decode-time JSON Schema gate for trial actions. The caller supplies a fixed schema with exactly 14 required fields, property definitions and categorical enums via config.schema or args.schema. Only a candidate object, or JSON text encoding an object, with all required fields and matching enums/types is returned as accepted value. Non-conforming output is not delivered: it returns a constrint-rejection object with retry=true and issues. Reuse the same requestId and schema on retry. Schema is supplied by the caller or application, never inferred by the plugin.',
    parameters: {
      type: 'object',
      properties: {
        candidate: { description: 'Trial action candidate as a JSON object or JSON text produced by the decode request.' },
        schema: { description: 'Optional caller-provided fixed JSON Schema with exactly 14 required fields, property definitions and categorical enums.' },
        requestId: { type: 'string', description: 'Optional stable identifier for this decode request; reuse it across retries so the schema stays pinned.' },
      },
      required: ['candidate'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args)) throw new Error('decodeTimeJsonSchemaEnforce expects an argument object');
      if (!hasOwn(args, 'candidate')) throw new Error('decodeTimeJsonSchemaEnforce requires candidate');
      let requestId = args.requestId;
      if (requestId !== undefined) {
        if (typeof requestId !== 'string' || requestId.trim().length === 0) {
          throw new Error('decodeTimeJsonSchemaEnforce requestId must be a non-empty string');
        }
      } else {
        requestId = globalThis.crypto.randomUUID();
      }
      const evaluationId = globalThis.crypto.randomUUID();
      const schemaInput = hasOwn(args, 'schema') ? args.schema : configuredSchema;
      const scope = scopeOfExec(exec);
      const map = getScopeMap(scopes, scope);
      const previous = map.get(requestId) ?? null;
      const outcome = gateOutput(previous, {
        requestId,
        candidate: args.candidate,
        schemaInput,
        evaluationId,
      });
      putEntry(map, requestId, outcome.entry);
      return outcome.result;
    },
  });

  ctx.on('session/event', (session, event) => {
    if (!isPlainObject(event)) return;
    const data = event.data;
    if (!isPlainObject(data)) return;
    if (event.type === 'tool/call') {
      if (readCallToolName(data) !== TOOL_NAME) return;
      const callId = data.callId;
      if (typeof callId === 'string' && callId.length > 0) {
        if (pendingCalls.size > 512) pendingCalls.clear();
        pendingCalls.set(callId, { scope: sessionKey(session) });
      }
      return;
    }
    if (event.type === 'tool/result') {
      const message = isPlainObject(data.message) ? data.message : data;
      const callId = message.toolCallId ?? data.callId;
      let tracked = typeof callId === 'string' ? pendingCalls.get(callId) : undefined;
      if (typeof callId === 'string') pendingCalls.delete(callId);
      if (!tracked) {
        const resultToolName = readCallToolName(message) ?? readCallToolName(data);
        if (resultToolName !== TOOL_NAME) return;
        tracked = { scope: sessionKey(session) };
      }
      if (message.isError === true) return;
      const parsed = parseToolResultContent(message.content ?? data.content);
      if (!parsed || typeof parsed.evaluationId !== 'string' || parsed.evaluationId.length === 0) return;
      if (typeof parsed.requestId !== 'string' || parsed.requestId.length === 0) return;
      const scope = tracked.scope ?? sessionKey(session);
      const map = getScopeMap(scopes, scope);
      const previous = map.get(parsed.requestId) ?? null;
      const next = reduceGateState(previous, parsed);
      if (next && next !== previous) putEntry(map, parsed.requestId, next);
    }
  });

  ctx.provide(SERVICE_NAME, {
    validate: (candidate, schema) => validateTrialOutput(candidate, schema),
    inspect: (scopeId, requestId) => {
      const scope = (typeof scopeId === 'string' && scopeId.length > 0) ? scopeId : DEFAULT_SCOPE;
      const map = scopes.get(scope);
      const entry = (typeof requestId === 'string' && map) ? map.get(requestId) : undefined;
      if (!entry) {
        return {
          found: false,
          scope,
          requestId: typeof requestId === 'string' ? requestId : null,
          status: 'unknown',
          attempts: 0,
          lastStatus: null,
          retryRequired: false,
          issueCodes: [],
        };
      }
      return {
        found: true,
        scope,
        requestId: entry.requestId,
        status: entry.state,
        attempts: entry.attempts,
        lastStatus: entry.lastStatus,
        retryRequired: entry.retryRequired,
        issueCodes: Array.from(entry.issueCodes),
        schemaHash: entry.schemaHash,
        configError: entry.configError === true,
      };
    },
    release: (scopeId, requestId) => {
      const scope = (typeof scopeId === 'string' && scopeId.length > 0) ? scopeId : DEFAULT_SCOPE;
      const map = scopes.get(scope);
      if (!map || typeof requestId !== 'string') return false;
      const removed = map.delete(requestId);
      if (map.size === 0) scopes.delete(scope);
      return removed;
    },
  });

  ctx.effect(() => () => {
    scopes.clear();
    pendingCalls.clear();
  });
}
