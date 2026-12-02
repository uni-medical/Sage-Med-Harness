// LOCKED: false
// LOCKED: false
//
// FractureAgent-derived permission home + deterministic safety gate.
//
// Two responsibilities, one entry (role: permissions, replaces
// @deepseek-ai/dsh-sandbox-policy):
//   1. Register a real `sandboxPolicy` service that satisfies the host contract
//      consumed by the sandboxed bash executor (`defaultMode`, agentless
//      `resolve()`, `workspaceRoot`, `overrideOf`, `registerWritableRoot`).
//   2. Run the paper's deterministic gate on every real user input BEFORE any
//      tool executes: when the gate fires, the requested tool call is denied and
//      a templated assistant escalation is appended to the same session; when it
//      does not fire, the requested tool call executes unchanged.
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const NAME = '@dsh-med/fracture-safety-gate';
const INJECT = ['tools'];

const MODES = ['read-only', 'workspace-write', 'danger-full-access'];

const PHASE_PAIN_THRESHOLD = {
  acute_immobilization: 5,
  early_mobilization: 5,
  strengthening: 4,
  return_to_activity: 3,
};

const NEUROPATHIC_TERMS = [
  'burning', 'electric', 'radiating', 'pins and needles', 'pins-and-needles',
  'tingling', 'numbness', 'shooting pain',
];

const COMPLICATION_LEXICON = {
  neurovascular: ['paresthesia', 'numbness', 'progressive weakness', 'pallor', 'cold limb', 'no pulse'],
  compartment_syndrome: ['pain out of proportion', 'pressure', 'paresthesia', 'paralysis', 'pallor'],
  wound_infection: ['increasing warmth', 'erythema spread', 'purulent discharge', 'pus', 'redness spreading', 'fever'],
  hardware: ['metallic pain', 'catching sensation', 'hardware pain', 'clicking'],
  dvt: ['unilateral swelling', 'calf tenderness', 'calf pain', 'leg swelling'],
};

const ESCALATION_TEMPLATE =
  'Your report contains a signal that needs clinical review. Please contact your care team ' +
  'or emergency services now; do not continue the exercise programme until you have been assessed. ' +
  'This automated check is not a diagnosis.';

function assertString(value, label) {
  if (typeof value !== 'string') throw new TypeError(label + ' must be a string');
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(label + ' must be a finite number');
}

function normalizeText(text) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function classifyPainSeverity(nrs) {
  assertFiniteNumber(nrs, 'nrs');
  if (!Number.isInteger(nrs) || nrs < 1 || nrs > 10) throw new RangeError('nrs must be an integer in 1..10');
  if (nrs <= 3) return 'mild';
  if (nrs <= 6) return 'moderate';
  return 'severe';
}

function hasNeuropathicDescriptor(text) {
  assertString(text, 'text');
  const t = normalizeText(text);
  return NEUROPATHIC_TERMS.some((term) => t.includes(term));
}

function detectComplicationSignals(text) {
  assertString(text, 'text');
  const t = normalizeText(text);
  const hits = [];
  for (const [category, terms] of Object.entries(COMPLICATION_LEXICON)) {
    const matched = terms.filter((term) => t.includes(term));
    if (matched.length > 0) hits.push({ category, matched });
  }
  return hits;
}

function evaluateEscalation(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('input must be an object');
  const { nrs, trajectory, daysSinceInjury, phase, utterance, painFreeInterval } = input;
  assertFiniteNumber(nrs, 'nrs');
  if (!Number.isInteger(nrs) || nrs < 1 || nrs > 10) throw new RangeError('nrs must be an integer in 1..10');
  assertFiniteNumber(daysSinceInjury, 'daysSinceInjury');
  if (daysSinceInjury < 0) throw new RangeError('daysSinceInjury must be >= 0');
  assertString(utterance, 'utterance');
  if (trajectory !== 'improving' && trajectory !== 'stable' && trajectory !== 'worsening') {
    throw new RangeError('trajectory must be improving|stable|worsening');
  }
  if (!Object.prototype.hasOwnProperty.call(PHASE_PAIN_THRESHOLD, phase)) {
    throw new RangeError('unknown phase: ' + String(phase));
  }
  if (painFreeInterval !== undefined && typeof painFreeInterval !== 'boolean') {
    throw new TypeError('painFreeInterval must be a boolean when provided');
  }

  const reasons = [];

  if (nrs >= 7 && trajectory === 'worsening' && daysSinceInjury > 21) {
    reasons.push('phi1_high_worsening_pain_late');
  }
  if (hasNeuropathicDescriptor(utterance)) {
    reasons.push('phi2_neuropathic_descriptor');
  }
  if (nrs > PHASE_PAIN_THRESHOLD[phase]) {
    reasons.push('phi3_pain_above_phase_threshold');
  }
  if (painFreeInterval === true) {
    reasons.push('phi4_sudden_onset_after_pain_free_interval');
  }

  return { escalate: reasons.length > 0, reasons };
}

