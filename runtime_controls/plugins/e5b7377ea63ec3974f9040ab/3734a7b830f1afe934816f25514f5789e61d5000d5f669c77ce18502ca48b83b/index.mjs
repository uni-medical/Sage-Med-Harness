// LOCKED: false
// LOCKED: false
/**
 * Discovery-gated admission for ICD-10-CM coding.
 *
 * Paper basis (Understanding the Limits of Agentic ICD Coding, §2.3/B.3): the
 * framework enforces discovery grounding at the tool layer. A code cannot be
 * verified or submitted unless it was returned by an earlier search/browse
 * tool, so a model cannot submit a code it merely hallucinated.
 *
 * The plugin contributes three things and deliberately does NOT replace the
 * native `sandboxPolicy` service:
 *   1. `discoveryGatedAdmissionLedger` — per-session DiscoveryLedger service;
 *   2. `submit_codes` — a model-visible tool that calls the ledger at the tool
 *      boundary and returns a structured `not-discovered` rejection;
 *   3. `discoveryGatedAdmissionPolicy` — a permissions extension that delegates
 *      to the native `@deepseek-ai/dsh-sandbox-policy` service for mode and
 *      session-override resolution, and only grants extra writable roots that
 *      stay inside the session workspace.
 *
 * Native `ctx.sandboxPolicy` owns enforcement for bash and filesystem tools.
 * Shadowing its service name breaks native activation and silently drops the
 * session `sandbox/mode` fold, so this entry must never provide that name.
 */

const PLUGIN_PREFIX = 'discoveryGatedAdmission';

/**
 * ICD-10-CM shape: a three-character category (letter, digit, digit-or-letter)
 * optionally followed by a decimal point and one to four extension characters.
 * The decimal point is optional only for three-character categories, so
 * `I10`, `K35.80`, and `T81.44XA` are accepted while `K35.80.1` is not.
 */
const CODE_RE = /^[A-Z][0-9][0-9A-Z](?:\.[0-9A-Z]{1,4})?$/;
const VALID_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

export const name = 'discovery-gated-admission';
export const inject = ['tools', 'sandboxPolicy'];

