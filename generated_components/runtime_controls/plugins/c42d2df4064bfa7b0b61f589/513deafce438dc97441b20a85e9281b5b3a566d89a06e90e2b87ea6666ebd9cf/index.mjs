// LOCKED: false
export const name = 'jit-tool-schema-injection';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_KEY = 'default';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeInstruction(instruction) {
  if (typeof instruction === 'string') {
    if (instruction.trim().length === 0) throw new Error('instruction must be a non-empty string or object');
    return instruction;
  }
  if (isPlainObject(instruction)) {
    if (Object.keys(instruction).length === 0) throw new Error('instruction object must not be empty');
    return instruction;
  }
  throw new Error('instruction must be a non-empty string or object');
}

export function normalizeCompactIndex(raw) {
  if (!Array.isArray(raw)) throw new Error('compactIndex must be an array');
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) throw new Error('compactIndex entry must be an object');
    if (typeof entry.name !== 'string' || entry.name.trim().length === 0) throw new Error('compactIndex entry name must be a non-empty string');
    if (typeof entry.description !== 'string') throw new Error('compactIndex entry description must be a string');
    if (seen.has(entry.name)) throw new Error(`duplicate compactIndex tool name: ${entry.name}`);
    seen.add(entry.name);
    out.push({ name: entry.name, description: entry.description });
  }
  return out;
}

export function normalizeSelectedNames(result, compactIndex) {
  const index = normalizeCompactIndex(compactIndex);
  let raw = null;
  if (Array.isArray(result)) raw = result;
  else if (isPlainObject(result) && Array.isArray(result.selected)) raw = result.selected;
  if (raw === null) throw new Error('selectTools must return an array of tool names or an object with selected array');
  const allowed = new Set(index.map((entry) => entry.name));
  const chosen = new Set();
  for (const toolName of raw) {
    if (typeof toolName !== 'string' || toolName.trim().length === 0) throw new Error('selected tool name must be a non-empty string');
    if (!allowed.has(toolName)) throw new Error(`selected tool not in compact index: ${toolName}`);
    chosen.add(toolName);
  }
  return index.map((entry) => entry.name).filter((toolName) => chosen.has(toolName));
}

export function normalizeSchemaLibrary(raw) {
  const out = [];
  const seen = new Set();
  const add = (toolName, schema) => {
    if (typeof toolName !== 'string' || toolName.trim().length === 0) throw new Error('schema tool name must be a non-empty string');
    if (!isPlainObject(schema)) throw new Error(`full schema for tool ${toolName} must be an object`);
    if (seen.has(toolName)) throw new Error(`duplicate full schema for tool: ${toolName}`);
    seen.add(toolName);
    out.push({ name: toolName, schema });
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isPlainObject(entry)) throw new Error('schemas array entries must be objects with name and schema');
      add(entry.name, entry.schema);
    }
  } else if (isPlainObject(raw)) {
    for (const key of Object.keys(raw)) add(key, raw[key]);
  } else {
    throw new Error('schemas must be an object map or an array of name and schema entries');
  }
  return out;
}

export function renderSchemaSection(allSchemas, selectedNames, active = true) {
  if (typeof active !== 'boolean') throw new Error('active must be a boolean');
  const entries = normalizeSchemaLibrary(allSchemas);
  if (!Array.isArray(selectedNames)) throw new Error('selectedNames must be an array');
  let picked = entries;
  if (active) {
    const selected = new Set();
    for (const toolName of selectedNames) {
      if (typeof toolName !== 'string' || toolName.trim().length === 0) throw new Error('selected tool name must be a non-empty string');
      selected.add(toolName);
    }
    const available = new Set(entries.map((entry) => entry.name));
    for (const toolName of selected) {
      if (!available.has(toolName)) throw new Error(`full schema missing for selected tool: ${toolName}`);
    }
    picked = entries.filter((entry) => selected.has(entry.name));
  }
  const lines = [`<jit_tool_schema_set active='${active ? 'true' : 'false'}' count='${picked.length}'>`];
  for (const entry of picked) {
    lines.push(`<jit_tool_schema name=${JSON.stringify(entry.name)}>`);
    lines.push(JSON.stringify(entry.schema, null, 2));
    lines.push('</jit_tool_schema>');
  }
  lines.push('</jit_tool_schema_set>');
  return lines.join('\n');
}

export function resolveSessionKey(source) {
  if (isPlainObject(source)) {
    const candidates = [source.sessionId, source.session?.id, source.agent?.session?.id, source.agent?.sessionId];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    }
  }
  return DEFAULT_KEY;
}

export async function selectTools(instruction, compactIndex, selector) {
  const checkedInstruction = normalizeInstruction(instruction);
  const index = normalizeCompactIndex(compactIndex);
  if (typeof selector !== 'function') throw new Error('missing selectTools: host must supply a single LLM selector callback');
  const compactForSelector = index.map((entry) => ({ name: entry.name, description: entry.description }));
  const raw = await selector(checkedInstruction, compactForSelector);
  return normalizeSelectedNames(raw, index);
}

