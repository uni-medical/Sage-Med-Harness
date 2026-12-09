// LOCKED: false
// LOCKED: false
const NAME = 'dsh-opencha-orchestrator';
const PREFIX = 'openchaOrchestrator';
const SECTION_NAME = PREFIX + ':plan-state';
const MAX_STRATEGIES = 3;
const MAX_ROUNDS = 8;
const SERVICE_MARKER = Symbol.for('dsh-opencha-orchestrator/service');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(label + ' must be a non-empty string');
  }
  return v;
}

function normalizeTaskSpec(spec) {
  if (!isPlainObject(spec)) throw new TypeError('task spec must be an object');
  const name = assertNonEmptyString(spec.name, 'task.name');
  if (typeof spec.run !== 'function') throw new TypeError('task.run must be a function for ' + name);
  const description = typeof spec.description === 'string' ? spec.description : '';
  const returnsIntermediate = spec.returnsIntermediate === true;
  return { name, description, run: spec.run, returnsIntermediate };
}

function createTaskRegistry(initialTasks) {
  const tasks = new Map();
  const register = (spec) => {
    const norm = normalizeTaskSpec(spec);
    if (tasks.has(norm.name)) throw new Error('duplicate task name: ' + norm.name);
    tasks.set(norm.name, norm);
    return norm.name;
  };
  const list = () => Array.from(tasks.values()).map((t) => ({
    name: t.name,
    description: t.description,
    returnsIntermediate: t.returnsIntermediate
  }));
  const get = (name) => tasks.get(name);
  if (Array.isArray(initialTasks)) initialTasks.forEach(register);
  return { register, list, get, size: () => tasks.size };
}

function createDataPipe() {
  const store = new Map();
  let counter = 0;
  const put = (taskName, value) => {
    counter += 1;
    const key = 'dp_' + counter + '_' + String(taskName).replace(/[^A-Za-z0-9_]/g, '_');
    store.set(key, { key, taskName, value });
    return key;
  };
  const get = (key) => {
    const rec = store.get(key);
    return rec ? rec.value : undefined;
  };
  const has = (key) => store.has(key);
  const keys = () => Array.from(store.keys());
  const entries = () => Array.from(store.values()).map((r) => ({ key: r.key, taskName: r.taskName }));
  return { put, get, has, keys, entries, size: () => store.size };
}

function validateStep(step) {
  if (!isPlainObject(step)) throw new TypeError('step must be an object');
  const task = assertNonEmptyString(step.task, 'step.task');
  const input = step.input === undefined ? {} : step.input;
  if (!isPlainObject(input)) throw new TypeError('step.input must be an object for ' + task);
  return { task, input };
}

function validateStrategy(strategy) {
  if (!isPlainObject(strategy)) throw new TypeError('strategy must be an object');
  const id = assertNonEmptyString(strategy.id, 'strategy.id');
  if (!Array.isArray(strategy.steps) || strategy.steps.length === 0) {
    throw new TypeError('strategy.steps must be a non-empty array for ' + id);
  }
  const steps = strategy.steps.map(validateStep);
  const pros = Array.isArray(strategy.pros) ? strategy.pros.map(String) : [];
  const cons = Array.isArray(strategy.cons) ? strategy.cons.map(String) : [];
  return { id, steps, pros, cons };
}

function scoreStrategy(strategy, registry) {
  let score = 0;
  const seen = new Set();
  for (const step of strategy.steps) {
    if (!registry.get(step.task)) {
      score -= 100;
      continue;
    }
    if (seen.has(step.task)) score -= 2;
    seen.add(step.task);
    score += 1;
  }
  score += strategy.pros.length;
  score -= strategy.cons.length;
  return score;
}

function selectStrategy(strategies, registry) {
  if (!Array.isArray(strategies) || strategies.length === 0) {
    throw new TypeError('strategies must be a non-empty array');
  }
  // The paper's planner is asked for exactly three candidate strategies; a
  // caller supplying more is a contract violation, not silently truncated.
  if (strategies.length > MAX_STRATEGIES) {
    throw new RangeError('strategies must contain at most ' + MAX_STRATEGIES + ' candidates, got ' + strategies.length);
  }
  const validated = strategies.map(validateStrategy);
  let best = null;
  let bestScore = -Infinity;
  for (const s of validated) {
    const sc = scoreStrategy(s, registry);
    if (sc > bestScore) {
      bestScore = sc;
      best = s;
    }
  }
  return { selected: best, score: bestScore, candidates: validated.map((s) => ({ id: s.id, score: scoreStrategy(s, registry) })) };
}

function buildPlannerPrompt(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const query = assertNonEmptyString(state.query, 'state.query');
  const available = Array.isArray(state.availableTasks) ? state.availableTasks : [];
  const history = Array.isArray(state.history) ? state.history : [];
  const dataKeys = Array.isArray(state.dataKeys) ? state.dataKeys : [];
  const lines = [];
  lines.push('QUERY: ' + query);
  if (available.length) {
    lines.push('AVAILABLE TASKS:');
    for (const t of available) {
      lines.push('- ' + t.name + (t.description ? ': ' + t.description : ''));
    }
  }
  if (history.length) {
    lines.push('EXECUTED STEPS:');
    for (const h of history) {
      lines.push('- ' + h.task + ' -> ' + (h.dataKey ? 'dataPipe:' + h.dataKey : 'inline'));
    }
  }
  if (dataKeys.length) {
    lines.push('DATA PIPE KEYS: ' + dataKeys.join(', '));
  }
  lines.push('INSTRUCTION: propose up to ' + MAX_STRATEGIES + ' strategies, each a sequence of tasks with inputs, list pros and cons, then select the best.');
  return lines.join('\n');
}