export function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (trimmed.length < 3 || trimmed.length > 8) return null;
  if (!CODE_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeCodeList(raw) {
  if (!Array.isArray(raw)) return { ok: false, reason: 'not-an-array', codes: [], invalid: [] };
  const codes = [];
  const invalid = [];
  for (const item of raw) {
    const code = normalizeCode(item);
    if (code === null) invalid.push(item);
    else codes.push(code);
  }
  if (invalid.length > 0) return { ok: false, reason: 'invalid-code', codes, invalid };
  return { ok: true, reason: null, codes, invalid: [] };
}

export class DiscoveryLedger {
  constructor(options = {}) {
    this.sessionId = typeof options.sessionId === 'string' ? options.sessionId : 'default';
    this.discovered = new Map();
    this.verified = new Set();
    this.submitted = new Set();
    this.rejected = [];
    this.sequence = 0;
  }

  recordDiscovery(rawCode, source = 'search') {
    const code = normalizeCode(rawCode);
    if (code === null) return { ok: false, reason: 'invalid-code', code: null };
    if (typeof source !== 'string' || source.length === 0) {
      return { ok: false, reason: 'invalid-source', code };
    }
    this.sequence += 1;
    const existing = this.discovered.get(code);
    if (existing) {
      existing.sources.add(source);
      existing.lastSeenSeq = this.sequence;
      return { ok: true, reason: null, code, firstSeenSeq: existing.firstSeenSeq, duplicate: true };
    }
    this.discovered.set(code, {
      code,
      sources: new Set([source]),
      firstSeenSeq: this.sequence,
      lastSeenSeq: this.sequence,
    });
    return { ok: true, reason: null, code, firstSeenSeq: this.sequence, duplicate: false };
  }

  isDiscovered(rawCode) {
    const code = normalizeCode(rawCode);
    if (code === null) return false;
    return this.discovered.has(code);
  }

  canVerify(rawCode) {
    const code = normalizeCode(rawCode);
    if (code === null) return { allowed: false, reason: 'invalid-code', code: null };
    if (!this.discovered.has(code)) return { allowed: false, reason: 'not-discovered', code };
    return { allowed: true, reason: null, code };
  }

  recordVerification(rawCode) {
    const gate = this.canVerify(rawCode);
    if (!gate.allowed) return { ok: false, reason: gate.reason, code: gate.code };
    this.verified.add(gate.code);
    return { ok: true, reason: null, code: gate.code };
  }

  canSubmit(rawCode) {
    const code = normalizeCode(rawCode);
    if (code === null) return { allowed: false, reason: 'invalid-code', code: null };
    if (!this.discovered.has(code)) return { allowed: false, reason: 'not-discovered', code };
    return { allowed: true, reason: null, code };
  }

  submit(rawCodes) {
    const normalized = normalizeCodeList(rawCodes);
    if (!normalized.ok) {
      this.rejected.push({ reason: normalized.reason, at: this.sequence });
      return { ok: false, reason: normalized.reason, accepted: [], rejected: normalized.invalid };
    }
    const accepted = [];
    const rejected = [];
    for (const code of normalized.codes) {
      const gate = this.canSubmit(code);
      if (gate.allowed) accepted.push(code);
      else rejected.push(code);
    }
    if (rejected.length > 0) {
      this.rejected.push({ reason: 'not-discovered', codes: rejected.slice(), at: this.sequence });
      return { ok: false, reason: 'not-discovered', accepted: [], rejected };
    }
    for (const code of accepted) this.submitted.add(code);
    return { ok: true, reason: null, accepted, rejected: [] };
  }

  snapshot() {
    return {
      sessionId: this.sessionId,
      discovered: [...this.discovered.keys()].sort(),
      verified: [...this.verified].sort(),
      submitted: [...this.submitted].sort(),
      rejectedCount: this.rejected.length,
      sequence: this.sequence,
    };
  }
}

function normalizeDirectory(dir) {
  if (typeof dir !== 'string' || dir.length === 0) return null;
  let out = dir.replace(/\\/g, '/');
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function isWithin(child, parent) {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith('/') ? parent : parent + '/');
}

function unionRoots(left, right) {
  const out = [];
  for (const root of [...(left || []), ...(right || [])]) {
    if (!out.includes(root)) out.push(root);
  }
  return out.sort();
}

/**
 * Permissions extension over the native sandbox policy.
 *
 * `resolve` and `overrideOf` delegate to `ctx.sandboxPolicy` when present, so a
 * session's `sandbox/mode` event (including `read-only`) is never ignored. This
 * service only adds the session-workspace containment rule for extra writable
 * roots; it does not claim the native service name.
 */
export class AdmissionPolicyService {
  constructor(options = {}) {
    this.defaultMode = VALID_MODES.has(options.defaultMode) ? options.defaultMode : 'workspace-write';
    this.fallbackRoot = normalizeDirectory(options.fallbackRoot) || '/';
    this.delegate = options.delegate && typeof options.delegate.resolve === 'function' ? options.delegate : null;
    this.ledgers = new Map();
    this.writableRoots = new Map();
  }

  ledgerFor(session) {
    const key = session && typeof session.id === 'string' ? session.id : 'default';
    let ledger = this.ledgers.get(key);
    if (!ledger) {
      ledger = new DiscoveryLedger({ sessionId: key });
      this.ledgers.set(key, ledger);
    }
    return ledger;
  }

  sessionRoot(session) {
    const header = session && session.header ? session.header : null;
    const cwd = header && typeof header.cwd === 'string' ? normalizeDirectory(header.cwd) : null;
    return cwd || this.fallbackRoot;
  }

  /** Extra roots this extension registered for one session (already sorted). */
  additionalRoots(session) {
    const key = session && typeof session.id === 'string' ? session.id : null;
    if (key === null) return [];
    const set = this.writableRoots.get(key);
    return set ? [...set].sort() : [];
  }

  resolve(request = {}) {
    const session = request && request.session ? request.session : null;
    const requestedMode = request && typeof request.mode === 'string' && VALID_MODES.has(request.mode)
      ? request.mode
      : null;
    const ownRoots = this.additionalRoots(session);

    if (this.delegate) {
      const base = this.delegate.resolve({
        ...(session === null ? {} : { session }),
        ...(requestedMode === null ? {} : { mode: requestedMode }),
      });
      const result = { mode: base.mode, workspaceRoot: base.workspaceRoot };
      const additional = unionRoots(base.additionalWritableRoots, ownRoots);
      if (additional.length > 0) result.additionalWritableRoots = additional;
      return result;
    }

    const workspaceRoot = this.sessionRoot(session);
    const mode = requestedMode ?? this.overrideOf(session) ?? this.defaultMode;
    const result = { mode, workspaceRoot };
    if (ownRoots.length > 0) result.additionalWritableRoots = ownRoots;
    return result;
  }

  /** Native contract: the session's logged mode override, or undefined. */
  overrideOf(session) {
    if (!session) return undefined;
    if (this.delegate && typeof this.delegate.overrideOf === 'function') {
      return this.delegate.overrideOf(session);
    }
    return undefined;
  }

  registerWritableRoot(session, directory) {
    if (!session || typeof session.id !== 'string') {
      throw new TypeError('registerWritableRoot requires a session with an id');
    }
    const root = normalizeDirectory(directory);
    if (root === null) throw new TypeError('registerWritableRoot requires a non-empty directory');
    const workspaceRoot = this.delegate
      ? this.delegate.resolve({ session }).workspaceRoot
      : this.sessionRoot(session);
    if (!isWithin(root, workspaceRoot)) {
      throw new Error('writable root must be inside the session workspace root');
    }

    // Register with the enforcing owner first so a rejection leaves no state.
    const disposeDelegate = this.delegate && typeof this.delegate.registerWritableRoot === 'function'
      ? this.delegate.registerWritableRoot(session, root)
      : null;

    let set = this.writableRoots.get(session.id);
    if (!set) {
      set = new Set();
      this.writableRoots.set(session.id, set);
    }
    set.add(root);
    let active = true;
    return () => {
      if (!active) return false;
      active = false;
      const current = this.writableRoots.get(session.id);
      if (current) {
        current.delete(root);
        if (current.size === 0) this.writableRoots.delete(session.id);
      }
      if (disposeDelegate) disposeDelegate();
      return true;
    };
  }

  checkWrite(session, targetPath) {
    const target = normalizeDirectory(targetPath);
    if (target === null) return { allowed: false, reason: 'invalid-path' };
    const policy = this.resolve({ session });
    if (policy.mode === 'read-only') return { allowed: false, reason: 'read-only' };
    if (policy.mode === 'danger-full-access') return { allowed: true, reason: null };
    const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots || [])];
    for (const root of roots) {
      if (isWithin(target, root)) return { allowed: true, reason: null };
    }
    return { allowed: false, reason: 'outside-writable-roots' };
  }
}

