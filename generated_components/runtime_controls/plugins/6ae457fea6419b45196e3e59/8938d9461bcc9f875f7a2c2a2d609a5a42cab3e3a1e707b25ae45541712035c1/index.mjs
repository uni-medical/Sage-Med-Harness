// LOCKED: false
export const name = 'context-memory-world-model';
export const inject = ['systemPrompt', 'tools'];

export const MAX_TASKS_PER_CYCLE = 10;
const DEFAULT_SCOPE = 'default';

function requireState(state) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.entries)) {
    throw new Error('world model state must be an object with an entries array');
  }
  return state;
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export function createWorldModel() {
  return { objective: '', entries: [] };
}

export function recordCycle(state, payload, options = {}) {
  requireState(state);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('cycle payload must be an object');
  }
  const maxTasks = Number.isInteger(options?.maxTasksPerCycle) && options.maxTasksPerCycle > 0
    ? options.maxTasksPerCycle
    : MAX_TASKS_PER_CYCLE;
  if (!Array.isArray(payload.tasks) || payload.tasks.length === 0 || payload.tasks.length > maxTasks) {
    throw new Error(`tasks must contain 1 to ${maxTasks} items`);
  }
  let objective = typeof state.objective === 'string' ? state.objective : '';
  if (payload.objective !== undefined && payload.objective !== null) {
    if (typeof payload.objective !== 'string') {
      throw new Error('objective must be a string when provided');
    }
    const nextObjective = payload.objective.trim();
    if (nextObjective.length > 0) objective = nextObjective;
  }
  const tasks = payload.tasks.map((task, index) => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) {
      throw new Error(`tasks[${index}] must be an object`);
    }
    return {
      summary: requireText(task.summary, `tasks[${index}].summary`),
      sourceRef: requireText(task.sourceRef, `tasks[${index}].sourceRef`)
    };
  });
  const entry = {
    cycle: state.entries.length + 1,
    objective,
    tasks
  };
  return { objective, entries: [...state.entries, entry] };
}

function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(token => token.length > 0);
}

export function queryWorldModel(state, objective = '') {
  requireState(state);
  const objectiveText = typeof objective === 'string' ? objective : '';
  const terms = new Set(tokenize(objectiveText));
  const ranked = state.entries.map((entry, index) => {
    let score = 0;
    if (terms.size > 0) {
      const entryText = `${typeof entry.objective === 'string' ? entry.objective : ''} ${entry.tasks.map(task => `${task.summary} ${task.sourceRef}`).join(' ')}`;
      for (const token of tokenize(entryText)) {
        if (terms.has(token)) score += 1;
      }
    }
    return { entry, index, score };
  });
  ranked.sort((left, right) => right.score - left.score || left.index - right.index);
  return ranked.map(item => item.entry);
}

export function renderWorldModelContext(state, options = {}) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.entries) || state.entries.length === 0) {
    return '';
  }
  const objective = typeof options?.objective === 'string' && options.objective.trim().length > 0
    ? options.objective.trim()
    : (typeof state.objective === 'string' ? state.objective : '');
  const entries = queryWorldModel(state, objective);
  const lines = [
    '[contextMemory] Prior cycle summaries accumulated in the world model. Each claim remains linked to its source for the next cycle.'
  ];
  for (const entry of entries) {
    lines.push(`Cycle ${entry.cycle}:`);
    for (const task of entry.tasks) {
      lines.push(`- Claim: ${task.summary} | Source: ${task.sourceRef}`);
    }
  }
  return lines.join('\n');
}

export function resolveScopeKey(source) {
  if (source && typeof source === 'object') {
    if (typeof source.sessionId === 'string' && source.sessionId.length > 0) return source.sessionId;
    if (typeof source.session === 'string' && source.session.length > 0) return source.session;
    if (source.session && typeof source.session === 'object' && typeof source.session.id === 'string' && source.session.id.length > 0) {
      return source.session.id;
    }
    if (source.agent && typeof source.agent === 'object' && source.agent.session && typeof source.agent.session === 'object' && typeof source.agent.session.id === 'string' && source.agent.session.id.length > 0) {
      return source.agent.session.id;
    }
  }
  return DEFAULT_SCOPE;
}

function extractObjective(source) {
  if (source && typeof source === 'object') {
    for (const key of ['objective', 'goal', 'query']) {
      if (typeof source[key] === 'string' && source[key].trim().length > 0) return source[key].trim();
    }
  }
  return '';
}

export async function apply(ctx, config = {}) {
  const maxTasksPerCycle = Number.isInteger(config?.maxTasksPerCycle) && config.maxTasksPerCycle > 0
    ? config.maxTasksPerCycle
    : MAX_TASKS_PER_CYCLE;
  const sectionOrder = Number.isInteger(config?.sectionOrder) ? config.sectionOrder : 60;
  const worldModels = new Map();

  await ctx.tools.register({
    name: 'contextMemoryRecordCycle',
    description: 'Record the summaries and source links of one completed cycle into the plugin-owned world model. It only records memory; task dispatch and proposal generation stay on the host side.',
    parameters: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'Optional current objective retained for later relevance ordering.'
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: maxTasksPerCycle,
          items: {
            type: 'object',
            properties: {
              summary: { type: 'string', description: 'Summary of one completed task output.' },
              sourceRef: { type: 'string', description: 'Code or document source reference for the summary.' }
            },
            required: ['summary', 'sourceRef']
          }
        }
      },
      required: ['tasks']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const scope = resolveScopeKey(exec);
      const current = worldModels.get(scope) ?? createWorldModel();
      const next = recordCycle(current, args, { maxTasksPerCycle });
      worldModels.set(scope, next);
      const entry = next.entries[next.entries.length - 1];
      return {
        recorded: true,
        cycle: entry.cycle,
        taskCount: entry.tasks.length,
        cycleCount: next.entries.length
      };
    }
  });

  await ctx.systemPrompt.section({
    name: 'contextMemoryWorldModel',
    order: sectionOrder,
    text: (assembleCtx = {}) => {
      const scope = resolveScopeKey(assembleCtx);
      const state = worldModels.get(scope);
      if (!state) return '';
      return renderWorldModelContext(state, {
        objective: extractObjective(assembleCtx)
      });
    }
  });

  ctx.effect(() => () => {
    worldModels.clear();
  });
}