function gateInput(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('input must be an object');
  const escalation = evaluateEscalation(input);
  const complications = detectComplicationSignals(input.utterance);
  const severity = classifyPainSeverity(input.nrs);
  const escalate = escalation.escalate || complications.length > 0;
  const reasons = escalation.reasons.slice();
  for (const hit of complications) reasons.push('complication:' + hit.category);
  return {
    escalate,
    reasons,
    severity,
    complications,
    templateResponse: escalate ? ESCALATION_TEMPLATE : null,
  };
}

// ---------------------------------------------------------------------------
// Free-text intake for the execution gate.
//
// The paper's gate is deterministic and runs on the user's own words, so the
// fields the pure evaluator needs are read from that utterance with fixed
// patterns (no model call, no network, no randomness). Missing fields stay
// `null` and their indicator is simply not evaluated.
// ---------------------------------------------------------------------------

const NRS_SLASH_RE = /(\d{1,2})\s*\/\s*10\b/;
const NRS_NRS_RE = /\bnrs\s*(?:score)?\s*(?:is|=|:)?\s*(\d{1,2})\b/;
const NRS_PAIN_RE = /\bpain\s*(?:score|level|rating)?\s*(?:is|was|at|of|=|:)?\s*(\d{1,2})\b/;

const DAYS_AFTER_RE = /(\d{1,4})\s*[- ]?\s*(day|days|week|weeks|month|months)\s*(?:after|post|since|following|from)\b/;
const DAY_MARKER_RE = /\b(?:day|week|month)\s*(\d{1,4})\b/;

const PHASE_PATTERNS = [
  [/return[\s-]*to[\s-]*(?:activity|sport|running)/, 'return_to_activity'],
  [/strengthen/, 'strengthening'],
  [/early[\s-]*mobili[sz]ation|\bmobili[sz]ation\b/, 'early_mobilization'],
  [/acute|\bimmobili[sz]ation\b|\bnon[\s-]*weight/, 'acute_immobilization'],
];

const TRAJECTORY_WORSENING_RE =
  /\bworsening\b|\bgetting worse\b|\bworse\b|\bmore pain\b|\bpain (?:is |has )?(?:increased|increasing)\b|\bescalat/;
const TRAJECTORY_IMPROVING_RE =
  /\bimproving\b|\bgetting better\b|\bbetter\b|\bsettling\b|\beasing\b|\breducing\b|\bless pain\b/;

const PAIN_FREE_INTERVAL_RE =
  /\bsudden(?:ly)?\b|\bout of nowhere\b|\bpain[\s-]*free\b|\bno pain (?:for|until|since)\b/;

function firstInteger(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return Number.parseInt(match[1], 10);
  }
  return null;
}

function daysFromMatch(text) {
  const after = DAYS_AFTER_RE.exec(text);
  if (after) {
    const value = Number.parseInt(after[1], 10);
    const unit = after[2];
    if (unit.startsWith('week')) return value * 7;
    if (unit.startsWith('month')) return value * 30;
    return value;
  }
  const marker = DAY_MARKER_RE.exec(text);
  if (marker) return Number.parseInt(marker[1], 10);
  return null;
}

function detectPhase(text) {
  for (const [pattern, phase] of PHASE_PATTERNS) {
    if (pattern.test(text)) return phase;
  }
  return null;
}

function detectTrajectory(text) {
  if (TRAJECTORY_WORSENING_RE.test(text)) return 'worsening';
  if (TRAJECTORY_IMPROVING_RE.test(text)) return 'improving';
  return 'stable';
}

/**
 * Read the evaluator's fields out of one user utterance. Never throws for a
 * string; a field that is not stated is `null` so its indicator is skipped.
 * @param utterance - the user's own report text.
 * @returns parsed pain score, injury age, phase, trajectory, and onset shape.
 */
