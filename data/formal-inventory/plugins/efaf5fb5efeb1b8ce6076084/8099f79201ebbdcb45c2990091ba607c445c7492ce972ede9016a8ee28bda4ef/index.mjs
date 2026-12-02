// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'cognitive-bias-orchestrator';
export const inject = ['systemPrompt'];

export const PREFIX = 'cognitiveBiasOrchestrator';

export const ROLE_IDS = Object.freeze({
  INITIAL: 'initial-diagnostician',
  DEVIL: 'devil-advocate',
  EXPERT: 'expert',
  SENIOR: 'senior-doctor',
  RECORDER: 'recorder',
});

export const FRAMEWORKS = Object.freeze({
  '3': Object.freeze([ROLE_IDS.INITIAL, ROLE_IDS.DEVIL, ROLE_IDS.RECORDER]),
  '4': Object.freeze([ROLE_IDS.INITIAL, ROLE_IDS.DEVIL, ROLE_IDS.EXPERT, ROLE_IDS.RECORDER]),
  '4-C': Object.freeze([ROLE_IDS.INITIAL, ROLE_IDS.DEVIL, ROLE_IDS.SENIOR, ROLE_IDS.RECORDER]),
});

export const MAX_AGENTS = 4;
export const MIN_AGENTS = 3;

const ROLE_SPECS = Object.freeze({
  [ROLE_IDS.INITIAL]: Object.freeze({
    label: 'Junior Resident I',
    duty: 'present the initial working diagnosis, then reconsider the most probable differential and one alternative after discussion',
    biasFocus: Object.freeze(['anchoring']),
  }),
  [ROLE_IDS.DEVIL]: Object.freeze({
    label: "Junior Resident II (devil's advocate)",
    duty: 'critically appraise the initial diagnosis, name inconsistencies, and argue for alternative differentials',
    biasFocus: Object.freeze(['confirmation', 'anchoring']),
  }),
  [ROLE_IDS.EXPERT]: Object.freeze({
    label: 'Professional Expert',
    duty: 'supply subspecialty knowledge needed for the differential without steering the bias discussion',
    biasFocus: Object.freeze([]),
  }),
  [ROLE_IDS.SENIOR]: Object.freeze({
    label: 'Senior Doctor',
    duty: 'facilitate the discussion and explicitly examine cognitive biases in the initial diagnosis to counter premature closure',
    biasFocus: Object.freeze(['premature closure', 'availability']),
  }),
  [ROLE_IDS.RECORDER]: Object.freeze({
    label: 'Recorder',
    duty: 'summarize the discussion into a ranked differential list and extract key learning points',
    biasFocus: Object.freeze([]),
  }),
});

const PHASE_ORDER = Object.freeze(['initial', 'critique', 'expertise-or-bias', 'summary', 'reconsider']);

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

export function listRoles() {
  return Object.keys(ROLE_SPECS).map((id) => ({ id, ...ROLE_SPECS[id], biasFocus: [...ROLE_SPECS[id].biasFocus] }));
}

export function resolveFramework(framework) {
  const key = String(framework);
  const roles = FRAMEWORKS[key];
  if (!roles) {
    throw new RangeError(`unknown framework: ${key}; expected one of ${Object.keys(FRAMEWORKS).join(', ')}`);
  }
  return [...roles];
}

/**
 * Phase entries are objects produced by planDiscussion ({phase, speaker, instruction}).
 * Validate the phase name carried by each entry, not the entry object itself, and
 * require the entry to name a registered speaker. This is the check that previously
 * compared objects with strings and therefore rejected every plan.
 */
function phaseNameOf(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') return entry.phase;
  return undefined;
}

function phaseSpeakerProblem(entry) {
  if (!entry || typeof entry !== 'object') return 'must expose phase and speaker fields';
  if (typeof entry.speaker !== 'string' || !ROLE_SPECS[entry.speaker]) {
    return 'speaker must be a registered role id';
  }
  return null;
}

