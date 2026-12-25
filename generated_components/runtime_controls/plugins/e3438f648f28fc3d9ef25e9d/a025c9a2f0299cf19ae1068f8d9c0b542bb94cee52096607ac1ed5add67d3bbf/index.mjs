// LOCKED: false
export const name = 'same-pool-route-guard';
export const inject = ['tools'];

export const ALLOWED_ROUTES = Object.freeze(['plain-search', 'title', 'abstract', 'year']);

export function normalizeRoute(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  const compact = trimmed.split('-').join('').split('_').join('').split(' ').join('');
  if (compact === 'plain' || compact === 'plainsearch') return 'plain-search';
  if (compact === 'title' || compact === 'abstract' || compact === 'year') return compact;
  return trimmed;
}

function owns(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function parseToolArguments(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const argsObject = JSON.parse(value);
      if (argsObject !== null && typeof argsObject === 'object' && !Array.isArray(argsObject)) return argsObject;
    } catch {}
  }
  return null;
}

export function evaluateRouteRequest(args, guardEnabled = true) {
  const argsObject = parseToolArguments(args);
  if (!argsObject || !owns(argsObject, 'route')) return { isRetrieval: false };
  const routeKey = normalizeRoute(argsObject.route);
  const route = routeKey === null ? (argsObject.route === null || argsObject.route === undefined ? '' : String(argsObject.route)) : routeKey;
  const allowed = guardEnabled === false ? true : (routeKey !== null && ALLOWED_ROUTES.includes(routeKey));
  return { isRetrieval: true, route, allowed };
}

export function createRouteGuardState(options = {}) {
  let on = options?.guardEnabled !== false;
  const records = [];
  return {
    isEnabled() {
      return on;
    },
    setEnabled(value) {
      on = Boolean(value);
    },
    inspect(args, toolName = '') {
      const decision = evaluateRouteRequest(args, on);
      if (decision.isRetrieval && decision.allowed) {
        records.push({ tool: typeof toolName === 'string' ? toolName : '', route: decision.route, allowed: true });
      }
      return decision;
    },
    records() {
      return records.map((record) => ({ ...record }));
    },
    clear() {
      records.length = 0;
    }
  };
}

export function apply(ctx, config = {}) {
  const state = createRouteGuardState({ guardEnabled: config?.guardEnabled ?? true });
  const dispose = ctx.tools.guard((exec) => {
    const decision = state.inspect(exec?.arguments, exec?.name);
    if (!decision.isRetrieval) return undefined;
    if (decision.allowed) return undefined;
    return 'samePoolRouteGuard: blocked retrieval route ' + decision.route + '; allowed routes are ' + ALLOWED_ROUTES.join(', ');
  });
  ctx.provide('samePoolRouteGuard', {
    isEnabled() {
      return state.isEnabled();
    },
    setEnabled(value) {
      state.setEnabled(value);
    },
    records() {
      return state.records();
    },
    clear() {
      state.clear();
    }
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
  });
}
