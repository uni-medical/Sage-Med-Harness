// LOCKED: false
export const name = 'orchestration-kosmos';
export const inject = ['agents', 'sessionQuery'];

export function cycleLimits(config = {}) {
  const rawTasks = config?.maxTasksPerCycle ?? 10;
  const maxTasksPerCycle = Number.isInteger(rawTasks) ? Math.min(10, Math.max(1, rawTasks)) : 10;
  const rawCycles = config?.maxCycles ?? 2;
  const maxCycles = Number.isInteger(rawCycles) && rawCycles >= 1 ? rawCycles : 2;
  return { maxTasksPerCycle, maxCycles };
}

export function createRunState(input = {}, config = {}) {
  if (typeof input?.researchGoal !== 'string' || input.researchGoal.trim() === '') {
    throw new Error('researchGoal must be a non-empty string');
  }
  const { maxTasksPerCycle, maxCycles } = cycleLimits(config);
  const existing = Array.isArray(input.worldModelSummaries)
    ? input.worldModelSummaries.filter((item) => typeof item === 'string')
    : [];
  return {
    researchGoal: input.researchGoal,
    worldModelSummaries: [...existing],
    cycle: 0,
    maxTasksPerCycle,
    maxCycles,
    stopped: false
  };
}

export function recordCycle(state, taskSummaries) {
  if (!state || typeof state.researchGoal !== 'string') {
    throw new Error('invalid run state');
  }
  if (!Array.isArray(taskSummaries)) {
    throw new Error('taskSummaries must be an array');
  }
  const maxTasks = Number.isInteger(state.maxTasksPerCycle) ? state.maxTasksPerCycle : 10;
  const maxCycles = Number.isInteger(state.maxCycles) && state.maxCycles >= 1 ? state.maxCycles : 2;
  const existing = Array.isArray(state.worldModelSummaries) ? [...state.worldModelSummaries] : [];
  const base = { ...state, worldModelSummaries: existing };
  if (base.stopped || base.cycle >= maxCycles) {
    return { ...base, stopped: true };
  }
  if (taskSummaries.length === 0) {
    return base;
  }
  const accepted = taskSummaries
    .slice(0, maxTasks)
    .filter((item) => typeof item === 'string' && item.trim() !== '');
  const cycle = base.cycle + 1;
  return {
    ...base,
    cycle,
    worldModelSummaries: [...existing, ...accepted],
    stopped: cycle >= maxCycles
  };
}

export function buildWorldQuery(state) {
  return {
    researchGoal: typeof state?.researchGoal === 'string' ? state.researchGoal : '',
    worldModelSummaries: Array.isArray(state?.worldModelSummaries) ? [...state.worldModelSummaries] : []
  };
}

export function buildProposalPrompt(state) {
  const nl = String.fromCharCode(10);
  return [
    'Research objective:',
    state.researchGoal,
    '',
    'World model summaries:',
    JSON.stringify(state.worldModelSummaries),
    '',
    'Propose literature search and data analysis tasks for the next cycle.',
    'Return only JSON with top-level key tasks as an array. Each item needs kind and task string fields.'
  ].join(nl);
}

export function buildTaskPrompt(state, task) {
  const nl = String.fromCharCode(10);
  const kind = task && typeof task.kind === 'string' && task.kind.trim() !== '' ? ' (' + task.kind.trim() + ')' : '';
  return [
    'Research objective:',
    state.researchGoal,
    '',
    'Shared world model summaries:',
    JSON.stringify(state.worldModelSummaries),
    '',
    'Task' + kind + ':',
    task && typeof task.task === 'string' ? task.task : '',
    '',
    'Complete this task. End your response with a concise summary of the task outputs.'
  ].join(nl);
}

export function normalizeTasks(tasks, limit = 10) {
  if (!Array.isArray(tasks)) return [];
  const cap = Number.isInteger(limit) ? Math.min(10, Math.max(1, limit)) : 10;
  const out = [];
  for (const entry of tasks) {
    if (out.length >= cap) break;
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (text !== '') out.push({ task: text });
      continue;
    }
    if (entry && typeof entry.task === 'string') {
      const text = entry.task.trim();
      if (text === '') continue;
      const task = { task: text };
      if (typeof entry.kind === 'string' && entry.kind.trim() !== '') task.kind = entry.kind.trim();
      out.push(task);
    }
  }
  return out;
}

function tasksFromProposed(parsed) {
  if (!parsed || !Array.isArray(parsed.tasks)) return [];
  const out = [];
  for (const entry of parsed.tasks) {
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (text !== '') out.push({ task: text });
      continue;
    }
    if (entry && typeof entry.task === 'string') {
      const text = entry.task.trim();
      if (text === '') continue;
      const task = { task: text };
      if (typeof entry.kind === 'string' && entry.kind.trim() !== '') task.kind = entry.kind.trim();
      out.push(task);
    }
  }
  return out;
}

function tryParseTaskJson(candidate) {
  try {
    return tasksFromProposed(JSON.parse(candidate));
  } catch {
    return [];
  }
}