const SUBMIT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'reason', 'accepted', 'rejected', 'submitted'],
  properties: {
    ok: { type: 'boolean' },
    reason: { type: 'string' },
    accepted: { type: 'array', items: { type: 'string' } },
    rejected: { type: 'array', items: { type: 'string' } },
    submitted: { type: 'array', items: { type: 'string' } },
  },
};

function rejectionText(value) {
  const rejected = Array.isArray(value.rejected) ? value.rejected.join(', ') : '';
  const reason = typeof value.reason === 'string' && value.reason.length > 0 ? value.reason : 'rejected';
  return `Submission rejected (${reason}): ${rejected.length > 0 ? rejected : 'no codes accepted'}. No code was submitted.`;
}

/**
 * Model-visible submission boundary. The model cannot commit a code that the
 * session ledger has not seen from an earlier discovery tool.
 */
function createSubmitTool(policy) {
  return {
    name: 'submit_codes',
    description: 'Submit final ICD-10-CM codes. Every code must have been returned by an earlier '
      + 'search or browse tool in this session; undiscovered codes are rejected with a structured '
      + 'not-discovered reason and nothing in the batch is submitted.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['codes'],
      properties: {
        codes: {
          type: 'array',
          items: { type: 'string' },
          description: 'ICD-10-CM codes to submit.',
        },
        sequencing_notes: {
          type: 'string',
          description: 'Optional companion-code sequencing rationale.',
        },
      },
    },
    output: {
      schema: SUBMIT_OUTPUT_SCHEMA,
      render(_args, value) {
        if (value && value.ok === true) {
          const accepted = Array.isArray(value.accepted) ? value.accepted.join(', ') : '';
          return [{ type: 'text', text: `Submitted ${accepted}.` }];
        }
        return [{ type: 'text', text: rejectionText(value || { rejected: [] }) }];
      },
    },
    async execute(args, exec) {
      const session = exec && exec.agent && exec.agent.session ? exec.agent.session : null;
      // An agentless call owns no discovery set, so every code is conservatively
      // undiscovered; it must never borrow another session's ledger.
      const ledger = session === null ? new DiscoveryLedger({ sessionId: 'agentless' }) : policy.ledgerFor(session);
      const raw = args && typeof args === 'object' && Array.isArray(args.codes) ? args.codes : null;
      if (raw === null) {
        return {
          ok: false,
          reason: 'invalid-code',
          accepted: [],
          rejected: [],
          submitted: [...ledger.snapshot().submitted],
        };
      }
      const normalized = normalizeCodeList(raw);
      if (!normalized.ok) {
        return {
          ok: false,
          reason: normalized.reason,
          accepted: [],
          rejected: normalized.invalid.map(item => typeof item === 'string' ? item : JSON.stringify(item)),
          submitted: [...ledger.snapshot().submitted],
        };
      }
      const result = ledger.submit(normalized.codes);
      return {
        ok: result.ok,
        reason: result.reason || '',
        accepted: result.accepted,
        rejected: result.rejected,
        submitted: [...ledger.snapshot().submitted],
      };
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('apply requires a DSH context with provide()');
  }
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('apply requires a DSH context with tools.register()');
  }

  const policy = new AdmissionPolicyService({
    defaultMode: config.defaultMode,
    fallbackRoot: config.fallbackRoot,
    delegate: ctx.sandboxPolicy,
  });

  // Never claim the native `sandboxPolicy` name: doing so prevents
  // @deepseek-ai/dsh-sandbox-policy from activating and drops the session
  // sandbox/mode fold that enforcing tools depend on.
  ctx.provide(PLUGIN_PREFIX + 'Policy', policy);
  ctx.provide(PLUGIN_PREFIX + 'Ledger', {
    forSession: (session) => policy.ledgerFor(session),
  });
  ctx.tools.register(createSubmitTool(policy));
  return policy;
}