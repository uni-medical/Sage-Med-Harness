// LOCKED: false
export const name = 'runtime-schema-prompt-injection';
export const inject = ['systemPrompt'];
export const SERVICE_NAME = 'runtimeSchemaPromptInjection';
export const CONTEXT_NAME = 'runtimeSchemaPromptInjection-workspace';
const DEFAULT_SESSION_KEY = 'default';
const CONTEXT_HEADER = 'Runtime workspace schema context (upstream generated files):';

function joinParts(parts) {
  return parts.filter(part => part.length > 0).join('\n\n');
}

function requireString(value, label, allowEmpty = false) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
  if (!allowEmpty && value.length === 0) throw new TypeError(`${label} must not be empty`);
  return value;
}

function normalizeFormat(format) {
  if (typeof format !== 'string') throw new TypeError('workspace file format must be a string');
  const normalized = format.trim().toLowerCase().replace(/^\./, '');
  if (normalized !== 'rds' && normalized !== 'xpt') throw new Error('workspace file format must be rds or xpt');
  return normalized;
}

function formatColumns(columns, fileName) {
  if (!Array.isArray(columns)) throw new TypeError(`workspace file ${fileName} columns must be an array`);
  const lines = [];
  for (const column of columns) {
    let columnName;
    let columnType = '';
    if (typeof column === 'string') {
      columnName = column;
    } else if (column !== null && typeof column === 'object' && !Array.isArray(column)) {
      if (typeof column.name !== 'string') throw new TypeError(`workspace file ${fileName} column name must be a string`);
      columnName = column.name;
      if (column.type !== undefined) {
        if (typeof column.type !== 'string') throw new TypeError(`workspace file ${fileName} column type must be a string`);
        columnType = column.type.trim();
      }
    } else {
      throw new TypeError(`workspace file ${fileName} column must be a string or object`);
    }
    if (columnName.trim().length === 0) throw new Error(`workspace file ${fileName} column name must not be empty`);
    lines.push(columnType.length > 0 ? `  - ${columnName}: ${columnType}` : `  - ${columnName}`);
  }
  return lines;
}

export function buildSchemaContext(workspaceFiles) {
  if (!Array.isArray(workspaceFiles)) throw new TypeError('workspaceFiles must be an array');
  if (workspaceFiles.length === 0) return '';
  const lines = [CONTEXT_HEADER];
  for (const file of workspaceFiles) {
    if (file === null || typeof file !== 'object' || Array.isArray(file)) throw new TypeError('workspace file must be an object');
    const fileName = requireString(file.name, 'workspace file name');
    const format = normalizeFormat(file.format);
    lines.push(`- ${fileName} (${format})`);
    const columnLines = formatColumns(file.columns, fileName);
    if (columnLines.length === 0) lines.push('  - (no columns)');
    else for (const line of columnLines) lines.push(line);
  }
  return lines.join('\n');
}

export function assembleNodePrompt(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('input must be an object');
  const fixedPrompt = requireString(input.fixedPrompt, 'fixedPrompt');
  const fixedSpec = requireString(input.fixedSpec, 'fixedSpec', true);
  if (typeof input.schemaInjection !== 'boolean') throw new TypeError('schemaInjection must be a boolean');
  const baseline = joinParts([fixedPrompt, fixedSpec]);
  if (!input.schemaInjection) return baseline;
  const schemaContext = buildSchemaContext(input.workspaceFiles);
  if (schemaContext.length === 0) return baseline;
  return joinParts([baseline, schemaContext]);
}

function extractAssembleSessionId(assembleCtx) {
  if (assembleCtx === null || typeof assembleCtx !== 'object') return undefined;
  if (typeof assembleCtx.sessionId === 'string' && assembleCtx.sessionId.length > 0) return assembleCtx.sessionId;
  const candidates = [assembleCtx.session, assembleCtx.agent?.session];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    if (candidate !== null && typeof candidate === 'object' && typeof candidate.id === 'string' && candidate.id.length > 0) return candidate.id;
  }
  return undefined;
}

function sessionKey(sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') return DEFAULT_SESSION_KEY;
  if (typeof sessionId !== 'string') throw new TypeError('sessionId must be a string');
  return `session:${sessionId}`;
}

function validateNodeInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('input must be an object');
  const fixedPrompt = requireString(input.fixedPrompt, 'fixedPrompt');
  const fixedSpec = requireString(input.fixedSpec, 'fixedSpec', true);
  if (typeof input.schemaInjection !== 'boolean') throw new TypeError('schemaInjection must be a boolean');
  if (!Array.isArray(input.workspaceFiles)) throw new TypeError('workspaceFiles must be an array');
  return {
    fixedPrompt,
    fixedSpec,
    workspaceFiles: input.workspaceFiles,
    schemaInjection: input.schemaInjection,
  };
}

export function apply(ctx, config = {}) {
  const store = new Map();
  const service = {
    setNodeContext(input) {
      const key = sessionKey(input?.sessionId);
      const normalized = validateNodeInput(input);
      if (normalized.schemaInjection) buildSchemaContext(normalized.workspaceFiles);
      store.set(key, normalized);
      return { sessionKey: key, schemaInjection: normalized.schemaInjection };
    },
    setSchemaInjection(input) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('input must be an object');
      if (typeof input.schemaInjection !== 'boolean') throw new TypeError('schemaInjection must be a boolean');
      const key = sessionKey(input.sessionId);
      const existing = store.get(key);
      if (existing === undefined) throw new Error('setNodeContext must be called before setSchemaInjection');
      if (input.schemaInjection) buildSchemaContext(existing.workspaceFiles);
      const next = { ...existing, schemaInjection: input.schemaInjection };
      store.set(key, next);
      return { sessionKey: key, schemaInjection: next.schemaInjection };
    },
    clear(sessionId) {
      if (sessionId === undefined || sessionId === null || sessionId === '') {
        store.delete(DEFAULT_SESSION_KEY);
        return;
      }
      store.delete(sessionKey(sessionId));
    },
  };
  ctx.provide(SERVICE_NAME, service);
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 50,
    text: (assembleCtx) => {
      const key = sessionKey(extractAssembleSessionId(assembleCtx));
      const state = store.get(key);
      if (state === undefined) return '';
      return assembleNodePrompt({
        fixedPrompt: state.fixedPrompt,
        fixedSpec: state.fixedSpec,
        workspaceFiles: state.workspaceFiles,
        schemaInjection: state.schemaInjection,
      });
    },
  });
}