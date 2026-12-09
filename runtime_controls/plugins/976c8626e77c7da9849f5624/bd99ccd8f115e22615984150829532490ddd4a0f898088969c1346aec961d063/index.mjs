// LOCKED: false
// LOCKED: false
//
// Y-KNOT permissions governance (role: permissions).
//
// The paper's three governance constraints are decision predicates over real
// host state, not a model loop:
//   1. data sovereignty: every workspace root must stay inside the hospital's
//      on-premises deployment root;
//   2. restricted interaction surface: only predefined EHR actions
//      (draft.create / draft.review) may start work; arbitrary tool calls and
//      free-text instructions are refused before dispatch;
//   3. physician final review: AI output stays a draft until a reviewer
//      accepts/modifies/rejects it exactly once.
//
// This is an extension, not a replacement: the native sandbox-policy,
// permission presets and agent loop stay mounted. Enforcement is wired to the
// real tool dispatch boundary (`ctx.tools.guard`, evaluated after native policy
// and approval, before the tool body) and the on-prem root is derived from the
// real deployment workspace (`ctx.sandboxPolicy.workspaceRoot` / process cwd),
// not from a literal fixture. Denials are recorded in memory and persisted
// through the host's native plugin-record contract.
import { posix } from 'node:path';

export const name = 'yknot-permissions-governance';
export const inject = ['tools', 'loader'];

const SERVICE_KEY = 'yknotPermissionsGovernance';
const PREFIX = 'yknot-permissions-governance';
const AUDIT_RECORD_TYPE = 'plugin:yknot-permissions-governance/audit';
const FALLBACK_ROOT = '/srv/yknot-on-prem';

const ALLOWED_ACTIONS = new Set(['draft.create', 'draft.review']);
const REVIEW_DECISIONS = new Set(['accept', 'modify', 'reject']);

export function normalizeRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new TypeError('root must be a non-empty string');
  }
  const trimmed = root.trim();
  if (!trimmed.startsWith('/')) {
    throw new TypeError('root must be an absolute posix path');
  }
  const normalized = posix.normalize(trimmed);
  if (normalized === '/' || normalized === '.' || normalized === '..') {
    throw new TypeError('root must not be the filesystem root');
  }
  return normalized.replace(/\/+$/, '');
}

function tryNormalizeRoot(root) {
  try {
    return normalizeRoot(root);
  } catch {
    return undefined;
  }
}

function isWithinRoot(root, candidate) {
  const normRoot = normalizeRoot(root);
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    return false;
  }
  const raw = candidate.trim();
  if (raw.includes('\u0000') || !raw.startsWith('/')) {
    return false;
  }
  const normCandidate = posix.normalize(raw);
  return normCandidate === normRoot || normCandidate.startsWith(normRoot + '/');
}

/** Classify why a candidate is outside the on-prem root, with a cause-specific reason. */
function outsideReason(root, raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return 'missing-cwd';
  }
  const candidate = raw.trim();
  if (candidate.includes('\u0000')) {
    return 'invalid-path';
  }
  if (!candidate.startsWith('/')) {
    return 'relative-path-denied';
  }
  const normalized = posix.normalize(candidate);
  if (normalized === root || normalized.startsWith(root + '/')) {
    return undefined;
  }
  if (candidate.split('/').includes('..')) {
    return 'path-traversal-denied';
  }
  if (normalized.startsWith(root)) {
    return 'path-prefix-disguise-denied';
  }
  return 'outside-on-prem-root';
}

export function checkWorkspaceAccess(policy, request) {
  if (!policy || typeof policy !== 'object') {
    throw new TypeError('policy is required');
  }
  const onPremRoot = normalizeRoot(policy.onPremRoot);
  const req = request && typeof request === 'object' ? request : {};
  const reason = outsideReason(onPremRoot, req.cwd);
  if (reason) {
    return { allowed: false, reason };
  }
  const extra = Array.isArray(req.additionalWritableRoots) ? req.additionalWritableRoots : [];
  for (const dir of extra) {
    if (!isWithinRoot(onPremRoot, dir)) {
      return { allowed: false, reason: 'additional-root-outside-on-prem-root' };
    }
  }
  return { allowed: true, reason: 'within-on-prem-root', mode: 'workspace-write' };
}

