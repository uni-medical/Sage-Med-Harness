// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'copilotj-kb';
const SERVICE_NAME = `${PREFIX}-service`;
const CONTEXT_NAME = `${PREFIX}-retrieved-experience`;
const MAX_ENTRIES = 500;
const MAX_WORKFLOWS = 200;
const MAX_CONTEXT_CHARS = 4000;

const STOPWORDS = new Set([
  'a','an','the','and','or','of','to','in','on','for','with','by','is','are','be','as','at','it','this','that','from','into','using','use','then','than','we','you','i'
]);

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

function assertNonEmptyString(value, label) {
  assertString(value, label);
  if (value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return value;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function normalizeText(text) {
  return assertString(text, 'text')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function tokenize(text) {
  const normalized = normalizeText(text);
  if (normalized.length === 0) return [];
  const raw = normalized.split(/\s+/);
  const out = [];
  const seen = new Set();
  for (const token of raw) {
    if (token.length === 0) continue;
    if (STOPWORDS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function clampString(value, max) {
  const s = String(value);
  if (s.length <= max) return s;
  return s.slice(0, max);
}

function sanitizeParams(params) {
  if (params === undefined || params === null) return {};
  assertPlainObject(params, 'params');
  const out = {};
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === null || value === undefined) {
      out[key] = null;
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new TypeError(`params.${key} must be a finite number`);
      }
      out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = clampString(value, 200);
    } else {
      throw new TypeError(`params.${key} must be a primitive value`);
    }
  }
  return out;
}

function sanitizeSteps(steps) {
  if (steps === undefined || steps === null) return [];
  if (!Array.isArray(steps)) {
    throw new TypeError('steps must be an array');
  }
  return steps.map((step, index) => {
    assertPlainObject(step, `steps[${index}]`);
    const tool = assertNonEmptyString(step.tool, `steps[${index}].tool`);
    const out = { tool: clampString(tool, 120) };
    // Preserve the original step shape: only carry `params` when the caller supplied one.
    if (step.params !== undefined && step.params !== null) {
      out.params = sanitizeParams(step.params);
    }
    return out;
  });
}

function sanitizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) {
    throw new TypeError('tags must be an array');
  }
  const out = [];
  const seen = new Set();
  for (const tag of tags) {
    const t = assertNonEmptyString(tag, 'tag').trim().toLowerCase();
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(clampString(t, 60));
  }
  return out;
}

function sanitizeOutcome(outcome) {
  if (outcome === undefined || outcome === null) return 'unknown';
  const value = assertNonEmptyString(outcome, 'outcome').trim().toLowerCase();
  if (value !== 'success' && value !== 'failure' && value !== 'unknown') {
    throw new TypeError('outcome must be one of success, failure, unknown');
  }
  return value;
}

function buildEntry(input) {
  assertPlainObject(input, 'experience');
  const task = assertNonEmptyString(input.task, 'task');
  const steps = sanitizeSteps(input.steps);
  const tags = sanitizeTags(input.tags);
  const outcome = sanitizeOutcome(input.outcome);
  const notes = input.notes === undefined || input.notes === null
    ? ''
    : clampString(assertString(input.notes, 'notes'), 500);
  const createdAt = input.createdAt === undefined || input.createdAt === null
    ? Date.now()
    : assertFiniteNumber(input.createdAt, 'createdAt');
  return {
    id: randomUUID(),
    task: clampString(task, 400),
    steps,
    tags,
    outcome,
    notes,
    createdAt,
    tokens: tokenize(`${task} ${tags.join(' ')} ${steps.map((s) => s.tool).join(' ')}`)
  };
}

function buildWorkflow(input) {
  assertPlainObject(input, 'workflow');
  const name = assertNonEmptyString(input.name, 'name');
  const steps = sanitizeSteps(input.steps);
  if (steps.length === 0) {
    throw new TypeError('workflow.steps must contain at least one step');
  }
  const tags = sanitizeTags(input.tags);
  const description = input.description === undefined || input.description === null
    ? ''
    : clampString(assertString(input.description, 'description'), 500);
  const createdAt = input.createdAt === undefined || input.createdAt === null
    ? Date.now()
    : assertFiniteNumber(input.createdAt, 'createdAt');
  return {
    id: randomUUID(),
    name: clampString(name, 200),
    description,
    steps,
    tags,
    createdAt,
    tokens: tokenize(`${name} ${description} ${tags.join(' ')} ${steps.map((s) => s.tool).join(' ')}`)
  };
}

function scoreTokens(queryTokens, docTokens) {
  if (queryTokens.length === 0 || docTokens.length === 0) return 0;
  const docSet = new Set(docTokens);
  let hits = 0;
  for (const token of queryTokens) {
    if (docSet.has(token)) hits += 1;
  }
  if (hits === 0) return 0;
  const coverage = hits / queryTokens.length;
  const specificity = hits / docSet.size;
  return coverage * 0.7 + specificity * 0.3;
}

function rankRecords(records, query, limit) {
  assertString(query, 'query');
  assertNonNegativeInteger(limit, 'limit');
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0 || limit === 0) return [];
  const scored = [];
  for (const record of records) {
    const score = scoreTokens(queryTokens, record.tokens);
    if (score > 0) scored.push({ record, score });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.record.createdAt !== a.record.createdAt) return b.record.createdAt - a.record.createdAt;
    return a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0;
  });
  return scored.slice(0, limit);
}

