// LOCKED: false
export const name = 'selective-clarify';
export const inject = ['systemPrompt', 'tools'];
const DEFAULT_KEY = 'default';
const MARKER = 'selective-clarify';
const SECTION_NAME = 'selective-clarify-next';
const ACTION_NAME = 'selectiveClarify';

function own(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}
function valueKey(value) {
  return JSON.stringify(value);
}
function assignmentKey(order, values) {
  let out = '';
  for (let i = 0; i < order.length; i += 1) {
    if (i > 0) out += '|';
    out += JSON.stringify(values[order[i]]);
  }
  return out;
}
function fixedAssignment(task) {
  const out = {};
  for (const id of task.order) {
    const s = task.inputs[id];
    if (s.status === 'known') out[id] = s.value;
    else if (s.status === 'absent') out[id] = false;
  }
  return out;
}
function unknownIds(task) {
  return task.order.filter((id) => task.inputs[id].status === 'unknown');
}
function enumerate(task, ids, index, assignment, visit) {
  if (index >= ids.length) return visit(assignment) === true;
  const id = ids[index];
  const domain = task.inputs[id].domain;
  for (const value of domain) {
    assignment[id] = value;
    if (enumerate(task, ids, index + 1, assignment, visit)) {
      delete assignment[id];
      return true;
    }
  }
  delete assignment[id];
  return false;
}

export function createTask(spec) {
  if (!spec || !Array.isArray(spec.inputs) || !Array.isArray(spec.rows)) throw Error('invalid task spec');
  const order = [];
  const inputs = {};
  for (const raw of spec.inputs) {
    if (!raw || typeof raw.id !== 'string' || raw.id.length === 0) throw Error('invalid input');
    if (own(inputs, raw.id)) throw Error('duplicate input');
    const id = raw.id;
    let state;
    if (raw.status === 'known') {
      if (!own(raw, 'value') || raw.value === undefined) throw Error('known input requires value');
      state = { status: 'known', value: raw.value };
    } else if (raw.status === 'absent') {
      state = { status: 'absent' };
    } else if (raw.status === 'unknown') {
      if (!Array.isArray(raw.domain) || raw.domain.length === 0) throw Error('unknown input requires domain');
      const seen = new Set();
      const domain = [];
      for (const value of raw.domain) {
        if (value === undefined) throw Error('invalid domain value');
        const k = valueKey(value);
        if (!seen.has(k)) {
          seen.add(k);
          domain.push(value);
        }
      }
      state = { status: 'unknown', domain };
    } else throw Error('invalid input status');
    inputs[id] = state;
    order.push(id);
  }
  if (order.length === 0) throw Error('task requires inputs');
  const table = new Map();
  for (const row of spec.rows) {
    if (!row || !row.values || typeof row.values !== 'object' || row.category === undefined) throw Error('invalid decision row');
    for (const id of order) {
      if (!own(row.values, id) || row.values[id] === undefined) throw Error('decision row missing input');
    }
    const key = assignmentKey(order, row.values);
    if (table.has(key)) throw Error('duplicate decision row');
    table.set(key, row.category);
  }
  const categoryOf = (assignment) => {
    const key = assignmentKey(order, assignment);
    if (!table.has(key)) throw Error('decision table missing completion');
    return table.get(key);
  };
  const task = { order, inputs, categoryOf };
  enumerate(task, unknownIds(task), 0, fixedAssignment(task), (assignment) => {
    categoryOf(assignment);
    return false;
  });
  return task;
}

export function possibleCategories(task) {
  const cats = new Map();
  enumerate(task, unknownIds(task), 0, fixedAssignment(task), (assignment) => {
    const category = task.categoryOf(assignment);
    const key = valueKey(category);
    if (!cats.has(key)) cats.set(key, category);
    return false;
  });
  return [...cats.values()];
}

export function isDecisionRelevant(task, id) {
  if (!own(task.inputs, id)) return false;
  const target = task.inputs[id];
  if (target.status !== 'unknown' || target.domain.length < 2) return false;
  const others = unknownIds(task).filter((item) => item !== id);
  let relevant = false;
  enumerate(task, others, 0, fixedAssignment(task), (assignment) => {
    let firstKey = null;
    let hasFirst = false;
    for (const value of target.domain) {
      assignment[id] = value;
      const key = valueKey(task.categoryOf(assignment));
      if (!hasFirst) {
        firstKey = key;
        hasFirst = true;
      } else if (key !== firstKey) {
        relevant = true;
        break;
      }
    }
    delete assignment[id];
    return relevant;
  });
  return relevant;
}

