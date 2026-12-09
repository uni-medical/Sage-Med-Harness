// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'ctxmemory-case-anchor';
export const inject = ['systemPrompt'];

const PREFIX = 'ctxmemory-case-anchor';
const DEFAULT_MAX_OBSERVATIONS = 24;
const DEFAULT_MAX_OBSERVATION_CHARS = 6000;

const GROUNDING_RULE =
  'Stay grounded in the case material supplied above. Do not introduce symptoms, findings, diagnoses or treatments that are not supported by that material.';
const UNGROUNDED_MARKER =
  'No case material is anchored for this encounter. Do not assume any history; respond only from what is stated in the conversation.';
const LEAN_NOTE =
  'Explicit planning instructions are omitted in lean budget mode; plan implicitly across turns.';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeList(value) {
  if (value == null) return [];
  if (typeof value === 'string') return isNonEmptyString(value) ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (isNonEmptyString(item)) out.push(item.trim());
  }
  return out;
}

/**
 * Deterministically render the case anchor block.
 * Missing fields are omitted, never invented.
 */
export function buildCaseAnchor(caseInfo, options = {}) {
  const ungrounded = options.ungrounded === true;
  const lean = options.budgetMode === 'lean';
  const lines = [];
  const omitted = [];

  if (ungrounded) {
    lines.push(UNGROUNDED_MARKER);
  } else {
    const info = caseInfo && typeof caseInfo === 'object' ? caseInfo : {};
    const chiefComplaint = isNonEmptyString(info.chiefComplaint) ? info.chiefComplaint.trim() : null;
    const historySummary = isNonEmptyString(info.historySummary) ? info.historySummary.trim() : null;
    const medications = normalizeList(info.preAdmissionMedications);

    if (chiefComplaint) lines.push(`Chief complaint: ${chiefComplaint}`);
    else omitted.push('chiefComplaint');

    if (historySummary) lines.push(`History summary: ${historySummary}`);
    else omitted.push('historySummary');

    if (medications.length > 0) lines.push(`Pre-admission medications: ${medications.join('; ')}`);
    else omitted.push('preAdmissionMedications');

    if (lines.length === 0) {
      lines.push('No case fields were supplied; treat the case material as unavailable.');
    }
  }

  if (lean) {
    lines.push(LEAN_NOTE);
    omitted.push('explicitPlanningInstruction');
  }

  lines.push(GROUNDING_RULE);

  return { text: lines.join('\n'), omitted };
}

/**
 * Append one tool observation to a bounded buffer.
 * Returns a new buffer; input is not mutated.
 */
export function appendObservation(buffer, observation, limits = {}) {
  const maxCount = Number.isInteger(limits.maxObservations) && limits.maxObservations > 0
    ? limits.maxObservations
    : DEFAULT_MAX_OBSERVATIONS;
  const maxChars = Number.isInteger(limits.maxObservationChars) && limits.maxObservationChars > 0
    ? limits.maxObservationChars
    : DEFAULT_MAX_OBSERVATION_CHARS;

  const prev = Array.isArray(buffer) ? buffer.filter((entry) => isNonEmptyString(entry)) : [];
  const text = isNonEmptyString(observation) ? observation.trim() : null;
  if (text == null) {
    return { entries: prev.slice(), dropped: 0, rejected: true };
  }

  const next = prev.concat([text]);
  let dropped = 0;

  while (next.length > maxCount) {
    next.shift();
    dropped += 1;
  }

  let total = next.reduce((sum, entry) => sum + entry.length, 0);
  while (next.length > 1 && total > maxChars) {
    total -= next[0].length;
    next.shift();
    dropped += 1;
  }

  return { entries: next, dropped, rejected: false };
}

/**
 * Render the observation digest that is injected as dynamic context.
 */
export function renderObservationDigest(entries, dropped = 0) {
  const list = Array.isArray(entries) ? entries.filter((entry) => isNonEmptyString(entry)) : [];
  if (list.length === 0) {
    return 'No tool observations have been recorded for this encounter yet.';
  }
  const header = dropped > 0
    ? `Recorded tool observations (${list.length} retained, ${dropped} older observation(s) trimmed):`
    : `Recorded tool observations (${list.length} retained):`;
  const body = list.map((entry, index) => `${index + 1}. ${entry}`).join('\n');
  return `${header}\n${body}`;
}

export function apply(ctx, config = {}) {
  const options = config && typeof config === 'object' ? config : {};
  const budgetMode = options.budgetMode === 'lean' ? 'lean' : 'full';
  const ungrounded = options.ungrounded === true;
  const limits = {
    maxObservations: options.maxObservations,
    maxObservationChars: options.maxObservationChars,
  };

  const state = {
    caseInfo: options.caseInfo && typeof options.caseInfo === 'object' ? { ...options.caseInfo } : {},
    observations: [],
    dropped: 0,
    budgetMode,
    ungrounded,
  };

  const anchor = buildCaseAnchor(state.caseInfo, { ungrounded: state.ungrounded, budgetMode: state.budgetMode });

  ctx.systemPrompt.context({
    name: `${PREFIX}:case-anchor`,
    order: 10,
    text: anchor.text,
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:tool-observations`,
    order: 20,
    text: () => renderObservationDigest(state.observations, state.dropped),
  });

  const service = {
    getCaseAnchor() {
      return buildCaseAnchor(state.caseInfo, { ungrounded: state.ungrounded, budgetMode: state.budgetMode });
    },
    getObservations() {
      return { entries: state.observations.slice(), dropped: state.dropped };
    },
    recordObservation(observation) {
      const result = appendObservation(state.observations, observation, limits);
      if (!result.rejected) {
        state.observations = result.entries;
        state.dropped += result.dropped;
      }
      return { accepted: !result.rejected, count: state.observations.length, dropped: state.dropped };
    },
    getBudgetMode() {
      return state.budgetMode;
    },
    isUngrounded() {
      return state.ungrounded;
    },
  };

  ctx.provide(`${PREFIX}`, service);

  return service;
}
