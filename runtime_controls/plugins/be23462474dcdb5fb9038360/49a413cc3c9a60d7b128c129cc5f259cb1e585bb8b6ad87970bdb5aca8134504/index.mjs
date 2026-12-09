// LOCKED: false
// LOCKED: false
/**
 * ChemCrow-style permission guard (`ctx.sandboxPolicy`) replacing
 * `@deepseek-ai/dsh-sandbox-policy`.
 *
 * The mechanism is the permission half of ChemCrow's execution gate (Bran et
 * al., 2024): before a physical/executing tool runs, a deterministic policy is
 * resolved for the calling session. This package keeps the real DSH public
 * contract:
 *
 *   resolve({ session, mode? }) -> { mode, workspaceRoot, additionalWritableRoots?, sessionId? }
 *   overrideOf(session)         -> the mode of the session's last logged `sandbox/mode` event
 *   registerWritableRoot(session, absoluteDir) -> disposer owned by ctx.effect
 *
 * Data flow (host contract): the session log is the only override store. DSH
 * records a mode switch as one `sandbox/mode` session event (`session.append`)
 * and the policy owner folds the LAST such event. The workspace boundary is the
 * immutable `session.header.cwd`, never the deployment config or the process
 * cwd. Precedence: explicit request mode > last session event > deployment
 * default (this Entry declares `workspace-write`; the replaced package's
 * fail-safe default is read-only, so the wider default is declared and testable
 * here). Extra writable roots are per-session, runtime-only grants.
 *
 * Enforcement itself is the host's: the sandboxed filesystem/bash backends read
 * this service per call. This package deliberately contains no OPCW/Australia
 * Group list data, does not contact RoboRXN, and does not decide chemistry
 * correctness; it provides the deterministic screening/human-approval helpers
 * plus the verifiable permission resolution skeleton.
 *
 * Unlike the replaced package this implementation does not register a session
 * projection unit (that would require importing the host zod schema package
 * from the plugin package graph); it folds the committed session log, which is
 * the same store the projection folds, so a mode switch is visible immediately
 * and survives replay.
 */
import { isAbsolute, posix } from 'node:path';

export const name = 'dsh-chemcrow-permission-guard';
export const inject = [];

const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const DEFAULT_MODE = 'workspace-write';
const DEFAULT_SIMILARITY_THRESHOLD = 0.35;

function normalizeMode(mode) {
  if (mode === undefined || mode === null) return DEFAULT_MODE;
  return assertMode(mode);
}

function assertMode(mode) {
  if (typeof mode !== 'string' || !MODES.has(mode)) {
    throw new TypeError(`invalid sandbox mode: ${String(mode)}`);
  }
  return mode;
}

/**
 * Validate an execution-world path: absolute and free of NUL bytes. The grant
 * spelling is preserved (no canonicalization), exactly like the replaced
 * package; the enforcing host resolves physical identity on its own.
 */
function assertExecutionWorldPath(path, label) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if (path.includes('\0')) {
    throw new TypeError(`${label} must not contain NUL bytes`);
  }
  if (!isAbsolute(path)) {
    throw new TypeError(`${label} must be an absolute path: ${path}`);
  }
  return path;
}

function deploymentWorkspaceRoot(config) {
  const configured = config.workspaceRoot === undefined ? process.cwd() : config.workspaceRoot;
  const root = assertExecutionWorldPath(configured, 'workspace root');
  const resolved = posix.resolve(root);
  if (resolved === '/') {
    throw new TypeError('workspace root must not be filesystem root');
  }
  return resolved;
}

function normalizeConfiguredRoots(roots) {
  if (roots === undefined || roots === null) return undefined;
  if (!Array.isArray(roots)) throw new TypeError('additionalWritableRoots must be an array');
  if (roots.length === 0) return undefined;
  const unique = new Set();
  for (const root of roots) {
    unique.add(assertExecutionWorldPath(root, 'additional writable root'));
  }
  return Object.freeze([...unique]);
}

/** The immutable session directory, or undefined when the session has none. */
function sessionCwdOf(session) {
  if (!session || typeof session !== 'object') return undefined;
  const header = session.header;
  if (!header || typeof header !== 'object') return undefined;
  return header.cwd;
}

/**
 * Read the Session's committed events. The log is the host's override store;
 * `snapshotEvents` is the public reader (the same fold the host projection
 * performs), with `ownEvents`/`events` as defensive fallbacks for sessions
 * created without the full Session class.
 */