export function computeStep(task) {
  const cats = possibleCategories(task);
  if (cats.length === 1) return { done: true, reason: 'determined', focus: null, possibleCategories: cats };
  const relevant = unknownIds(task).filter((id) => isDecisionRelevant(task, id));
  if (relevant.length === 0) return { done: true, reason: 'noRelevantUnknown', focus: null, possibleCategories: cats };
  return { done: false, reason: 'clarify', focus: relevant[0], possibleCategories: cats };
}

export function resolveAnswer(task, inputId, answer) {
  if (!own(task.inputs, inputId)) throw Error('unknown input id');
  const current = task.inputs[inputId];
  if (current.status !== 'unknown') throw Error('input is not unknown');
  if (!answer || typeof answer !== 'object') throw Error('invalid answer');
  let next;
  if (answer.status === 'known') {
    if (!own(answer, 'value') || answer.value === undefined) throw Error('known answer requires value');
    const key = valueKey(answer.value);
    let allowed = false;
    for (const value of current.domain) {
      if (valueKey(value) === key) {
        allowed = true;
        break;
      }
    }
    if (!allowed) throw Error('answer value outside input domain');
    next = { status: 'known', value: answer.value };
  } else if (answer.status === 'absent') {
    let allowed = false;
    for (const value of current.domain) {
      if (value === false) {
        allowed = true;
        break;
      }
    }
    if (!allowed) throw Error('absent answer outside input domain');
    next = { status: 'absent' };
  } else throw Error('invalid answer status');
  const inputs = {};
  for (const id of task.order) inputs[id] = id === inputId ? next : task.inputs[id];
  return { order: task.order, inputs, categoryOf: task.categoryOf };
}

function clearView() {
  return { ok: true, active: false, done: true, reason: 'inactive', focus: null, possibleCategories: [], facts: {} };
}
function view(task) {
  const step = computeStep(task);
  const facts = {};
  for (const id of task.order) {
    const s = task.inputs[id];
    facts[id] = s.status === 'known' ? { status: 'known', value: s.value } : { status: s.status };
  }
  return { ok: true, active: true, done: step.done, reason: step.reason, focus: step.focus, possibleCategories: step.possibleCategories, facts };
}

export function buildPromptText(entry) {
  if (!entry || !entry.task) return '';
  let step;
  try {
    step = computeStep(entry.task);
  } catch (error) {
    return '';
  }
  if (step.done) {
    if (step.reason === 'determined') return `[${MARKER}] decision determined; no clarifying question.`;
    return `[${MARKER}] no decision-relevant unknown; no clarifying question.`;
  }
  return `[${MARKER}] ask only about ${step.focus}.`;
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const keyOfTool = (execCtx) => {
    const session = execCtx?.agent?.session;
    if (!session) return DEFAULT_KEY;
    return session.id ?? session;
  };
  const keyOfPrompt = (assembleCtx) => {
    const session = assembleCtx?.agent?.session ?? assembleCtx?.session;
    if (session) return session.id ?? session;
    return assembleCtx?.sessionId ?? DEFAULT_KEY;
  };
  ctx.tools.register({
    name: ACTION_NAME,
    description: 'Maintain a three-state fact task and select at most one decision-relevant unknown.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        task: {
          type: 'object',
          properties: {
            inputs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  status: { type: 'string' },
                  value: {},
                  domain: { type: 'array' }
                },
                required: ['id', 'status']
              }
            },
            rows: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  values: { type: 'object' },
                  category: {}
                },
                required: ['values', 'category']
              }
            }
          },
          required: ['inputs', 'rows']
        },
        inputId: { type: 'string' },
        answer: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            value: {}
          },
          required: ['status']
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, execCtx) => {
      const key = keyOfTool(execCtx);
      try {
        const action = args?.action;
        if (action === 'clear') {
          states.delete(key);
          return clearView();
        }
        if (action === 'set') {
          const task = createTask(args.task);
          const out = view(task);
          states.set(key, { task });
          return out;
        }
        if (action === 'answer') {
          const entry = states.get(key);
          if (!entry) return { ok: false, reason: 'no active task' };
          const next = resolveAnswer(entry.task, args.inputId, args.answer);
          const out = view(next);
          states.set(key, { task: next });
          return out;
        }
        if (action === 'status') {
          const entry = states.get(key);
          if (!entry) return clearView();
          return view(entry.task);
        }
        return { ok: false, reason: 'unknown action' };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: config?.order ?? 60,
    text: (assembleCtx) => buildPromptText(states.get(keyOfPrompt(assembleCtx)))
  });
  ctx.effect(() => () => states.clear());
}
