// LOCKED: false
import { randomUUID } from 'node:crypto';

const PLUGIN_NAME = 'med-context-meeting-summary';
const SECTION_NAME = 'med-context-meeting-summary:previous-meetings';
const SECTION_ORDER = 40;
const MAX_SUMMARIES = 64;
const MAX_FIELD_CHARS = 4000;

const TEMPLATE_SECTIONS = ['agenda', 'teamMemberInput', 'recommendation', 'answers', 'nextSteps'];
const TEMPLATE_LABELS = {
  agenda: 'Agenda',
  teamMemberInput: 'Team Member Input',
  recommendation: 'Recommendation',
  answers: 'Answers',
  nextSteps: 'Next Steps',
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeText(value, field) {
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  if (trimmed.length > MAX_FIELD_CHARS) {
    throw new RangeError(`${field} exceeds ${MAX_FIELD_CHARS} characters`);
  }
  return trimmed;
}

/**
 * Validate and normalize a meeting summary record.
 * Pure function: no I/O, no clock, no randomness.
 */
export function normalizeSummary(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('summary must be a plain object');
  }
  const out = {};
  for (const key of TEMPLATE_SECTIONS) {
    out[key] = normalizeText(input[key], `summary.${key}`);
  }
  if (input.title !== undefined) {
    out.title = normalizeText(input.title, 'summary.title');
  }
  if (input.id !== undefined) {
    out.id = normalizeText(input.id, 'summary.id');
  }
  return out;
}

/**
 * Render a single summary using the fixed template.
 */
export function renderSummary(summary) {
  const normalized = normalizeSummary(summary);
  const lines = [];
  if (normalized.title) {
    lines.push(`### ${normalized.title}`);
  }
  for (const key of TEMPLATE_SECTIONS) {
    lines.push(`#### ${TEMPLATE_LABELS[key]}`);
    lines.push(normalized[key]);
  }
  return lines.join('\n');
}

/**
 * Render the list of previous meeting summaries for prompt injection.
 * Returns an empty string when there are no summaries.
 */
export function renderPreviousMeetings(summaries) {
  if (!Array.isArray(summaries)) {
    throw new TypeError('summaries must be an array');
  }
  if (summaries.length === 0) {
    return '';
  }
  const blocks = summaries.map((s, i) => {
    const rendered = renderSummary(s);
    return `## Previous meeting ${i + 1}\n${rendered}`;
  });
  return ['Here are summaries of the previous meetings:', ...blocks].join('\n\n');
}

/**
 * Render the merge input for parallel meetings: multiple summaries of the same agenda.
 */
export function renderMergeInput(summaries) {
  if (!Array.isArray(summaries)) {
    throw new TypeError('summaries must be an array');
  }
  if (summaries.length === 0) {
    throw new RangeError('merge requires at least one summary');
  }
  const blocks = summaries.map((s, i) => {
    const rendered = renderSummary(s);
    return `## Parallel meeting ${i + 1}\n${rendered}`;
  });
  return ['Please read the summaries of multiple separate meetings about the same agenda.', ...blocks].join('\n\n');
}

/**
 * Bounded append: keeps the most recent MAX_SUMMARIES entries.
 */
export function appendSummary(list, summary) {
  if (!Array.isArray(list)) {
    throw new TypeError('list must be an array');
  }
  const normalized = normalizeSummary(summary);
  const next = [...list, normalized];
  if (next.length > MAX_SUMMARIES) {
    return next.slice(next.length - MAX_SUMMARIES);
  }
  return next;
}

/**
 * Create the in-memory store used by the plugin.
 */
export function createSummaryStore() {
  let summaries = [];
  return {
    add(summary) {
      summaries = appendSummary(summaries, summary);
      return summaries.length;
    },
    list() {
      return summaries.slice();
    },
    clear() {
      summaries = [];
    },
    render() {
      return renderPreviousMeetings(summaries);
    },
  };
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  const store = createSummaryStore();
  const maxSummaries = Number.isInteger(config.maxSummaries) && config.maxSummaries > 0
    ? Math.min(config.maxSummaries, MAX_SUMMARIES)
    : MAX_SUMMARIES;

  const service = {
    add(summary) {
      const normalized = normalizeSummary(summary);
      const current = store.list();
      const next = [...current, normalized];
      const bounded = next.length > maxSummaries ? next.slice(next.length - maxSummaries) : next;
      store.clear();
      for (const item of bounded) {
        store.add(item);
      }
      return store.list().length;
    },
    list() {
      return store.list();
    },
    clear() {
      store.clear();
    },
    render() {
      return store.render();
    },
    renderMerge(summaries) {
      return renderMergeInput(summaries);
    },
  };

  ctx.systemPrompt.context({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    text: () => {
      const rendered = store.render();
      return rendered.length > 0 ? rendered : '';
    },
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide('medContextMeetingSummary', service);
  }

  return service;
}

export default { name, inject, apply };