export function parseProposedTasks(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const candidates = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf('```', cursor);
    if (open < 0) break;
    const lineStart = text.indexOf(String.fromCharCode(10), open + 3);
    if (lineStart < 0) break;
    const close = text.indexOf('```', lineStart + 1);
    if (close < 0) break;
    candidates.push(text.slice(lineStart + 1, close));
    cursor = close + 3;
  }
  candidates.push(text);
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (trimmed.startsWith('{')) {
      const direct = tryParseTaskJson(trimmed);
      if (direct.length > 0) return direct;
    }
    const open = trimmed.indexOf('{');
    const close = trimmed.lastIndexOf('}');
    if (open >= 0 && close > open) {
      const found = tryParseTaskJson(trimmed.slice(open, close + 1));
      if (found.length > 0) return found;
    }
  }
  return [];
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join(String.fromCharCode(10));
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

function eventText(event) {
  const texts = [
    contentText(event?.content),
    contentText(event?.message?.content),
    contentText(event?.data?.content),
    contentText(event?.data?.message?.content),
    typeof event?.text === 'string' ? event.text : '',
    typeof event?.data?.text === 'string' ? event.data.text : '',
    contentText(event?.data)
  ];
  for (const text of texts) {
    if (text !== '') return text;
  }
  return '';
}

