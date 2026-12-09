// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'autoba-structured-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'autoba-structured-memory';
const SERVICE_NAME = `${PREFIX}:memory`;
const SECTION_NAME = `${PREFIX}:history`;
const CONTEXT_NAME = `${PREFIX}:history-context`;
const MAX_ENTRIES_DEFAULT = 200;
const MAX_CHARS_DEFAULT = 24000;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertNonEmptyString(v, label) {
  if (!isNonEmptyString(v)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v.trim();
}

function assertStringArray(v, label) {
  if (!Array.isArray(v)) {
    throw new TypeError(`${label} must be an array of strings`);
  }
  for (const item of v) {
    if (!isNonEmptyString(item)) {
      throw new TypeError(`${label} must contain only non-empty strings`);
    }
  }
  return v.map((s) => s.trim());
}

/**
 * Render the planning-phase memory block.
 * Mirrors the paper's planning memory template:
 *   data list, global goal, task plan.
 */
export function renderPlanningMemory({ dataList, globalGoal, tasks } = {}) {
  const data = assertStringArray(dataList, 'dataList');
  const goal = assertNonEmptyString(globalGoal, 'globalGoal');
  const plan = assertStringArray(tasks, 'tasks');
  const dataLines = data.map((d) => `- ${d}`).join('\n');
  const taskLines = plan.map((t, i) => `${i + 1}. ${t}`).join('\n');
  return [
    'You provided input in the format "file path: file description" in a list:',
    dataLines,
    '',
    `Your overarching goal is: ${goal}`,
    '',
    'Your plan involves the following tasks:',
    taskLines,
  ].join('\n');
}

/**
 * Render a single execution-phase memory entry.
 * Mirrors the paper's code-generation memory template:
 *   completed task, corresponding code, execution outcome.
 */
export function renderStepMemory({ task, code, outcome } = {}) {
  const t = assertNonEmptyString(task, 'task');
  const c = assertNonEmptyString(code, 'code');
  const o = assertNonEmptyString(outcome, 'outcome');
  return [
    `You successfully completed the task: ${t}`,
    'with the corresponding code:',
    c,
    `Execution outcome: ${o}`,
  ].join('\n');
}

/**
 * Create an in-memory append-only history store.
 * Pure logic; no I/O, no environment access.
 */
export function createHistoryStore({ maxEntries = MAX_ENTRIES_DEFAULT, maxChars = MAX_CHARS_DEFAULT } = {}) {
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new TypeError('maxEntries must be a positive integer');
  }
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new TypeError('maxChars must be a positive integer');
  }
  const entries = [];
  let planning = null;

  function totalChars() {
    let n = planning ? planning.length : 0;
    for (const e of entries) n += e.text.length;
    return n;
  }

  return {
    setPlanning(memory) {
      const text = assertNonEmptyString(memory, 'planning memory');
      planning = text;
      return text;
    },
    getPlanning() {
      return planning;
    },
    append({ task, code, outcome, id } = {}) {
      const text = renderStepMemory({ task, code, outcome });
      const entry = {
        id: isNonEmptyString(id) ? id.trim() : randomUUID(),
        task: task.trim(),
        code: code.trim(),
        outcome: outcome.trim(),
        text,
      };
      entries.push(entry);
      while (entries.length > maxEntries) entries.shift();
      while (totalChars() > maxChars && entries.length > 1) entries.shift();
      return entry;
    },
    hasTask(task) {
      const t = assertNonEmptyString(task, 'task');
      return entries.some((e) => e.task === t);
    },
    list() {
      return entries.map((e) => ({ ...e }));
    },
    size() {
      return entries.length;
    },
    render() {
      const parts = [];
      if (planning) parts.push(planning);
      for (const e of entries) parts.push(e.text);
      return parts.join('\n\n');
    },
    clear() {
      entries.length = 0;
      planning = null;
    },
  };
}

/**
 * Build the full prompt fragment from a store snapshot.
 * Returns '' when nothing has been recorded, so the section can be omitted.
 */
export function buildPromptFragment(store) {
  if (!store || typeof store.render !== 'function') {
    throw new TypeError('store must be a history store');
  }
  const text = store.render();
  if (!text) return '';
  return [
    '## Accumulated analysis history',
    'The following records summarize prior actions. Do not repeat steps that already succeeded.',
    '',
    text,
  ].join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  // A plugin context owns at most one memory for its scope. If this Entry is
  // applied again in the same live scope (for example, a host self-test that
  // re-runs the module it already activated), reuse the registered service
  // instead of registering a second, shadowing section/context pair, which the
  // system-prompt registry rejects by name.
  const registered = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  if (registered) {
    return registered;
  }
  const maxEntries = Number.isInteger(config.maxEntries) ? config.maxEntries : MAX_ENTRIES_DEFAULT;
  const maxChars = Number.isInteger(config.maxChars) ? config.maxChars : MAX_CHARS_DEFAULT;
  const store = createHistoryStore({ maxEntries, maxChars });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => buildPromptFragment(store),
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => buildPromptFragment(store),
    });
  }

  const service = {
    setPlanning(memory) {
      return store.setPlanning(memory);
    },
    recordStep(input) {
      return store.append(input);
    },
    hasTask(task) {
      return store.hasTask(task);
    },
    list() {
      return store.list();
    },
    size() {
      return store.size();
    },
    render() {
      return store.render();
    },
    clear() {
      store.clear();
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  return service;
}
