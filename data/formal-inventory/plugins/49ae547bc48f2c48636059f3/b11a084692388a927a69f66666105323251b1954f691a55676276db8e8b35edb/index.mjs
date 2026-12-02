// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'wsi-task-router';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'wsiTaskRouter';
const CONTEXT_NAME = 'wsiTaskRouter.plan';
const SECTION_NAME = 'wsiTaskRouter.guidance';

const DEFAULT_MAX_MODELS = 3;

const TASK_TYPES = [
  'morphology',
  'diagnosis',
  'treatment',
  'report',
  'vqa',
  'unknown',
];

const DEFAULT_EXPERT_MAP = {
  morphology: 'morphology-expert',
  diagnosis: 'diagnosis-expert',
  treatment: 'treatment-expert',
  report: 'report-expert',
  vqa: 'vqa-expert',
  unknown: 'general-expert',
};

const DEFAULT_KEYWORDS = {
  morphology: [
    'morpholog',
    'architecture',
    'glandular',
    'stroma',
    'cellular pattern',
    'tissue structure',
    'describe the slide',
    'overall description',
  ],
  diagnosis: [
    'diagnos',
    'classification',
    'histological type',
    'subtype',
    'grading',
    'grade',
    'staging',
    'malignant',
    'carcinoma',
    'tumor type',
  ],
  treatment: [
    'treatment',
    'therapy',
    'prognos',
    'survival',
    'management',
    'recommend',
  ],
  report: [
    'report',
    'summarize the findings',
    'generate a report',
    'pathology report',
  ],
  vqa: [
    'how many',
    'is there',
    'are there',
    'what is the',
    'which of',
    'yes or no',
  ],
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeTaskType(value) {
  if (value === undefined || value === null) return null;
  const raw = assertNonEmptyString(value, 'taskType').toLowerCase();
  if (!TASK_TYPES.includes(raw)) {
    throw new RangeError(
      `taskType must be one of ${TASK_TYPES.join(', ')}, received ${raw}`,
    );
  }
  return raw;
}

function normalizeStringList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of strings`);
  }
  return value.map((item, index) =>
    assertNonEmptyString(item, `${label}[${index}]`).toLowerCase(),
  );
}

function normalizeModelEntry(entry, index) {
  if (!isPlainObject(entry)) {
    throw new TypeError(`models[${index}] must be an object`);
  }
  const id = assertNonEmptyString(entry.id, `models[${index}].id`);
  const tasks = normalizeStringList(entry.tasks, `models[${index}].tasks`);
  if (tasks.length === 0) {
    throw new RangeError(`models[${index}].tasks must not be empty`);
  }
  for (const task of tasks) {
    if (!TASK_TYPES.includes(task)) {
      throw new RangeError(
        `models[${index}].tasks contains unsupported task type ${task}`,
      );
    }
  }
  const priority =
    entry.priority === undefined || entry.priority === null
      ? 0
      : entry.priority;
  if (typeof priority !== 'number' || !Number.isFinite(priority)) {
    throw new TypeError(`models[${index}].priority must be a finite number`);
  }
  return { id, tasks: [...new Set(tasks)], priority };
}

function normalizeModels(models) {
  if (models === undefined || models === null) return [];
  if (!Array.isArray(models)) {
    throw new TypeError('models must be an array');
  }
  const normalized = models.map(normalizeModelEntry);
  const seen = new Set();
  for (const model of normalized) {
    if (seen.has(model.id)) {
      throw new RangeError(`duplicate model id: ${model.id}`);
    }
    seen.add(model.id);
  }
  return normalized;
}

function normalizeExpertMap(expertMap) {
  if (expertMap === undefined || expertMap === null) {
    return { ...DEFAULT_EXPERT_MAP };
  }
  if (!isPlainObject(expertMap)) {
    throw new TypeError('expertMap must be an object');
  }
  const result = { ...DEFAULT_EXPERT_MAP };
  for (const [key, value] of Object.entries(expertMap)) {
    const task = normalizeTaskType(key);
    if (task === null) {
      throw new TypeError('expertMap keys must be task type strings');
    }
    result[task] = assertNonEmptyString(value, `expertMap.${task}`);
  }
  return result;
}

function normalizeKeywords(keywords) {
  if (keywords === undefined || keywords === null) {
    return Object.fromEntries(
      Object.entries(DEFAULT_KEYWORDS).map(([task, list]) => [task, [...list]]),
    );
  }
  if (!isPlainObject(keywords)) {
    throw new TypeError('keywords must be an object');
  }
  const result = Object.fromEntries(
    Object.entries(DEFAULT_KEYWORDS).map(([task, list]) => [task, [...list]]),
  );
  for (const [key, value] of Object.entries(keywords)) {
    const task = normalizeTaskType(key);
    if (task === null) {
      throw new TypeError('keywords keys must be task type strings');
    }
    result[task] = normalizeStringList(value, `keywords.${task}`);
  }
  return result;
}

function normalizeMaxModels(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_MODELS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError('maxModels must be a positive integer');
  }
  return value;
}

/**
 * Deterministic task classification.
 * Explicit taskType wins; otherwise keyword scoring over the question text.
 * Ties are broken by TASK_TYPES declaration order for stability.
 */
export function classifyTask(question, options = {}) {
  const explicit = normalizeTaskType(options.taskType);
  if (explicit !== null) {
    return { taskType: explicit, matched: [], source: 'explicit' };
  }
  const text = normalizeText(question);
  if (text === '') {
    return { taskType: 'unknown', matched: [], source: 'empty' };
  }
  const keywords = normalizeKeywords(options.keywords);
  let bestTask = 'unknown';
  let bestScore = 0;
  let bestMatched = [];
  for (const task of TASK_TYPES) {
    if (task === 'unknown') continue;
    const list = keywords[task] || [];
    const matched = list.filter((kw) => kw !== '' && text.includes(kw));
    if (matched.length > bestScore) {
      bestScore = matched.length;
      bestTask = task;
      bestMatched = matched;
    }
  }
  if (bestScore === 0) {
    return { taskType: 'unknown', matched: [], source: 'no-match' };
  }
  return { taskType: bestTask, matched: bestMatched, source: 'keyword' };
}

/**
 * Select models relevant to a task type, ordered by priority desc then id asc.
 */
export function selectModels(models, taskType, maxModels = DEFAULT_MAX_MODELS) {
  const normalizedModels = normalizeModels(models);
  const task = normalizeTaskType(taskType);
  if (task === null) {
    throw new TypeError('taskType is required');
  }
  const limit = normalizeMaxModels(maxModels);
  const candidates = normalizedModels.filter((model) =>
    model.tasks.includes(task),
  );
  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return candidates.slice(0, limit).map((model) => model.id);
}

/**
 * Build a full routing plan: classification + expert + model list.
 */
export function buildPlan(input, options = {}) {
  if (!isPlainObject(input)) {
    throw new TypeError('input must be an object');
  }
  const question = input.question === undefined ? '' : input.question;
  if (typeof question !== 'string') {
    throw new TypeError('input.question must be a string');
  }
  const classification = classifyTask(question, {
    taskType: input.taskType,
    keywords: options.keywords,
  });
  const expertMap = normalizeExpertMap(options.expertMap);
  const expert = expertMap[classification.taskType] || expertMap.unknown;
  const models = selectModels(
    options.models,
    classification.taskType,
    options.maxModels,
  );
  return {
    taskType: classification.taskType,
    classificationSource: classification.source,
    matchedKeywords: classification.matched,
    expert,
    models,
    parallel: models.length > 1,
    hasImage: input.hasImage === true,
  };
}

function createRouter(config = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be an object');
  }
  const state = {
    models: normalizeModels(config.models),
    expertMap: normalizeExpertMap(config.expertMap),
    keywords: normalizeKeywords(config.keywords),
    maxModels: normalizeMaxModels(config.maxModels),
    lastPlan: null,
  };

  const service = {
    registerModel(entry) {
      const normalized = normalizeModelEntry(entry, state.models.length);
      if (state.models.some((model) => model.id === normalized.id)) {
        throw new RangeError(`duplicate model id: ${normalized.id}`);
      }
      state.models.push(normalized);
      return { ...normalized, tasks: [...normalized.tasks] };
    },
    listModels() {
      return state.models.map((model) => ({
        id: model.id,
        tasks: [...model.tasks],
        priority: model.priority,
      }));
    },
    classify(question, taskType) {
      return classifyTask(question, { taskType, keywords: state.keywords });
    },
    plan(input) {
      const plan = buildPlan(input, {
        models: state.models,
        expertMap: state.expertMap,
        keywords: state.keywords,
        maxModels: state.maxModels,
      });
      state.lastPlan = plan;
      return plan;
    },
    lastPlan() {
      return state.lastPlan === null ? null : { ...state.lastPlan };
    },
  };

  return { service, state };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const { service, state } = createRouter(config);

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => {
        const plan = state.lastPlan;
        if (plan === null) {
          return 'No routing plan has been computed yet for this session.';
        }
        const models = plan.models.length === 0 ? 'none' : plan.models.join(', ');
        return [
          `Task type: ${plan.taskType} (source: ${plan.classificationSource})`,
          `Assigned expert: ${plan.expert}`,
          `Candidate models: ${models}`,
          `Parallel dispatch: ${plan.parallel ? 'yes' : 'no'}`,
        ].join('\n');
      },
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 41,
      text: 'Route whole-slide-image questions through the task router: classify the task, pick the mapped expert, and dispatch the selected models in parallel before verification and summarization.',
    });
  }

  return service;
}

export const __internals = {
  SERVICE_KEY,
  CONTEXT_NAME,
  SECTION_NAME,
  TASK_TYPES,
  DEFAULT_EXPERT_MAP,
  DEFAULT_KEYWORDS,
  DEFAULT_MAX_MODELS,
  createRouter,
  randomUUID,
};