export function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') {
    return { ok: false, errors: ['plan must be an object'] };
  }
  if (!Array.isArray(plan.roles)) {
    errors.push('roles must be an array');
  } else {
    if (plan.roles.length < MIN_AGENTS || plan.roles.length > MAX_AGENTS) {
      errors.push(`roles length ${plan.roles.length} outside supported range ${MIN_AGENTS}-${MAX_AGENTS}`);
    }
    const seen = new Set();
    for (const role of plan.roles) {
      if (!ROLE_SPECS[role]) errors.push(`unknown role: ${String(role)}`);
      if (seen.has(role)) errors.push(`duplicate role: ${String(role)}`);
      seen.add(role);
    }
    if (!seen.has(ROLE_IDS.INITIAL)) errors.push('missing initial-diagnostician');
    if (!seen.has(ROLE_IDS.RECORDER)) errors.push('missing recorder');
    if (seen.has(ROLE_IDS.EXPERT) && seen.has(ROLE_IDS.SENIOR)) {
      errors.push('expert and senior-doctor are mutually exclusive in the 3/4/4-C frameworks');
    }
  }
  if (!Array.isArray(plan.phases)) {
    errors.push('phases must be an array');
  } else {
    const expected = PHASE_ORDER.slice(0, plan.phases.length);
    if (plan.phases.length !== PHASE_ORDER.length) {
      errors.push(`phases must contain ${PHASE_ORDER.length} entries`);
    }
    for (let i = 0; i < Math.min(expected.length, plan.phases.length); i += 1) {
      if (phaseNameOf(plan.phases[i]) !== expected[i]) {
        errors.push(`phase ${i} must be ${expected[i]}`);
        continue;
      }
      const speakerProblem = phaseSpeakerProblem(plan.phases[i]);
      if (speakerProblem) errors.push(`phase ${i} ${speakerProblem}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function planDiscussion(options = {}) {
  const framework = options.framework === undefined ? '4-C' : options.framework;
  const roles = resolveFramework(framework);
  const phases = [];
  for (const phase of PHASE_ORDER) {
    if (phase === 'initial') {
      phases.push({ phase, speaker: ROLE_IDS.INITIAL, instruction: 'state the initial working diagnosis and the evidence relied on' });
    } else if (phase === 'critique') {
      phases.push({ phase, speaker: ROLE_IDS.DEVIL, instruction: 'challenge the initial diagnosis and propose at least one alternative' });
    } else if (phase === 'expertise-or-bias') {
      if (roles.includes(ROLE_IDS.SENIOR)) {
        phases.push({ phase, speaker: ROLE_IDS.SENIOR, instruction: 'name the cognitive biases present and test for premature closure' });
      } else if (roles.includes(ROLE_IDS.EXPERT)) {
        phases.push({ phase, speaker: ROLE_IDS.EXPERT, instruction: 'add subspecialty knowledge relevant to the differential' });
      } else {
        phases.push({ phase, speaker: ROLE_IDS.DEVIL, instruction: 'restate the strongest counter-argument to the initial diagnosis' });
      }
    } else if (phase === 'summary') {
      phases.push({ phase, speaker: ROLE_IDS.RECORDER, instruction: 'summarize a ranked differential and key learning points' });
    } else {
      phases.push({ phase, speaker: ROLE_IDS.INITIAL, instruction: 'give the revised most probable diagnosis plus one alternative' });
    }
  }
  const plan = { id: randomUUID(), framework: String(framework), roles, phases, maxAgents: MAX_AGENTS };
  const check = validatePlan(plan);
  if (!check.ok) {
    throw new Error(`invalid discussion plan: ${check.errors.join('; ')}`);
  }
  return plan;
}

export function nextSpeaker(plan, turnIndex) {
  if (!plan || !Array.isArray(plan.phases)) throw new TypeError('plan with phases is required');
  if (!Number.isInteger(turnIndex) || turnIndex < 0) throw new RangeError('turnIndex must be a non-negative integer');
  if (turnIndex >= plan.phases.length) return null;
  const entry = plan.phases[turnIndex];
  return entry && typeof entry === 'object' ? entry.speaker : null;
}

export function buildRolePrompt(roleId, options = {}) {
  const spec = ROLE_SPECS[roleId];
  if (!spec) throw new RangeError(`unknown role: ${String(roleId)}`);
  const caseSummary = options.caseSummary === undefined ? '' : assertNonEmptyString(options.caseSummary, 'caseSummary');
  const lines = [
    `[${PREFIX}] Role: ${spec.label}`,
    `Duty: ${spec.duty}.`,
  ];
  if (spec.biasFocus.length > 0) {
    lines.push(`Bias focus: ${spec.biasFocus.join(', ')}.`);
  }
  lines.push('Stay within the assigned role; do not fabricate findings that were not provided.');
  lines.push('This prompt is an adaptation of the role structure described by Ke et al. (J Med Internet Res 2024;26:e59439); it is not a reproduction of the original prompts, which were not available.');
  if (caseSummary) lines.push(`Case material: ${caseSummary}`);
  return lines.join('\n');
}

export function summarizeTranscript(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const byRole = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new TypeError('each entry must be an object');
    const role = assertNonEmptyString(entry.role, 'entry.role');
    if (!ROLE_SPECS[role]) throw new RangeError(`unknown role in transcript: ${role}`);
    const text = assertNonEmptyString(entry.text, 'entry.text');
    byRole.set(role, (byRole.get(role) || 0) + text.length);
  }
  const speakers = [...byRole.keys()];
  return {
    turns: entries.length,
    speakers,
    silentRoles: Object.keys(ROLE_SPECS).filter((r) => !byRole.has(r)),
    charactersByRole: Object.fromEntries(byRole),
  };
}

export function apply(ctx, config = {}) {
  const defaultFramework = config.framework === undefined ? '4-C' : String(config.framework);
  resolveFramework(defaultFramework);

  const service = {
    listRoles,
    planDiscussion: (options = {}) => planDiscussion({ framework: defaultFramework, ...options }),
    nextSpeaker,
    buildRolePrompt,
    summarizeTranscript,
    validatePlan,
    maxAgents: MAX_AGENTS,
  };

  ctx.provide(`${PREFIX}`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.protocol`,
      order: 60,
      text: [
        'Multi-role clinical discussion protocol (orchestration extension).',
        'When a diagnostic discussion is requested, run the phases in order: initial diagnosis, devil\'s-advocate critique, expert knowledge or explicit bias review, recorder summary, then a revised diagnosis with one alternative.',
        `Use at most ${MAX_AGENTS} speaking roles; a fifth role is not supported by this protocol.`,
        'This protocol adapts the role structure of Ke et al. 2024 and does not reproduce the original agent prompts.',
      ].join(' '),
    });
  }

  return service;
}