export function apply(ctx, config = {}) {
  const enabledByConfig = config?.enabled !== false && config?.active !== false;
  const defaultSelector = typeof config?.selectTools === 'function' ? config.selectTools : null;
  const states = new Map();

  function stateKey(sessionId) {
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_KEY;
  }

  function hostSchemaMap(agent) {
    const map = new Map();
    let definitions;
    try {
      definitions = ctx.tools.definitions(agent);
    } catch {
      return map;
    }
    if (!Array.isArray(definitions)) return map;
    for (const def of definitions) {
      if (!isPlainObject(def) || typeof def.name !== 'string' || def.name.length === 0) continue;
      let schema;
      if (isPlainObject(def.schema)) {
        schema = { ...def.schema };
      } else {
        schema = {
          name: def.name,
          description: typeof def.description === 'string' ? def.description : '',
          parameters: isPlainObject(def.parameters) ? def.parameters : { type: 'object', properties: {} }
        };
      }
      if (isPlainObject(def.output) && isPlainObject(def.output.schema)) schema.output = def.output.schema;
      map.set(def.name, schema);
    }
    return map;
  }

  function makeResolver(payload) {
    const map = new Map();
    if (payload.schemas !== undefined) {
      for (const entry of normalizeSchemaLibrary(payload.schemas)) map.set(entry.name, entry.schema);
    }
    const schemaFor = typeof payload.schemaFor === 'function' ? payload.schemaFor : null;
    let hostMap = null;
    let hostLoaded = false;
    return async function resolveSchema(toolName) {
      if (map.has(toolName)) return map.get(toolName);
      if (schemaFor) {
        const schema = await schemaFor(toolName);
        if (schema !== undefined && schema !== null) {
          if (!isPlainObject(schema)) throw new Error(`full schema for tool ${toolName} must be an object`);
          return schema;
        }
      }
      if (!hostLoaded) {
        hostLoaded = true;
        hostMap = hostSchemaMap(payload.agent);
      }
      if (hostMap.has(toolName)) return hostMap.get(toolName);
      return undefined;
    };
  }

  async function resolveFullSchemas(index, resolveSchema) {
    const out = [];
    for (const entry of index) {
      const schema = await resolveSchema(entry.name);
      if (schema === undefined) throw new Error(`missing full schema for tool ${entry.name}`);
      if (!isPlainObject(schema)) throw new Error(`full schema for tool ${entry.name} must be an object`);
      out.push({ name: entry.name, schema });
    }
    return out;
  }

  async function applyInstruction(payload = {}) {
    if (!isPlainObject(payload)) throw new Error('applyInstruction payload must be an object');
    const key = stateKey(payload.sessionId);
    const instruction = normalizeInstruction(payload.instruction);
    const compactIndex = normalizeCompactIndex(payload.compactIndex);
    const resolveSchema = makeResolver(payload);
    let selectedNames = [];
    const selectedSchemas = [];
    if (enabledByConfig) {
      const selector = payload.selectTools ?? defaultSelector;
      selectedNames = await selectTools(instruction, compactIndex, selector);
      for (const toolName of selectedNames) {
        const schema = await resolveSchema(toolName);
        if (schema === undefined) throw new Error(`missing full schema for tool ${toolName}`);
        if (!isPlainObject(schema)) throw new Error(`full schema for tool ${toolName} must be an object`);
        selectedSchemas.push({ name: toolName, schema });
      }
    }
    const active = enabledByConfig && payload.active !== false;
    let fullSchemas = null;
    if (!active) fullSchemas = await resolveFullSchemas(compactIndex, resolveSchema);
    states.set(key, { instruction, index: compactIndex, selectedNames, selectedSchemas, fullSchemas, active, resolveSchema });
    return { sessionKey: key, selectedNames, active, injectedToolNames: selectedNames };
  }

  async function deactivate(payload = {}) {
    if (!isPlainObject(payload)) throw new Error('deactivate payload must be an object');
    const key = stateKey(payload.sessionId);
    const state = states.get(key);
    if (!state) throw new Error(`no instruction state for session key: ${key}`);
    if (!state.fullSchemas) state.fullSchemas = await resolveFullSchemas(state.index, state.resolveSchema);
    state.active = false;
    return { sessionKey: key, active: false, schemaCount: state.fullSchemas.length };
  }

  function activate(payload = {}) {
    if (!isPlainObject(payload)) throw new Error('activate payload must be an object');
    const key = stateKey(payload.sessionId);
    const state = states.get(key);
    if (!state) throw new Error(`no instruction state for session key: ${key}`);
    state.active = true;
    return { sessionKey: key, active: enabledByConfig, selectedNames: state.selectedNames };
  }

  function clear(payload = {}) {
    const key = stateKey(isPlainObject(payload) ? payload.sessionId : undefined);
    return { sessionKey: key, cleared: states.delete(key) };
  }

  ctx.provide('jitToolSchemaInjection', { applyInstruction, activate, deactivate, clear });

  ctx.systemPrompt.section({
    name: 'jitToolSchemaInjection-schemas',
    order: typeof config?.order === 'number' ? config.order : 850,
    text: (assembleCtx) => {
      const key = resolveSessionKey(assembleCtx);
      const state = states.get(key);
      if (!state) return '';
      const active = enabledByConfig && state.active;
      if (active) return renderSchemaSection(state.selectedSchemas, state.selectedNames, true);
      if (!state.fullSchemas) return '';
      return renderSchemaSection(state.fullSchemas, state.selectedNames, false);
    }
  });
}