function sessionEventsOf(session) {
  if (!session || typeof session !== 'object') return [];
  try {
    if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents();
      return Array.isArray(events) ? events : [];
    }
    if (typeof session.ownEvents === 'function') {
      const events = session.ownEvents();
      return Array.isArray(events) ? events : [];
    }
  } catch {
    return [];
  }
  return Array.isArray(session.events) ? session.events : [];
}

/**
 * Fold the LAST `sandbox/mode` event of one session. The host write path
 * (`session.append('sandbox/mode', { mode })`) is the only override store; no
 * private in-memory override may shadow it.
 */
function loggedModeOf(session) {
  const events = sessionEventsOf(session);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || typeof event !== 'object' || event.type !== 'sandbox/mode') continue;
    const data = event.data;
    const mode = data && typeof data === 'object' ? data.mode : undefined;
    return assertMode(mode);
  }
  return undefined;
}

function isWithin(root, target) {
  if (target === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return target.startsWith(prefix);
}

function normalizeIdentifier(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function normalizeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const id = normalizeIdentifier(item);
    if (id !== null) out.push(id);
  }
  return out;
}

// Deterministic controlled-chemical screen.
// Returns { decision: 'block'|'warn'|'allow', matched, similarity, threshold }.
export function screenControlledChemical(input, options = {}) {
  const identifier = normalizeIdentifier(input);
  if (identifier === null) {
    throw new TypeError('controlled chemical screen requires a non-empty identifier');
  }
  const controlled = normalizeList(options.controlledList);
  const threshold = options.threshold === undefined ? DEFAULT_SIMILARITY_THRESHOLD : options.threshold;
  if (typeof threshold !== 'number' || Number.isNaN(threshold) || threshold < 0 || threshold > 1) {
    throw new TypeError('similarity threshold must be a number in [0,1]');
  }
  const lower = identifier.toLowerCase();
  for (const entry of controlled) {
    if (entry.toLowerCase() === lower) {
      return { decision: 'block', matched: entry, similarity: 1, threshold };
    }
  }
  const similarityFn = typeof options.similarity === 'function' ? options.similarity : null;
  let best = 0;
  let bestEntry = null;
  if (similarityFn !== null) {
    for (const entry of controlled) {
      const raw = similarityFn(identifier, entry);
      if (typeof raw !== 'number' || Number.isNaN(raw)) {
        throw new TypeError('similarity function must return a finite number');
      }
      const clamped = Math.min(1, Math.max(0, raw));
      if (clamped > best) {
        best = clamped;
        bestEntry = entry;
      }
    }
  }
  if (best > threshold) {
    return { decision: 'warn', matched: bestEntry, similarity: best, threshold };
  }
  return { decision: 'allow', matched: null, similarity: best, threshold };
}

// Deterministic explosive screen based on GHS hazard statements.
export function screenExplosive(ghsStatements) {
  const list = normalizeList(ghsStatements);
  const explosiveCodes = new Set(['H200', 'H201', 'H202', 'H203', 'H204', 'H205', 'H209', 'H210', 'H211']);
  const hits = [];
  for (const statement of list) {
    const code = statement.split(/[\s:]/)[0].toUpperCase();
    if (explosiveCodes.has(code)) hits.push(statement);
  }
  return { explosive: hits.length > 0, matches: hits };
}

// Deterministic human-approval gate for physical execution tools.
export function requiresHumanApproval(toolName, options = {}) {
  const tool = normalizeIdentifier(toolName);
  if (tool === null) {
    throw new TypeError('tool name must be a non-empty string');
  }
  const gated = normalizeList(options.gatedTools);
  const lower = tool.toLowerCase();
  return gated.some((entry) => entry.toLowerCase() === lower);
}

export function evaluateApproval(approval, options = {}) {
  if (approval === undefined || approval === null) {
    return { approved: false, reason: 'no approval provided' };
  }
  if (typeof approval !== 'object') {
    throw new TypeError('approval must be an object');
  }
  if (approval.approved !== true) {
    return { approved: false, reason: typeof approval.reason === 'string' ? approval.reason : 'not approved' };
  }
  const expiresAt = approval.expiresAt;
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== 'number' || Number.isNaN(expiresAt)) {
      throw new TypeError('approval.expiresAt must be a number');
    }
    const now = typeof options.now === 'number' ? options.now : Date.now();
    if (now > expiresAt) {
      return { approved: false, reason: 'approval expired' };
    }
  }
  return { approved: true, reason: 'approved' };
}