/**
 * Stop condition. `state.sufficient` is tri-state: `true`/`false` are explicit
 * planner decisions and always win; `null` (or undefined) means no decision was
 * taken yet, so the round cap still applies and the loop terminates after
 * MAX_ROUNDS executed rounds.
 */
function isSufficient(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (state.sufficient === true) return true;
  if (state.sufficient === false) return false;
  const history = Array.isArray(state.history) ? state.history : [];
  return history.length > 0 && state.round >= MAX_ROUNDS;
}

async function executeStrategy(strategy, ctxObj) {
  const { registry, dataPipe, query, metadata } = ctxObj;
  const results = [];
  for (const step of strategy.steps) {
    const task = registry.get(step.task);
    if (!task) {
      results.push({ task: step.task, error: 'unknown task' });
      continue;
    }
    let output;
    try {
      output = await task.run({ input: step.input, query, metadata, dataPipe });
    } catch (err) {
      results.push({ task: step.task, error: String(err && err.message ? err.message : err) });
      continue;
    }
    if (task.returnsIntermediate) {
      const key = dataPipe.put(step.task, output);
      results.push({ task: step.task, dataKey: key });
    } else {
      results.push({ task: step.task, output });
    }
  }
  return results;
}

function createOrchestrator(options) {
  const opts = isPlainObject(options) ? options : {};
  const registry = createTaskRegistry(opts.tasks);
  const dataPipe = createDataPipe();
  const state = {
    query: '',
    metadata: {},
    history: [],
    round: 0,
    // null = no explicit planner decision yet; the round cap remains reachable.
    sufficient: null,
    lastSelection: null
  };

  const setQuery = (query, metadata) => {
    state.query = assertNonEmptyString(query, 'query');
    state.metadata = isPlainObject(metadata) ? metadata : {};
    state.history = [];
    state.round = 0;
    state.sufficient = null;
    state.lastSelection = null;
  };

  const plan = (strategies) => {
    const result = selectStrategy(strategies, registry);
    state.lastSelection = result;
    return result;
  };

  const execute = async (strategy) => {
    const validated = validateStrategy(strategy);
    const results = await executeStrategy(validated, {
      registry,
      dataPipe,
      query: state.query,
      metadata: state.metadata
    });
    for (const r of results) {
      state.history.push(r);
    }
    state.round += 1;
    return results;
  };

  const prompt = () => buildPlannerPrompt({
    query: state.query,
    availableTasks: registry.list(),
    history: state.history,
    dataKeys: dataPipe.keys()
  });

  const snapshot = () => ({
    query: state.query,
    round: state.round,
    sufficient: isSufficient(state),
    history: state.history.slice(),
    dataKeys: dataPipe.keys(),
    tasks: registry.list()
  });

  const markSufficient = (flag) => {
    state.sufficient = flag === true;
    return state.sufficient;
  };

  const orchestrator = {
    registerTask: registry.register,
    listTasks: registry.list,
    setQuery,
    plan,
    execute,
    prompt,
    snapshot,
    markSufficient,
    isSufficient: () => isSufficient(state),
    dataPipe: { get: dataPipe.get, has: dataPipe.has, keys: dataPipe.keys, entries: dataPipe.entries }
  };
  Object.defineProperty(orchestrator, SERVICE_MARKER, { value: true });
  return orchestrator;
}

/** Read the already installed service without depending on the ctx proxy shape. */
function findInstalled(ctx) {
  const read = (fn) => {
    try {
      const value = fn();
      return value && value[SERVICE_MARKER] === true ? value : null;
    } catch (err) {
      return null;
    }
  };
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    const found = read(() => ctx.reflect.get(PREFIX));
    if (found) return found;
  }
  if (ctx && typeof ctx.get === 'function') {
    const found = read(() => ctx.get(PREFIX));
    if (found) return found;
  }
  return null;
}

export const name = NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  // Installing is idempotent: a second apply() in the same context reuses the
  // live orchestrator instead of registering the global prompt section twice.
  const installed = findInstalled(ctx);
  if (installed) return installed;

  const cfg = isPlainObject(config) ? config : {};
  const orchestrator = createOrchestrator({ tasks: cfg.tasks });

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: () => {
        const snap = orchestrator.snapshot();
        const lines = ['[openCHA orchestrator]'];
        lines.push('round=' + snap.round + ' sufficient=' + snap.sufficient);
        if (snap.query) lines.push('query=' + snap.query);
        if (snap.tasks.length) lines.push('tasks=' + snap.tasks.map((t) => t.name).join(','));
        if (snap.dataKeys.length) lines.push('dataPipeKeys=' + snap.dataKeys.join(','));
        if (snap.history.length) {
          lines.push('history=' + snap.history.map((h) => h.task + (h.dataKey ? ':' + h.dataKey : '')).join('|'));
        }
        return lines.join('\n');
      }
    });
  }

  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(PREFIX, orchestrator);
    } catch (err) {
      // Another fiber already owns the service in this scope: reuse it rather
      // than failing the whole plugin load.
      const existing = findInstalled(ctx);
      if (existing) return existing;
      throw err;
    }
  }

  return orchestrator;
}

export const __test__ = {
  createOrchestrator,
  createTaskRegistry,
  createDataPipe,
  selectStrategy,
  scoreStrategy,
  buildPlannerPrompt,
  isSufficient,
  validateStrategy,
  validateStep,
  normalizeTaskSpec,
  MAX_STRATEGIES,
  MAX_ROUNDS,
  SECTION_NAME,
  PREFIX
};