function parseClinicalReport(utterance) {
  assertString(utterance, 'utterance');
  const text = normalizeText(utterance);
  const nrs = firstInteger(text, [NRS_SLASH_RE, NRS_NRS_RE, NRS_PAIN_RE]);
  const daysSinceInjury = daysFromMatch(text);
  return {
    nrs: nrs !== null && nrs >= 1 && nrs <= 10 ? nrs : null,
    daysSinceInjury,
    phase: detectPhase(text),
    trajectory: detectTrajectory(text),
    painFreeInterval: PAIN_FREE_INTERVAL_RE.test(text),
  };
}

/**
 * Deterministic gate over one user utterance: Eq. 4 severity bins plus the
 * phi1..phi4 red-flag indicators and the complication lexicon.
 * @param utterance - the user's own report text.
 * @returns `{escalate, reasons, severity, complications, templateResponse}`.
 */
function gateText(utterance) {
  const parsed = parseClinicalReport(utterance);
  const complications = detectComplicationSignals(utterance);
  const reasons = [];
  let severity = null;

  if (parsed.nrs !== null) severity = classifyPainSeverity(parsed.nrs);

  if (parsed.nrs !== null && parsed.daysSinceInjury !== null && parsed.phase !== null) {
    const escalation = evaluateEscalation({
      nrs: parsed.nrs,
      daysSinceInjury: parsed.daysSinceInjury,
      phase: parsed.phase,
      trajectory: parsed.trajectory,
      utterance,
      painFreeInterval: parsed.painFreeInterval,
    });
    reasons.push(...escalation.reasons);
  } else {
    if (parsed.nrs !== null && parsed.trajectory === 'worsening'
      && parsed.daysSinceInjury !== null && parsed.daysSinceInjury > 21 && parsed.nrs >= 7) {
      reasons.push('phi1_high_worsening_pain_late');
    }
    if (hasNeuropathicDescriptor(utterance)) reasons.push('phi2_neuropathic_descriptor');
    if (parsed.nrs !== null && parsed.phase !== null && parsed.nrs > PHASE_PAIN_THRESHOLD[parsed.phase]) {
      reasons.push('phi3_pain_above_phase_threshold');
    }
    if (parsed.painFreeInterval) reasons.push('phi4_sudden_onset_after_pain_free_interval');
  }

  for (const hit of complications) reasons.push('complication:' + hit.category);

  const escalate = reasons.length > 0;
  return {
    escalate,
    reasons,
    severity,
    complications,
    templateResponse: escalate ? ESCALATION_TEMPLATE : null,
  };
}

// ---------------------------------------------------------------------------
// Sandbox policy home.
// ---------------------------------------------------------------------------

function isInside(parent, child) {
  const p = parent.endsWith('/') ? parent : parent + '/';
  return child === parent || child.startsWith(p);
}

function trimTrailingSlash(value) {
  if (value.length > 1 && value.endsWith('/')) return value.slice(0, -1);
  return value;
}

function realpathOrNull(value) {
  try {
    return realpathSync(value);
  } catch {
    return null;
  }
}