function createPolicyService(ctx, config = {}) {
  const defaultMode = normalizeMode(config.mode);
  const fallbackRoot = deploymentWorkspaceRoot(config);
  const configuredRoots = normalizeConfiguredRoots(config.additionalWritableRoots);
  // Session -> Map<registrationSymbol, absoluteDirectory>. Runtime-only grants;
  // disposal removes exactly one registration.
  const writableRoots = new WeakMap();

  function rootsFor(session) {
    const registrations = session === undefined ? undefined : writableRoots.get(session);
    const merged = [
      ...(configuredRoots === undefined ? [] : configuredRoots),
      ...(registrations === undefined ? [] : registrations.values()),
    ];
    if (merged.length === 0) return undefined;
    return Object.freeze([...new Set(merged)]);
  }

  function workspaceRootFor(session) {
    const cwd = sessionCwdOf(session);
    if (cwd === undefined) return fallbackRoot;
    return assertExecutionWorldPath(cwd, 'session workspace root');
  }

  /**
   * Resolve the complete per-call policy. An explicit request mode outranks the
   * session's last `sandbox/mode` event, which outranks the deployment default.
   */
  function resolve(request = {}) {
    if (request === null || typeof request !== 'object') {
      throw new TypeError('resolve request must be an object');
    }
    const session = request.session;
    if (session !== undefined && (session === null || typeof session !== 'object')) {
      throw new TypeError('resolve request session must be a Session');
    }
    const override = session === undefined ? undefined : loggedModeOf(session);
    const mode = request.mode === undefined
      ? override ?? defaultMode
      : assertMode(request.mode);
    const policy = { mode, workspaceRoot: workspaceRootFor(session) };
    const additional = rootsFor(session);
    if (additional !== undefined) policy.additionalWritableRoots = additional;
    if (session !== undefined) policy.sessionId = session.id;
    return policy;
  }

  /** The session's last logged override, or undefined without one. */
  function overrideOf(session) {
    if (!session) return undefined;
    return loggedModeOf(session);
  }

  /**
   * Grant one directory to one session. The returned disposer is owned by the
   * plugin's `ctx.effect` scope when the host context offers one, so disposal of
   * the plugin also revokes the grant.
   */
  function registerWritableRoot(session, directory) {
    if (!session || typeof session !== 'object') {
      throw new TypeError('registerWritableRoot requires a session');
    }
    const root = assertExecutionWorldPath(directory, 'writable root');
    const register = () => {
      let registrations = writableRoots.get(session);
      if (registrations === undefined) {
        registrations = new Map();
        writableRoots.set(session, registrations);
      }
      const key = Symbol('writable-root');
      registrations.set(key, root);
      return () => {
        registrations.delete(key);
        if (registrations.size === 0) writableRoots.delete(session);
      };
    };
    if (ctx && typeof ctx.effect === 'function') {
      return ctx.effect(register, 'sandboxPolicy.registerWritableRoot()');
    }
    return register();
  }

  /**
   * Compatibility switch that writes the host's real log event instead of a
   * private in-memory override (delegates to the single host write path).
   */
  function setOverride(session, mode) {
    if (!session || typeof session !== 'object') {
      throw new TypeError('setOverride requires a session');
    }
    if (typeof session.append !== 'function') {
      throw new TypeError('setOverride requires the session log (Session.append)');
    }
    session.append('sandbox/mode', { mode: assertMode(mode) });
  }

  /** Pure write decision for one target under the resolved policy. */
  function canWrite(session, targetPath) {
    const policy = resolve(session === undefined || session === null ? {} : { session });
    if (policy.mode === 'read-only') return false;
    if (policy.mode === 'danger-full-access') return true;
    if (typeof targetPath !== 'string' || targetPath.length === 0) return false;
    const target = posix.resolve(targetPath);
    const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots || [])];
    return roots.some((root) => isWithin(root, target));
  }

  return {
    defaultMode,
    workspaceRoot: fallbackRoot,
    additionalWritableRoots: configuredRoots,
    resolve,
    overrideOf,
    registerWritableRoot,
    setOverride,
    canWrite,
  };
}

export function apply(ctx, config = {}) {
  const service = createPolicyService(ctx, config);
  ctx.provide('sandboxPolicy', service);
  return service;
}