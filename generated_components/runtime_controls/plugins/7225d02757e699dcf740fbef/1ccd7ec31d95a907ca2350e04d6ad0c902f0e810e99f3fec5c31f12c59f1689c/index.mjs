// LOCKED: false
export const name = 'orchesstrator-json-recovery';
export const inject = ['tools'];
export const DEFAULT_ALLOWED_AGENTS = [
  'thunderclap',
  'meningismus',
  'papilledema',
  'temporal_arteritis',
  'systemic_illness',
  'focal_deficits',
  'first_worst_headache'
];
const ROUTE_KEYS = ['next', 'why', 'evidence'];
const MAX_WHY_WORDS = 30;
const DEFAULT_ROUTE_EVENT_TYPES = [
  'orchesstrator-output',
  'orchesstrator-route-output',
  'orchesstrator-parse-failure',
  'orchesstrator/output',
  'orchesstrator/route-output',
  'orchesstrator/json-output',
  'orchesstrator/parse-failure',
  'orchesstrator/output',
  'orchesstrator/route-output',
  'orchesstrator/parse-failure'
];
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function normalizeAllowedAgents(value) {
  if (!Array.isArray(value)) return null;
  const output = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') return null;
    output.push(item);
  }
  return output;
}
export function resolveAllowedAgents(input, configInput) {
  const fromInput = normalizeAllowedAgents(input);
  if (fromInput !== null) return fromInput;
  const fromConfig = normalizeAllowedAgents(configInput);
  if (fromConfig !== null) return fromConfig;
  return DEFAULT_ALLOWED_AGENTS.slice();
}
function countWords(text) {
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char <= ' ') {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      words += 1;
    }
  }
  return words;
}
export function validateRouteObject(value, allowedAgents) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== ROUTE_KEYS.length) return false;
  for (const key of ROUTE_KEYS) {
    if (!keys.includes(key)) return false;
  }
  if (!Array.isArray(value.next) || !Array.isArray(value.evidence)) return false;
  const allowed = new Set(resolveAllowedAgents(allowedAgents, undefined));
  for (const agent of value.next) {
    if (typeof agent !== 'string' || !allowed.has(agent)) return false;
  }
  if (typeof value.why !== 'string') return false;
  if (countWords(value.why.trim()) > MAX_WHY_WORDS) return false;
  for (const quote of value.evidence) {
    if (typeof quote !== 'string') return false;
  }
  return true;
}
export function normalizeJsonCharacters(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/[“”„‟«»＂]/g, '"');
}
export function extractBalancedJsonObjects(text) {
  if (typeof text !== 'string') return [];
  const output = [];
  const open = 123;
  const close = 125;
  const quote = 34;
  const escape = 92;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== open) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const code = text.charCodeAt(j);
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (code === escape) {
          escaped = true;
        } else if (code === quote) {
          inString = false;
        }
        continue;
      }
      if (code === quote) {
        inString = true;
        continue;
      }
      if (code === open) {
        depth += 1;
      } else if (code === close) {
        depth -= 1;
        if (depth === 0) {
          output.push(text.slice(i, j + 1));
          break;
        }
      }
    }
  }
  return output;
}
export function stripTrailingCommas(text) {
  if (typeof text !== 'string') return '';
  let output = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const char = text[i];
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (code === 92) {
        escaped = true;
      } else if (code === 34) {
        inString = false;
      }
      continue;
    }
    if (code === 34) {
      inString = true;
      output += char;
      continue;
    }
    if (code === 44) {
      let j = i + 1;
      while (j < text.length && text.charCodeAt(j) <= 32) j += 1;
      if (j < text.length && (text.charCodeAt(j) === 125 || text.charCodeAt(j) === 93)) continue;
    }
    output += char;
  }
  return output;
}
function parseIfValid(text, allowedAgents) {
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text);
    return validateRouteObject(value, allowedAgents) ? value : null;
  } catch (error) {
    return null;
  }
}
function successResult(via, route, directParseFailed, directParseError) {
  return {
    recovered: true,
    via,
    route,
    reason: null,
    directParseFailed,
    directParseError
  };
}
function failureResult(reason, directParseFailed = false, directParseError = null) {
  return {
    recovered: false,
    via: null,
    route: null,
    reason,
    directParseFailed,
    directParseError
  };
}
export function recoveOrchestratorRoute(rawOutput, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (opts.recoveryEnabled === false) return failureResult('recovery-disabled', null, null);
  if (typeof rawOutput !== 'string') return failureResult('raw-output-not-string');
  const allowed = resolveAllowedAgents(opts.allowedAgents, undefined);
  const trimmed = rawOutput.trim();
  if (trimmed === '') return failureResult('empty-output');
  let directParseFailed = false;
  let directParseError = null;
  let directValue = null;
  try {
    directValue = JSON.parse(trimmed);
  } catch (error) {
    directParseFailed = true;
    directParseError = error?.message ?? String(error);
  }
  if (!directParseFailed && validateRouteObject(directValue, allowed)) {
    return successResult('direct', directValue, false, null);
  }
  const normalized = normalizeJsonCharacters(trimmed);
  if (normalized !== trimmed) {
    const value = parseIfValid(normalized, allowed);
    if (value) return successResult('normalized-direct', value, directParseFailed, directParseError);
  }
  for (const candidate of extractBalancedJsonObjects(trimmed)) {
    const value = parseIfValid(candidate, allowed);
    if (value) return successResult('embedded-balanced', value, directParseFailed, directParseError);
  }
  if (normalized !== trimmed) {
    for (const candidate of extractBalancedJsonObjects(normalized)) {
      const value = parseIfValid(candidate, allowed);
      if (value) return successResult('normalized-embedded', value, directParseFailed, directParseError);
    }
  }
  const repaired = stripTrailingCommas(normalized);
  if (repaired !== normalized) {
    const directRepaired = parseIfValid(repaired, allowed);
    if (directRepaired) return successResult('repaired-direct', directRepaired, directParseFailed, directParseError);
    for (const candidate of extractBalancedJsonObjects(repaired)) {
      const value = parseIfValid(candidate, allowed);
      if (value) return successResult('repaired-embedded', value, directParseFailed, directParseError);
    }
  }
  return failureResult(directParseFailed ? 'no-valid-route-object' : 'direct-route-invalid', directParseFailed, directParseError);
}
export function applyRecoveredRoute(existingRoutingState, route) {
  if (!isPlainObject(route)) throw new Error('recovered route object required');
  const base = isPlainObject(existingRoutingState) ? existingRoutingState : {};
  return { ...base, routingDecision: route };
}
export function normalizeRoutingState(value) {
  if (value === undefined || value === null) return { ok: true, state: {} };
  if (isPlainObject(value)) return { ok: true, state: value };
  if (typeof value === 'string') {
    const normalized = normalizeJsonCharacters(value).trim();
    if (normalized === '') return { ok: true, state: {} };
    try {
      const parsed = JSON.parse(normalized);
      if (isPlainObject(parsed)) return { ok: true, state: parsed };
    } catch (error) {
      return { ok: false, error: 'existingState string must contain a JSON object' };
    }
    return { ok: false, error: 'existingState string must contain a JSON object' };
  }
  return { ok: false, error: 'existingState must be an object or JSON object string' };
}
function eventData(event) {
  if (!isPlainObject(event)) return {};
  if (isPlainObject(event.data)) return event.data;
  if (isPlainObject(event.payload)) return event.payload;
  return event;
}
function extractText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      const text = extractText(item);
      if (typeof text === 'string' && text !== '') parts.push(text);
    }
    return parts.length > 0 ? parts.join('') : null;
  }
  if (isPlainObject(value)) {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return extractText(value.content);
    if (Array.isArray(value.parts)) return extractText(value.parts);
  }
  return null;
}
export function extractRouteOutputFromEvent(event) {
  if (!isPlainObject(event)) return null;
  const data = eventData(event);
  const candidates = [
    data.rawOutput,
    data.rawText,
    data.output,
    data.text,
    data.content,
    data.message,
    data.raw,
    event.rawOutput,
    event.rawText
  ];
  for (const candidate of candidates) {
    const text = extractText(candidate);
    if (typeof text === 'string') return text;
  }
  return null;
}
export function isOrchestratorRouteEvent(event, routeEventTypes) {
  if (!isPlainObject(event) || typeof event.type !== 'string') return false;
  const configured = Array.isArray(routeEventTypes) && routeEventTypes.length > 0
    ? routeEventTypes.filter(value => typeof value === 'string' && value !== '')
    : DEFAULT_ROUTE_EVENT_TYPES;
  if (configured.includes(event.type)) return true;
  const tails = [
    '/orchesstrator-output',
    '/orchesstrator-route-output',
    '/orchesstrator-parse-failure',
    '/orchesstrator/output',
    '/orchesstrator/route-output',
    '/orchesstrator/parse-failure'
  ];
  for (const tail of tails) {
    if (event.type.length > tail.length && event.type.slice(-tail.length) === tail) return true;
  }
  const data = eventData(event);
  const kind = data.kind ?? data.eventType;
  const kinds = ['orchesstrator-output', 'orchesstrator-route-output', 'orchesstrator-parse-failure'];
  return typeof kind === 'string' && kinds.includes(kind);
}
function isSessionEndEvent(event) {
  return event?.type === 'session/end' || event?.type === 'session/closed' || event?.type === 'session/deleted';
}
function extractStateFromEvent(event) {
  const data = eventData(event);
  const candidates = [data.routingState, data.existingState, data.graphState, data.state, event.routingState];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  return null;
}
function extractAllowedFromEvent(event) {
  const data = eventData(event);
  return data.allowedAgents ?? data.allowedAgentNames;
}
function sessionKey(session, fallback) {
  const candidates = [session?.id, session?.sessionId, fallback?.sessionId];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return null;
}
function getSessionBucket(states, key) {
  let bucket = states.get(key);
  if (!bucket) {
    bucket = { routingState: {} };
    states.set(key, bucket);
  }
  return bucket;
}
export function apply(ctx, config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const configuredAllowed = cfg.allowedAgents ?? cfg.allowedAgentNames;
  const routeEventTypes = cfg.routeEventTypes;
  const states = new Map();
  ctx.tools.register({
    name: 'orchesstrator_json_recover',
    description: 'Recover a usable orchestrator routing object from malformed or embedded output, validate it against allowed agent names, and write it into the routing graph state.',
    parameters: {
      type: 'object',
      properties: {
        rawOutput: { type: 'string', description: 'Raw orchestrator output text that may be malformed or contain embedded JSON.' },
        existingState: { type: ['object', 'string'], description: 'Existing routing graph state as an object or a JSON object string.' },
        allowedAgents: { type: 'array', items: { type: 'string' }, description: 'Allowed agent names for the next field.' }
      },
      required: ['rawOutput']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args) || typeof args.rawOutput !== 'string') {
        throw new Error('rawOutput must be a string');
      }
      const sessionId = sessionKey(exec?.agent?.session, exec);
      let stateResult;
      if (args.existingState === undefined || args.existingState === null) {
        stateResult = { ok: true, state: sessionId ? getSessionBucket(states, sessionId).routingState : {} };
      } else {
        stateResult = normalizeRoutingState(args.existingState);
      }
      if (!stateResult.ok) throw new Error(stateResult.error);
      let allowed;
      if (args.allowedAgents !== undefined) {
        allowed = normalizeAllowedAgents(args.allowedAgents);
        if (allowed === null) throw new Error('allowedAgents must be an array of non-empty strings');
      } else {
        allowed = resolveAllowedAgents(undefined, configuredAllowed);
      }
      const result = recoveOrchestratorRoute(args.rawOutput, {
        recoveryEnabled: cfg.recoveryEnabled !== false,
        allowedAgents: allowed
      });
      if (!result.recovered) {
        return {
          recovered: false,
          via: null,
          route: null,
          reason: result.reason,
          directParseFailed: result.directParseFailed,
          directParseError: result.directParseError,
          routingState: stateResult.state
        };
      }
      const routingState = applyRecoveredRoute(stateResult.state, result.route);
      if (sessionId && cfg.recoveryEnabled !== false) {
        getSessionBucket(states, sessionId).routingState = routingState;
      }
      return {
        recovered: true,
        via: result.via,
        route: result.route,
        reason: null,
        directParseFailed: result.directParseFailed,
        directParseError: result.directParseError,
        routingState
      };
    }
  });
  ctx.on('session/event', (session, event) => {
    if (!isPlainObject(event)) return;
    if (isSessionEndEvent(event)) {
      const endSessionId = sessionKey(session, event);
      if (endSessionId) states.delete(endSessionId);
      return;
    }
    if (!isOrchestratorRouteEvent(event, routeEventTypes)) return;
    const rawOutput = extractRouteOutputFromEvent(event);
    if (typeof rawOutput !== 'string') return;
    const sessionId = sessionKey(session, event);
    if (!sessionId) return;
    const bucket = getSessionBucket(states, sessionId);
    let existingState = bucket.routingState;
    const stateFromEvent = extractStateFromEvent(event);
    if (stateFromEvent !== null) {
      const normalizedState = normalizeRoutingState(stateFromEvent);
      if (normalizedState.ok) existingState = normalizedState.state;
    }
    const allowed = resolveAllowedAgents(extractAllowedFromEvent(event), configuredAllowed);
    const result = recoveOrchestratorRoute(rawOutput, {
      recoveryEnabled: cfg.recoveryEnabled !== false,
      allowedAgents: allowed
    });
    if (result.recovered) {
      bucket.routingState = applyRecoveredRoute(existingState, result.route);
    }
  }, { global: true });
  ctx.effect(() => () => {
    states.clear();
  });
}