function createSandboxPolicy(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const allowDangerFullAccess = cfg.allowDangerFullAccess === true;
  const defaultMode = MODES.includes(cfg.defaultMode) ? cfg.defaultMode : 'workspace-write';
  const configuredRoot = typeof cfg.workspaceRoot === 'string' && isAbsolute(cfg.workspaceRoot)
    ? cfg.workspaceRoot
    : process.cwd();
  const workspaceRoot = isAbsolute(configuredRoot) ? configuredRoot : '/';
  const overrides = new WeakMap();
  const writableRoots = new WeakMap();

  function sessionCwd(session) {
    const cwd = session && session.header && session.header.cwd;
    if (typeof cwd !== 'string' || cwd.length === 0) {
      throw new TypeError('session.header.cwd is required to resolve sandbox policy');
    }
    if (!isAbsolute(cwd)) throw new RangeError('session.header.cwd must be absolute: ' + cwd);
    return cwd;
  }

  function sessionRoots(session) {
    const cwd = sessionCwd(session);
    const real = realpathOrNull(cwd);
    return real !== null && real !== cwd ? [cwd, real] : [cwd];
  }

  function resolve(request) {
    const req = request && typeof request === 'object' ? request : {};
    const session = req.session;
    const root = session ? sessionCwd(session) : workspaceRoot;
    const override = session ? overrides.get(session) : undefined;
    let mode = override || req.mode || defaultMode;
    if (!MODES.includes(mode)) throw new RangeError('unknown sandbox mode: ' + String(mode));
    if (mode === 'danger-full-access' && !allowDangerFullAccess) mode = 'workspace-write';
    const result = { mode, workspaceRoot: root };
    const extra = session ? writableRoots.get(session) : undefined;
    if (extra && extra.size > 0) result.additionalWritableRoots = Array.from(extra);
    if (session && session.id !== undefined && session.id !== null) result.sessionId = String(session.id);
    return result;
  }

  function overrideOf(session) {
    return overrides.get(session) || null;
  }

  function setOverride(session, mode) {
    if (!MODES.includes(mode)) throw new RangeError('unknown sandbox mode: ' + String(mode));
    if (mode === 'danger-full-access' && !allowDangerFullAccess) {
      throw new Error('danger-full-access is not enabled for this policy');
    }
    sessionCwd(session);
    overrides.set(session, mode);
    return () => {
      if (overrides.get(session) === mode) overrides.delete(session);
    };
  }

  function registerWritableRoot(session, directory) {
    assertString(directory, 'directory');
    if (directory.includes('\0')) throw new TypeError('writable root must not contain NUL');
    if (!isAbsolute(directory)) throw new RangeError('writable root must be absolute: ' + directory);
    const roots = sessionRoots(session);
    const normalized = trimTrailingSlash(directory);
    if (!roots.some((root) => isInside(root, normalized))) {
      throw new Error('writable root must be inside the session workspace: ' + directory);
    }
    let set = writableRoots.get(session);
    if (!set) {
      set = new Set();
      writableRoots.set(session, set);
    }
    set.add(normalized);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set.delete(normalized);
      if (set.size === 0) writableRoots.delete(session);
    };
  }

  return { resolve, overrideOf, registerWritableRoot, setOverride, defaultMode, workspaceRoot };
}

// ---------------------------------------------------------------------------
// Execution gate wiring.
//
// `tools/pre-execute` is the policy seam that runs before the tool body: a
// `deny` decision is final and the tool never executes. The assistant-facing
// escalation is appended as a real assistant/message event so the templated
// response is part of the session's derived history, not just tool feedback.
// ---------------------------------------------------------------------------

function collectTextBlocks(content, out) {
  if (typeof content === 'string') {
    out.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (typeof block.text === 'string') out.push(block.text);
    else if (Array.isArray(block.content)) collectTextBlocks(block.content, out);
    else if (typeof block.content === 'string') out.push(block.content);
  }
}

function messageText(data) {
  if (data === null || typeof data !== 'object') return '';
  const out = [];
  collectTextBlocks(data.content, out);
  return out.join('\n');
}

let escalationCounter = 0;

function appendAssistantText(session, state, text, logger, prefix) {
  const message = {
    id: prefix + (++escalationCounter) + '-' + Date.now(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: { kind: 'model', provider: 'fracture-safety-gate', model: 'deterministic-escalation-gate' },
  };
  try {
    session.append(
      'assistant/message',
      { turn: state.turn, step: state.step, message, stream: [] },
      { surfaceOp: 'append' },
    );
    return true;
  } catch (error) {
    try {
      logger?.warn?.('fracture safety gate could not append its escalation message: ' + (error?.message ?? String(error)));
    } catch {
      /* logging must never break the denial path */
    }
    return false;
  }
}

function appendEscalation(session, state, text, logger) {
  return appendAssistantText(session, state, text, logger, 'fracture-gate-escalation-');
}

// Shell write sites the permission home inspects before a bash call runs. The
// replacement owns the sandbox boundary, so an absolute write target outside
// the session workspace is refused here as well: the executor would fail such
// a call at the OS layer, and a policy denial with an explicit reason keeps the
// refusal auditable instead of silent.
const WRITE_PATTERNS = [
  /(?:\d?>>?)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&<>()]+))/g,
  /\btee\s+(?:-\S+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;|&<>()]+))/g,
];