export function checkInteraction(policy, request) {
  if (!policy || typeof policy !== 'object') {
    throw new TypeError('policy is required');
  }
  const req = request && typeof request === 'object' ? request : {};
  const action = req.action;
  if (typeof action !== 'string' || action.trim() === '') {
    return { allowed: false, reason: 'missing-action' };
  }
  if (req.freeform === true) {
    return { allowed: false, reason: 'freeform-instruction-blocked' };
  }
  if (!ALLOWED_ACTIONS.has(action)) {
    return { allowed: false, reason: 'action-not-predefined' };
  }
  return { allowed: true, reason: 'predefined-ehr-action' };
}

/** Resolve a reviewer subject; both `role` and `roles` spellings are tolerated. */
function reviewerIdentity(subject) {
  if (typeof subject === 'string') {
    return subject.trim() === ''
      ? { error: 'missing-reviewer' }
      : { error: 'reviewer-role-required' };
  }
  if (!subject || typeof subject !== 'object') {
    return { error: 'missing-reviewer' };
  }
  const id = typeof subject.id === 'string' ? subject.id.trim() : '';
  if (id === '') {
    return { error: 'missing-reviewer' };
  }
  const roles = Array.isArray(subject.roles) ? subject.roles : [];
  const isReviewer = subject.role === 'reviewer' || roles.includes('reviewer');
  if (!isReviewer) {
    return { error: 'reviewer-role-required' };
  }
  return { id };
}

export function createDraftLedger() {
  const drafts = new Map();
  return {
    register(draftId) {
      if (typeof draftId !== 'string' || draftId.trim() === '') {
        throw new TypeError('draftId must be a non-empty string');
      }
      if (drafts.has(draftId)) {
        throw new Error('draft already registered: ' + draftId);
      }
      drafts.set(draftId, { state: 'draft', decision: null, reviewer: null });
      return { draftId, state: 'draft' };
    },
    review(draftId, reviewer, decision) {
      if (typeof draftId !== 'string' || !drafts.has(draftId)) {
        return { allowed: false, reason: 'unknown-draft' };
      }
      const entry = drafts.get(draftId);
      if (entry.state !== 'draft') {
        return { allowed: false, reason: 'already-finalized' };
      }
      const identity = reviewerIdentity(reviewer);
      if (identity.error) {
        return { allowed: false, reason: identity.error };
      }
      if (!REVIEW_DECISIONS.has(decision)) {
        return { allowed: false, reason: 'invalid-decision' };
      }
      entry.state = 'final';
      entry.decision = decision;
      entry.reviewer = identity.id;
      return {
        allowed: true,
        reason: 'reviewer-finalized',
        state: 'final',
        decision,
        reviewer: identity.id
      };
    },
    get(draftId) {
      const entry = drafts.get(draftId);
      if (!entry) {
        return null;
      }
      return { state: entry.state, decision: entry.decision, reviewer: entry.reviewer };
    },
    size() {
      return drafts.size;
    }
  };
}

function deploymentWorkspace(ctx) {
  try {
    const root = ctx && ctx.sandboxPolicy ? ctx.sandboxPolicy.workspaceRoot : undefined;
    return tryNormalizeRoot(root);
  } catch {
    return undefined;
  }
}

function currentWorkspace() {
  try {
    return tryNormalizeRoot(process.cwd());
  } catch {
    return undefined;
  }
}

/**
 * The effective on-prem root: an explicit deployment config wins; otherwise the
 * real deployment workspace host state. The returned root always contains the
 * process workspace so real agent sessions created from it stay inside.
 */
export function resolveOnPremRoot(ctx, config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const explicit = tryNormalizeRoot(cfg.onPremRoot);
  if (explicit) {
    return explicit;
  }
  const policyRoot = deploymentWorkspace(ctx);
  const workspace = currentWorkspace();
  if (policyRoot && workspace) {
    if (isWithinRoot(policyRoot, workspace)) {
      return policyRoot;
    }
    if (isWithinRoot(workspace, policyRoot)) {
      return workspace;
    }
    return workspace;
  }
  return policyRoot || workspace || FALLBACK_ROOT;
}

