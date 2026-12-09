// LOCKED: false
// LOCKED: false
// GenoMAS permission-governance mechanism, published as the namespaced runtime
// service `genoMAS-permissions:router`.
//
// Paper basis:
//  - Appendix C.3: directed agent topology (six roles, 6/4/4/3/4/3 out-edges);
//    the asymmetric advisory edges are enforced (e.g. Domain Expert cannot
//    address the Statistician or the Code Reviewer).
//  - Appendix C.4: FIFO message queue; the environment validates sender and
//    receiver against the topology and only authorized messages are queued.
//  - Appendix C.5: self-messages (self-planning) are authorized.
//  - Appendix C.6: two-level (per-agent + global) timeout; on expiry the pending
//    queue is cleared and the partial results accumulated so far are returned.
//  - Appendix E.3: a deterministic fallback action sequence is used when the
//    planning output cannot be parsed.
//
// The plugin is pure and synchronous: no network, no subprocesses, no model
// calls, no environment variables, no external files. It publishes a governance
// service that the caller consults before dispatching a message; it does NOT
// replace the native sandbox-policy service, because the source paper governs
// inter-agent communication and execution time only, not filesystem, network or
// tool sandboxing.

const PLUGIN_NAME = 'genoMAS-permissions';
const SERVICE_KEY = 'genoMAS-permissions:router';

// Appendix C.3 directed topology: role -> roles it may address.
const DEFAULT_TOPOLOGY = {
  'PI Agent': ['PI Agent', 'GEO Agent', 'TCGA Agent', 'Statistician Agent', 'Code Reviewer', 'Domain Expert'],
  'GEO Agent': ['PI Agent', 'GEO Agent', 'Code Reviewer', 'Domain Expert'],
  'TCGA Agent': ['PI Agent', 'TCGA Agent', 'Code Reviewer', 'Domain Expert'],
  'Statistician Agent': ['PI Agent', 'Statistician Agent', 'Code Reviewer'],
  'Code Reviewer': ['PI Agent', 'GEO Agent', 'TCGA Agent', 'Statistician Agent'],
  'Domain Expert': ['PI Agent', 'GEO Agent', 'TCGA Agent'],
};

// Appendix E.3: predefined fallback action used when planning output cannot be
// parsed into an action.
const DEFAULT_FALLBACK_SEQUENCE = ['TASK_COMPLETED'];

// Appendix C.6 budgets. The installed entry receives no configuration, so the
// two-level budget must be finite out of the box; otherwise the timeout
// mechanism would be inert and the queue would never be cleared.
const DEFAULT_AGENT_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes per agent
const DEFAULT_GLOBAL_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours for the whole task

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTopology(raw) {
  if (raw === undefined || raw === null) {
    return cloneTopology(DEFAULT_TOPOLOGY);
  }
  if (!isPlainObject(raw)) {
    throw new TypeError('topology must be a plain object mapping role -> array of roles');
  }
  const out = {};
  for (const [role, targets] of Object.entries(raw)) {
    if (typeof role !== 'string' || role.length === 0) {
      throw new TypeError('topology role keys must be non-empty strings');
    }
    if (!Array.isArray(targets)) {
      throw new TypeError(`topology entry for role "${role}" must be an array of role names`);
    }
    const seen = new Set();
    const list = [];
    for (const target of targets) {
      if (typeof target !== 'string' || target.length === 0) {
        throw new TypeError(`topology entry for role "${role}" contains a non-string target`);
      }
      if (!seen.has(target)) {
        seen.add(target);
        list.push(target);
      }
    }
    out[role] = list;
  }
  return out;
}

function cloneTopology(topology) {
  const out = {};
  for (const [role, targets] of Object.entries(topology)) {
    out[role] = targets.slice();
  }
  return out;
}