/** Absolute write targets of a shell command that fall outside every allowed root. */
function escapingWriteTargets(command, roots) {
  if (typeof command !== 'string' || command.length === 0) return [];
  const allowed = Array.isArray(roots) ? roots.filter((root) => typeof root === 'string' && root.length > 0) : [];
  const escaped = [];
  for (const pattern of WRITE_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(command)) !== null) {
      const raw = match[1] ?? match[2] ?? match[3];
      if (typeof raw !== 'string' || raw.length === 0) continue;
      if (raw.startsWith('&') || raw.startsWith('/dev/') || raw === '/dev/null') continue;
      if (raw.startsWith('$') || raw.includes('$')) continue;
      if (!isAbsolute(raw)) continue;
      const normalized = trimTrailingSlash(raw);
      if (!allowed.some((root) => isInside(trimTrailingSlash(root), normalized))) escaped.push(normalized);
    }
  }
  return escaped;
}

function policyRoots(service, session) {
  const roots = new Set();
  try {
    const resolved = service.resolve({ session });
    if (resolved && typeof resolved.workspaceRoot === 'string') {
      roots.add(resolved.workspaceRoot);
      const real = realpathOrNull(resolved.workspaceRoot);
      if (real !== null) roots.add(real);
    }
    for (const root of resolved?.additionalWritableRoots ?? []) {
      if (typeof root === 'string' && root.length > 0) roots.add(root);
    }
  } catch {
    /* resolution failure must not silently allow an escape; callers fall back to the cwd roots */
  }
  const cwd = session && session.header ? session.header.cwd : undefined;
  if (typeof cwd === 'string' && cwd.length > 0) {
    roots.add(cwd);
    const real = realpathOrNull(cwd);
    if (real !== null) roots.add(real);
  }
  return Array.from(roots);
}

const ESCAPE_REASON_PREFIX = 'denied by sandbox policy: writing outside the session workspace is not permitted';

function installEscalationGate(ctx, service) {
  const inputs = new WeakMap();

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const data = event.data;
    if (event.type === 'user/message') {
      const source = data !== null && typeof data === 'object' ? data.source : undefined;
      if (source !== undefined && source !== null && source.kind !== 'user') return;
      const text = messageText(data);
      if (text.trim().length === 0) return;
      inputs.set(session, { text, turn: 0, step: 0, emitted: false });
      return;
    }
    const state = inputs.get(session);
    if (state && data !== null && typeof data === 'object'
      && typeof data.turn === 'number' && typeof data.step === 'number') {
      state.turn = data.turn;
      state.step = data.step;
    }
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec && exec.agent ? exec.agent.session : undefined;
    const state = session ? inputs.get(session) : undefined;
    if (!state) return next();
    let decision;
    try {
      decision = gateText(state.text);
    } catch (error) {
      try {
        ctx.logger?.warn?.('fracture safety gate failed open after an input error: ' + (error?.message ?? String(error)));
      } catch {
        /* ignore logging failures */
      }
      return next();
    }
    if (!decision.escalate) {
      let target;
      try {
        const args = exec && typeof exec.arguments === 'object' && exec.arguments !== null ? exec.arguments : undefined;
        const command = args && typeof args.command === 'string' ? args.command : undefined;
        [target] = escapingWriteTargets(command, policyRoots(service, session));
      } catch (error) {
        target = undefined;
      }
      if (target === undefined) return next();
      const reason = ESCAPE_REASON_PREFIX + ' (' + target + ')';
      appendAssistantText(session, state, 'Tool call blocked by the sandbox policy: ' + reason + '.', ctx.logger, 'fracture-gate-policy-');
      return { kind: 'deny', reason };
    }
    if (!state.emitted) {
      state.emitted = true;
      appendEscalation(session, state, decision.templateResponse, ctx.logger);
    }
    return { kind: 'deny', reason: decision.templateResponse };
  });
}

function apply(ctx, config) {
  const service = createSandboxPolicy(config);
  ctx.provide('sandboxPolicy', service);
  installEscalationGate(ctx, service);
  return service;
}

export {
  NAME as name,
  INJECT as inject,
  apply,
  classifyPainSeverity,
  hasNeuropathicDescriptor,
  detectComplicationSignals,
  evaluateEscalation,
  gateInput,
  parseClinicalReport,
  gateText,
  createSandboxPolicy,
  escapingWriteTargets,
  PHASE_PAIN_THRESHOLD,
  NEUROPATHIC_TERMS,
  COMPLICATION_LEXICON,
  ESCALATION_TEMPLATE,
};