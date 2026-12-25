// LOCKED: false
export const name = 'med-ctxmem-symbol-binding';
export const inject = ['systemPrompt'];
export const DEFAULT_SCOPE = '__default__';
const SYMBOL_RE = /@(?:seq|node|case|runtime)(?:\.[A-Za-z0-9_-]+)+/g;
const SYMBOL_FULL = /^@(?:seq|node|case|runtime)(?:\.[A-Za-z0-9_-]+)+$/;
export function isBindingSymbol(value) {
  if (typeof value !== 'string' || !SYMBOL_FULL.test(value)) return false;
  const parts = value.slice(1).split('.');
  if (parts[0] === 'node') return parts.length >= 3;
  return parts.length >= 2;
}
function bindingValue(bindings, token) {
  if (bindings && typeof bindings === 'object' && Object.prototype.hasOwnProperty.call(bindings, token) && bindings[token] !== undefined) return { found: true, value: bindings[token] };
  return { found: false, value: undefined };
}
function cloneResolved(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneResolved(item));
  const copy = {};
  for (const key of Object.keys(value)) copy[key] = cloneResolved(value[key]);
  return copy;
}
function stringifyResolved(value) {
  if (typeof value === 'string') return value;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  const encoded = JSON.stringify(value);
  return encoded === undefined ? '' : encoded;
}
function resolveString(input, bindings) {
  if (isBindingSymbol(input)) {
    const bound = bindingValue(bindings, input);
    if (bound.found) return cloneResolved(bound.value);
  }
  return input.replace(SYMBOL_RE, (token) => {
    const bound = bindingValue(bindings, token);
    if (!bound.found) return token;
    return stringifyResolved(bound.value);
  });
}
export function resolveToolArguments(input, bindings) {
  if (typeof input === 'string') return resolveString(input, bindings);
  if (Array.isArray(input)) return input.map((item) => resolveToolArguments(item, bindings));
  if (input && typeof input === 'object') {
    const output = {};
    for (const key of Object.keys(input)) output[key] = resolveToolArguments(input[key], bindings);
    return output;
  }
  return input;
}
function isJsonValue(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return true;
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  let valid = true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isJsonValue(item, seen)) { valid = false; break; }
    }
  } else if (Object.prototype.toString.call(value) !== '[object Object]') {
    valid = false;
  } else {
    for (const key of Object.keys(value)) {
      if (!isJsonValue(value[key], seen)) { valid = false; break; }
    }
  }
  seen.delete(value);
  return valid;
}
export function createBindingStore() {
  const tables = new Map();
  function assertScope(scope) {
    if (typeof scope !== 'string' || scope.length === 0) throw new Error('scope must be a non-empty string');
  }
  function getTable(scope) {
    const table = tables.get(scope);
    return table === undefined ? Object.create(null) : table;
  }
  function snapshotOf(scope) {
    return cloneResolved(getTable(scope));
  }
  const store = {
    setBindings(scope, entries) {
      assertScope(scope);
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('bindings must be an object');
      const next = Object.assign(Object.create(null), getTable(scope));
      for (const key of Object.keys(entries)) {
        if (!isBindingSymbol(key)) throw new Error('invalid binding symbol: ' + key);
        if (!isJsonValue(entries[key], new Set())) throw new Error('binding value must be JSON-serializable: ' + key);
        next[key] = cloneResolved(entries[key]);
      }
      tables.set(scope, next);
      return snapshotOf(scope);
    },
    getBindings(scope) {
      assertScope(scope);
      return snapshotOf(scope);
    },
    clearBindings(scope) {
      assertScope(scope);
      tables.delete(scope);
    },
    resolveArguments(scope, args) {
      assertScope(scope);
      return resolveToolArguments(args, getTable(scope));
    },
  };
  return Object.freeze(store);
}
export function renderBindingContext(bindings) {
  if (!bindings || typeof bindings !== 'object') return '';
  const symbols = Object.keys(bindings).filter(isBindingSymbol).sort();
  if (symbols.length === 0) return '';
  const lines = ['[medCtxMemSymbolBinding] current case bindings (concrete values/paths for symbolic tool references):'];
  for (const symbol of symbols) {
    const encoded = JSON.stringify(bindings[symbol]);
    lines.push('- ' + symbol + ' => ' + (encoded === undefined ? String(bindings[symbol]) : encoded));
  }
  return lines.join('\n');
}
export function sessionScopeFromAssemble(assembleCtx) {
  const candidates = [assembleCtx?.sessionId, assembleCtx?.session, assembleCtx?.agent?.session, assembleCtx?.agent?.sessionId];
  for (const item of candidates) {
    if (typeof item === 'string' && item.length > 0) return item;
    if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0) return item.id;
  }
  return DEFAULT_SCOPE;
}
export function apply(ctx, config = {}) {
  const active = config?.active ?? true;
  const contextOrder = config?.order;
  const order = typeof contextOrder === 'number' ? contextOrder : 50;
  const store = createBindingStore();
  ctx.provide('medCtxMemSymbolBindingStore', store);
  ctx.systemPrompt.context({
    name: 'medCtxMemSymbolBinding-bindings',
    order,
    text: (assembleCtx) => {
      if (!active) return '';
      return renderBindingContext(store.getBindings(sessionScopeFromAssemble(assembleCtx)));
    },
  });
}