function formatStep(step) {
  const params = step.params ?? {};
  const keys = Object.keys(params);
  if (keys.length === 0) return step.tool;
  return `${step.tool}(${keys.map((k) => `${k}=${JSON.stringify(params[k])}`).join(', ')})`;
}

function formatExperience(entry) {
  const stepText = entry.steps.length === 0
    ? 'no recorded steps'
    : entry.steps.map(formatStep).join(' -> ');
  const tagText = entry.tags.length > 0 ? ` [tags: ${entry.tags.join(', ')}]` : '';
  const noteText = entry.notes ? ` note: ${entry.notes}` : '';
  return `- (${entry.outcome}) ${entry.task}${tagText}: ${stepText}${noteText}`;
}

function formatWorkflow(workflow) {
  const stepText = workflow.steps.map(formatStep).join(' -> ');
  const desc = workflow.description ? ` - ${workflow.description}` : '';
  return `- ${workflow.name}${desc}: ${stepText}`;
}

function buildContextText(experiences, workflows) {
  if (experiences.length === 0 && workflows.length === 0) return '';
  const parts = [];
  if (experiences.length > 0) {
    parts.push('Prior execution experiences (retrieved by lexical relevance):');
    for (const item of experiences) parts.push(formatExperience(item));
  }
  if (workflows.length > 0) {
    parts.push('Reusable validated workflows (retrieved by lexical relevance):');
    for (const item of workflows) parts.push(formatWorkflow(item));
  }
  const text = parts.join('\n');
  return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}\n[truncated]` : text;
}

function createKnowledgeBase(options = {}) {
  assertPlainObject(options, 'options');
  const maxEntries = options.maxEntries === undefined ? MAX_ENTRIES : assertNonNegativeInteger(options.maxEntries, 'maxEntries');
  const maxWorkflows = options.maxWorkflows === undefined ? MAX_WORKFLOWS : assertNonNegativeInteger(options.maxWorkflows, 'maxWorkflows');
  const experiences = [];
  const workflows = [];
  let query = '';

  function trim(list, max) {
    while (list.length > max) {
      list.shift();
    }
  }

  return {
    recordExperience(input) {
      const entry = buildEntry(input);
      experiences.push(entry);
      trim(experiences, maxEntries);
      return { ...entry, tokens: undefined };
    },
    recordWorkflow(input) {
      const workflow = buildWorkflow(input);
      workflows.push(workflow);
      trim(workflows, maxWorkflows);
      return { ...workflow, tokens: undefined };
    },
    setQuery(text) {
      query = assertString(text, 'query');
      return query;
    },
    getQuery() {
      return query;
    },
    searchExperiences(text, limit = 5) {
      return rankRecords(experiences, text, limit).map(({ record, score }) => ({
        id: record.id,
        task: record.task,
        steps: record.steps,
        tags: record.tags,
        outcome: record.outcome,
        notes: record.notes,
        createdAt: record.createdAt,
        score
      }));
    },
    searchWorkflows(text, limit = 5) {
      return rankRecords(workflows, text, limit).map(({ record, score }) => ({
        id: record.id,
        name: record.name,
        description: record.description,
        steps: record.steps,
        tags: record.tags,
        createdAt: record.createdAt,
        score
      }));
    },
    getExperience(id) {
      assertNonEmptyString(id, 'id');
      const found = experiences.find((e) => e.id === id);
      return found ? { ...found, tokens: undefined } : null;
    },
    getWorkflow(id) {
      assertNonEmptyString(id, 'id');
      const found = workflows.find((w) => w.id === id);
      return found ? { ...found, tokens: undefined } : null;
    },
    listExperiences() {
      return experiences.map((e) => ({ ...e, tokens: undefined }));
    },
    listWorkflows() {
      return workflows.map((w) => ({ ...w, tokens: undefined }));
    },
    size() {
      return { experiences: experiences.length, workflows: workflows.length };
    },
    buildContextText(limit = 5) {
      assertNonNegativeInteger(limit, 'limit');
      const exp = rankRecords(experiences, query, limit).map((r) => r.record);
      const wf = rankRecords(workflows, query, limit).map((r) => r.record);
      return buildContextText(exp, wf);
    }
  };
}

/** Service already published on this ctx, if any; used to keep apply idempotent. */
function existingService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (!ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  const existing = ctx.reflect.get(SERVICE_NAME);
  if (existing && typeof existing === 'object' && typeof existing.recordExperience === 'function') {
    return existing;
  }
  return undefined;
}

export const name = 'copilotj-knowledge-bank';
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  if (config !== undefined && config !== null && (typeof config !== 'object' || Array.isArray(config))) {
    throw new TypeError('config must be a plain object');
  }
  const options = config || {};

  // The native contract may re-enter apply on the same live ctx; cordis rejects a
  // second provide for the same name. Reuse the instance already serving this ctx.
  const published = existingService(ctx);
  if (published) return published;

  const kb = createKnowledgeBase({
    maxEntries: options.maxEntries,
    maxWorkflows: options.maxWorkflows
  });

  const service = {
    recordExperience: (input) => kb.recordExperience(input),
    recordWorkflow: (input) => kb.recordWorkflow(input),
    setQuery: (text) => kb.setQuery(text),
    getQuery: () => kb.getQuery(),
    searchExperiences: (text, limit) => kb.searchExperiences(text, limit),
    searchWorkflows: (text, limit) => kb.searchWorkflows(text, limit),
    getExperience: (id) => kb.getExperience(id),
    getWorkflow: (id) => kb.getWorkflow(id),
    listExperiences: () => kb.listExperiences(),
    listWorkflows: () => kb.listWorkflows(),
    size: () => kb.size(),
    buildContextText: (limit) => kb.buildContextText(limit)
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => {
        const text = kb.buildContextText(5);
        if (!text) return '';
        return `Relevant prior experience from the CopilotJ-style knowledge bank (lexical retrieval, not model-generated):\n${text}`;
      }
    });
  }

  return service;
}

export const __internal = {
  tokenize,
  scoreTokens,
  rankRecords,
  buildEntry,
  buildWorkflow,
  buildContextText,
  createKnowledgeBase,
  sanitizeParams,
  sanitizeSteps,
  sanitizeTags,
  sanitizeOutcome
};