function resolveBudget(config, key, fallback) {
  if (!Object.prototype.hasOwnProperty.call(config, key)) {
    return fallback;
  }
  const value = config[key];
  if (value === null) {
    // Explicit null keeps the documented escape hatch: disable this level.
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${key} must be null or a non-negative finite number`);
  }
  return value;
}

function createRouter(config = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError('router config must be a plain object');
  }
  const topology = normalizeTopology(config.topology);
  const fallbackSequence = Array.isArray(config.fallbackSequence)
    ? config.fallbackSequence.slice()
    : DEFAULT_FALLBACK_SEQUENCE.slice();
  for (const step of fallbackSequence) {
    if (typeof step !== 'string' || step.length === 0) {
      throw new TypeError('fallbackSequence entries must be non-empty strings');
    }
  }
  const agentTimeoutMs = resolveBudget(config, 'agentTimeoutMs', DEFAULT_AGENT_TIMEOUT_MS);
  const globalTimeoutMs = resolveBudget(config, 'globalTimeoutMs', DEFAULT_GLOBAL_TIMEOUT_MS);

  const queue = [];
  const results = [];
  const agentStartedAt = new Map();
  let globalStartedAt = null;
  let timedOut = false;
  let timeoutReason = null;

  function knownRole(role) {
    return Object.prototype.hasOwnProperty.call(topology, role);
  }

  function canCommunicate(sender, receiver) {
    if (typeof sender !== 'string' || typeof receiver !== 'string') {
      return false;
    }
    if (!knownRole(sender)) {
      return false;
    }
    return topology[sender].includes(receiver);
  }

  function validateMessage(message) {
    if (!isPlainObject(message)) {
      return { ok: false, reason: 'message must be a plain object' };
    }
    const { sender, receiver, type } = message;
    if (typeof sender !== 'string' || sender.length === 0) {
      return { ok: false, reason: 'message.sender must be a non-empty string' };
    }
    if (typeof receiver !== 'string' || receiver.length === 0) {
      return { ok: false, reason: 'message.receiver must be a non-empty string' };
    }
    if (typeof type !== 'string' || type.length === 0) {
      return { ok: false, reason: 'message.type must be a non-empty string' };
    }
    if (!knownRole(sender)) {
      return { ok: false, reason: `unknown sender role: ${sender}` };
    }
    if (!knownRole(receiver)) {
      return { ok: false, reason: `unknown receiver role: ${receiver}` };
    }
    if (!canCommunicate(sender, receiver)) {
      return { ok: false, reason: `topology forbids ${sender} -> ${receiver}` };
    }
    return { ok: true };
  }

  function expiryReason() {
    return timeoutReason === null ? 'budget exceeded' : timeoutReason;
  }

  function enqueue(message) {
    const verdict = validateMessage(message);
    if (!verdict.ok) {
      return { accepted: false, reason: verdict.reason };
    }
    if (timedOut) {
      return { accepted: false, reason: `router timed out: ${expiryReason()}` };
    }
    queue.push({
      sender: message.sender,
      receiver: message.receiver,
      type: message.type,
      content: message.content === undefined ? null : message.content,
    });
    return { accepted: true, pending: queue.length };
  }

  function startAgent(role, now) {
    if (typeof role !== 'string' || role.length === 0) {
      throw new TypeError('role must be a non-empty string');
    }
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError('now must be a finite number');
    }
    if (timedOut) {
      return { role, startedAt: now, timedOut: true, reason: expiryReason() };
    }
    if (globalStartedAt === null) {
      globalStartedAt = now;
    }
    agentStartedAt.set(role, now);
    return { role, startedAt: now, timedOut: false };
  }

  function clearQueue(reason) {
    timedOut = true;
    timeoutReason = reason;
    const cleared = queue.length;
    queue.length = 0;
    return { cleared, reason };
  }

  function checkTimeouts(now) {
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError('now must be a finite number');
    }
    if (timedOut) {
      return { timedOut: true, reason: timeoutReason, cleared: 0, results: results.slice() };
    }
    if (globalTimeoutMs !== null && globalStartedAt !== null && now - globalStartedAt > globalTimeoutMs) {
      const cleared = clearQueue('global-timeout');
      return { timedOut: true, reason: cleared.reason, cleared: cleared.cleared, results: results.slice() };
    }
    if (agentTimeoutMs !== null) {
      for (const [role, startedAt] of agentStartedAt.entries()) {
        if (now - startedAt > agentTimeoutMs) {
          const cleared = clearQueue(`agent-timeout:${role}`);
          return { timedOut: true, reason: cleared.reason, cleared: cleared.cleared, results: results.slice() };
        }
      }
    }
    return { timedOut: false, reason: null, cleared: 0, results: results.slice() };
  }

  function drain(now = Date.now()) {
    const timeout = checkTimeouts(now);
    if (timeout.timedOut) {
      return { delivered: [], timedOut: true, reason: timeout.reason, results: timeout.results };
    }
    const delivered = [];
    while (queue.length > 0) {
      const message = queue.shift();
      delivered.push(message);
      results.push({ sender: message.sender, receiver: message.receiver, type: message.type });
    }
    return { delivered, timedOut: false, reason: null, results: results.slice() };
  }

  function selectFallback(attempted) {
    if (attempted !== undefined && attempted !== null) {
      if (typeof attempted !== 'string') {
        throw new TypeError('attempted action must be a string when provided');
      }
      if (fallbackSequence.includes(attempted)) {
        return attempted;
      }
    }
    return fallbackSequence.length > 0 ? fallbackSequence[0] : null;
  }

  function snapshot() {
    return {
      pending: queue.length,
      results: results.slice(),
      timedOut,
      timeoutReason,
      topology: cloneTopology(topology),
    };
  }

  return {
    canCommunicate,
    validateMessage,
    enqueue,
    startAgent,
    checkTimeouts,
    drain,
    selectFallback,
    snapshot,
    getTopology: () => cloneTopology(topology),
    budgets: { agentTimeoutMs, globalTimeoutMs },
  };
}

export const name = PLUGIN_NAME;
export const inject = [];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('apply requires a DSH context with provide()');
  }
  const router = createRouter(config);
  ctx.provide(SERVICE_KEY, router);
  return router;
}

export {
  createRouter,
  DEFAULT_TOPOLOGY,
  DEFAULT_FALLBACK_SEQUENCE,
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_GLOBAL_TIMEOUT_MS,
  SERVICE_KEY,
};

export default { name, inject, apply };