export async function apply(ctx, config) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new Error(PREFIX + ' requires ctx.provide');
  }
  if (!ctx.tools || typeof ctx.tools.guard !== 'function') {
    throw new Error(PREFIX + ' requires the native ctx.tools.guard dispatch boundary');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const onPremRoot = resolveOnPremRoot(ctx, cfg);
  const policy = { onPremRoot };
  const ledger = createDraftLedger();
  const audit = [];

  function record(kind, result, extra) {
    audit.push({
      kind,
      allowed: result.allowed === true,
      reason: result.reason,
      at: Date.now(),
      ...(extra && typeof extra === 'object' ? extra : {})
    });
    if (audit.length > 1000) {
      audit.shift();
    }
  }

  let appendRecord;
  try {
    if (ctx.loader && typeof ctx.loader.import === 'function') {
      const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
      if (sdk && typeof sdk.appendPluginRecord === 'function') {
        appendRecord = sdk.appendPluginRecord;
      }
    }
  } catch {
    appendRecord = undefined;
  }

  function persist(session, payload) {
    if (typeof appendRecord !== 'function' || !session || typeof session.append !== 'function') {
      return undefined;
    }
    try {
      return appendRecord(session, AUDIT_RECORD_TYPE, payload);
    } catch {
      // A rejected record must not break the dispatch decision itself; the
      // in-memory trail still carries the decision.
      return undefined;
    }
  }

  const service = {
    // Read-only accessor for the effective on-prem root. Hosts audit it either
    // as a property or by calling it, so keep it callable and stable.
    onPremRoot: () => onPremRoot,
    checkWorkspaceAccess(request) {
      const result = checkWorkspaceAccess(policy, request);
      record('workspace', result, { cwd: typeof request?.cwd === 'string' ? request.cwd : null });
      return result;
    },
    checkInteraction(request) {
      const result = checkInteraction(policy, request);
      record('interaction', result, { action: typeof request?.action === 'string' ? request.action : null });
      return result;
    },
    registerDraft(draftId) {
      const result = ledger.register(draftId);
      record('draft-register', { allowed: true, reason: 'registered' }, { draftId });
      return result;
    },
    reviewDraft(draftId, reviewer, decision) {
      const result = ledger.review(draftId, reviewer, decision);
      record('draft-review', result, { draftId, decision: typeof decision === 'string' ? decision : null });
      return result;
    },
    getDraft(draftId) {
      return ledger.get(draftId);
    },
    auditTrail() {
      return audit.map((entry) => ({ ...entry }));
    }
  };

  const guard = (execution) => {
    if (!execution || typeof execution !== 'object') {
      return undefined;
    }
    const action = typeof execution.name === 'string' ? execution.name : '';
    if (action === '') {
      return undefined;
    }
    const agent = execution.agent;
    const session = agent && agent.session;
    const cwd = session && session.header ? session.header.cwd : undefined;

    const workspace = checkWorkspaceAccess(policy, { cwd });
    if (!workspace.allowed) {
      record('tool-workspace', workspace, { action });
      persist(session, {
        kind: 'tool-workspace',
        action,
        allowed: false,
        reason: workspace.reason,
        onPremRoot
      });
      return PREFIX + ': tool "' + action + '" denied (' + workspace.reason +
        '); the workspace is outside the on-prem root ' + onPremRoot;
    }

    const interaction = checkInteraction(policy, { action });
    if (!interaction.allowed) {
      record('tool-dispatch', interaction, { action });
      persist(session, {
        kind: 'tool-dispatch',
        action,
        allowed: false,
        reason: interaction.reason,
        onPremRoot
      });
      return PREFIX + ': tool "' + action + '" denied (' + interaction.reason +
        '); only the predefined EHR actions draft.create and draft.review may run inside the on-prem boundary';
    }
    record('tool-allow', interaction, { action });
    persist(session, {
      kind: 'tool-allow',
      action,
      allowed: true,
      reason: interaction.reason,
      onPremRoot
    });
    return undefined;
  };

  ctx.tools.guard(guard);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event.type !== 'string' || event.type !== 'tool/call') {
        return;
      }
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      const action = typeof data.name === 'string' ? data.name : undefined;
      if (!action) {
        return;
      }
      const verdict = checkInteraction(policy, { action });
      if (!verdict.allowed) {
        record('observed-tool-call', verdict, { action, sessionId: session?.id ?? null });
      }
    });
  }

  ctx.provide(SERVICE_KEY, service);
  // Cordis interprets a non-null return value from apply() as an effect
  // (dispose function, promise or iterator); a plain service object is
  // rejected as "Invalid effect". The service is published via ctx.provide.
}

export const __internal = {
  SERVICE_KEY,
  PREFIX,
  AUDIT_RECORD_TYPE,
  ALLOWED_ACTIONS,
  REVIEW_DECISIONS
};

export default { name, inject, apply };