export function extractFinalText(sessionDoc) {
  if (!sessionDoc) return '';
  const root = sessionDoc.session ?? sessionDoc;
  let events = [];
  const sources = [sessionDoc, root];
  for (const source of sources) {
    if (Array.isArray(source)) {
      events = source;
      break;
    }
    if (source && Array.isArray(source.events)) {
      events = source.events;
      break;
    }
    if (source && Array.isArray(source.messages)) {
      events = source.messages;
      break;
    }
    if (source && Array.isArray(source.history)) {
      events = source.history;
      break;
    }
  }
  if (!Array.isArray(events) || events.length === 0) return '';
  const assistantTexts = [];
  const allTexts = [];
  for (const event of events) {
    const text = eventText(event);
    if (text === '') continue;
    allTexts.push(text);
    const type = String(event?.type ?? event?.kind ?? event?.data?.type ?? '').toLowerCase();
    const role = String(
      event?.role ?? event?.message?.role ?? event?.data?.role ?? event?.data?.message?.role ?? ''
    ).toLowerCase();
    if (role === 'assistant' || type.includes('assistant')) {
      assistantTexts.push(text);
    }
  }
  if (assistantTexts.length > 0) return assistantTexts[assistantTexts.length - 1];
  return allTexts.length > 0 ? allTexts[allTexts.length - 1] : '';
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const owned = new Map();
  const preSpawn = new Map();
  let disposed = false;

  function disposeHandle(handle) {
    try {
      if (handle && typeof handle.dispose === 'function') {
        const result = handle.dispose();
        if (result && typeof result.then === 'function') {
          result.then(() => {}, () => {});
        }
      }
    } catch {}
  }

  function deferDispose(handle) {
    if (!handle) return;
    try {
      Promise.resolve().then(() => disposeHandle(handle));
    } catch {
      disposeHandle(handle);
    }
  }

  function snapshot(run) {
    return {
      runId: run.runId,
      researchGoal: run.state.researchGoal,
      worldModelSummaries: [...run.state.worldModelSummaries],
      cycle: run.state.cycle,
      maxTasksPerCycle: run.state.maxTasksPerCycle,
      maxCycles: run.state.maxCycles,
      stopped: run.state.stopped
    };
  }

  function removeOwnedForRun(runId) {
    for (const [key, value] of owned) {
      if (value && value.runId === runId) owned.delete(key);
    }
    for (const [key, value] of preSpawn) {
      if (value && value.runId === runId) preSpawn.delete(key);
    }
  }

  function releaseAgent(run, info) {
    const handle = run.agents.get(info.agentId);
    if (handle) run.agents.delete(info.agentId);
    if (info.agentId) owned.delete(info.agentId);
    if (info.sessionId) owned.delete(info.sessionId);
    deferDispose(handle);
  }

  function stopRun(run) {
    if (!run) return;
    run.stopped = true;
    run.state = { ...run.state, stopped: true };
    run.currentBatch = null;
    for (const [, handle] of run.agents) disposeHandle(handle);
    run.agents.clear();
    removeOwnedForRun(run.runId);
  }

  function newRun(input) {
    const state = createRunState(input, config);
    const run = {
      runId: globalThis.crypto.randomUUID(),
      state,
      currentBatch: null,
      agents: new Map(),
      stopped: false
    };
    states.set(run.runId, run);
    return run;
  }

  async function spawn(run, info, promptText) {
    if (disposed || run.stopped) return null;
    const sessionId = globalThis.crypto.randomUUID();
    info.runId = run.runId;
    info.sessionId = sessionId;
    preSpawn.set(sessionId, info);
    const handle = await ctx.agents.create({ sessionId });
    const agent = handle?.agent;
    info.agentId = agent?.id ?? agent?.sessionId ?? sessionId;
    owned.set(info.agentId, info);
    owned.set(sessionId, info);
    preSpawn.delete(sessionId);
    if (disposed || run.stopped) {
      owned.delete(info.agentId);
      owned.delete(sessionId);
      disposeHandle(handle);
      return null;
    }
    run.agents.set(info.agentId, handle);
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: promptText }]
    });
    return info.agentId;
  }

  async function dispatchCycle(run, tasks) {
    if (disposed || run.stopped) return;
    const batchTasks = normalizeTasks(tasks, run.state.maxTasksPerCycle);
    if (batchTasks.length === 0) return;
    run.currentBatch = {
      tasks: batchTasks,
      results: Array.from({ length: batchTasks.length }, () => null),
      completed: 0
    };
    for (let index = 0; index < batchTasks.length; index += 1) {
      if (disposed || run.stopped) break;
      const info = { runId: run.runId, role: 'task', index };
      await spawn(run, info, buildTaskPrompt(run.state, batchTasks[index]));
    }
  }

  async function onBatchComplete(run) {
    if (disposed || run.stopped) return;
    const batch = run.currentBatch;
    if (!batch) return;
    run.currentBatch = null;
    const summaries = batch.results.map((item) => item && typeof item.summary === 'string' ? item.summary : '');
    const nextState = recordCycle(run.state, summaries);
    run.state = nextState;
    if (nextState.stopped) {
      stopRun(run);
      return;
    }
    const info = { runId: run.runId, role: 'propose' };
    await spawn(run, info, buildProposalPrompt(nextState));
  }

  async function onTurnEnd(info, session) {
    if (disposed) return;
    const run = states.get(info.runId);
    if (!run || run.stopped) return;
    const sessionDoc = await ctx.sessionQuery.readSession(session.id);
    const text = extractFinalText(sessionDoc);
    if (disposed || run.stopped) return;
    releaseAgent(run, info);
    if (info.role === 'task') {
      const batch = run.currentBatch;
      if (!batch) return;
      if (info.index < 0 || info.index >= batch.tasks.length) return;
      if (batch.results[info.index] !== null) return;
      batch.results[info.index] = { task: batch.tasks[info.index].task, summary: text };
      batch.completed += 1;
      if (batch.completed >= batch.tasks.length) await onBatchComplete(run);
      return;
    }
    if (info.role === 'propose') {
      const tasks = parseProposedTasks(text);
      if (tasks.length === 0) return;
      await dispatchCycle(run, tasks);
    }
  }

  async function begin(input = {}) {
    const sourceTasks = Array.isArray(input.initialTasks) && input.initialTasks.length > 0 ? input.initialTasks : input.tasks;
    const initialTasks = normalizeTasks(sourceTasks, cycleLimits(config).maxTasksPerCycle);
    if (initialTasks.length === 0) throw new Error('initialTasks must contain at least one task');
    const run = newRun({
      researchGoal: input.researchGoal,
      worldModelSummaries: input.worldModelSummaries
    });
    await dispatchCycle(run, initialTasks);
    return snapshot(run);
  }

  function recordSummaries(input = {}) {
    let run;
    if (typeof input.runId === 'string' && states.has(input.runId)) {
      run = states.get(input.runId);
    } else {
      run = newRun({
        researchGoal: input.researchGoal,
        worldModelSummaries: input.worldModelSummaries
      });
    }
    const nextState = recordCycle(run.state, input.taskSummaries ?? []);
    run.state = nextState;
    if (nextState.stopped) {
      stopRun(run);
      return { ...snapshot(run), query: null };
    }
    return { ...snapshot(run), query: buildWorldQuery(nextState) };
  }

  function inspect(runId) {
    if (typeof runId !== 'string') return null;
    const run = states.get(runId);
    return run ? snapshot(run) : null;
  }

  function release(runId) {
    if (typeof runId !== 'string') return false;
    const run = states.get(runId);
    if (!run) return false;
    stopRun(run);
    states.delete(runId);
    return true;
  }

  ctx.provide('orchestrationKosmos', {
    begin,
    recordSummaries,
    inspect,
    release
  });

  ctx.on('agent/created', (event) => {
    const agent = event?.agent;
    if (!agent) return;
    for (const key of [agent.id, agent.sessionId]) {
      if (typeof key !== 'string') continue;
      const info = preSpawn.get(key);
      if (info) {
        owned.set(key, info);
        preSpawn.delete(key);
      }
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (disposed || !session || !event || event.type !== 'turn/end') return;
    const info = owned.get(session.id);
    if (!info || info.consumed) return;
    info.consumed = true;
    if (info.agentId) owned.delete(info.agentId);
    if (info.sessionId) owned.delete(info.sessionId);
    owned.delete(session.id);
    try {
      const pending = onTurnEnd(info, session);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {}
  }, { global: true });

  ctx.effect(() => () => {
    disposed = true;
    for (const [, run] of states) stopRun(run);
    states.clear();
    owned.clear();
    preSpawn.clear();
  });

  if (config && typeof config.researchGoal === 'string' &&
    ((Array.isArray(config.initialTasks) && config.initialTasks.length > 0) ||
      (Array.isArray(config.tasks) && config.tasks.length > 0))) {
    try {
      const pending = begin(config);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {}
  }
}