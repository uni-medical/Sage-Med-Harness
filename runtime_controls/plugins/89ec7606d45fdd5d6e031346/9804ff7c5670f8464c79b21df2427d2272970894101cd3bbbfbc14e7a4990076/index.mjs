// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'crispr-gpt-state-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'crisprGptStateMemory';
const MAX_HISTORY = 200;
const MAX_QUEUE = 100;
const MAX_TEXT = 4000;

/**
 * 每个 ctx 上已安装的服务实例。
 *
 * 生命周期：cordis 会在 Profile 加载插件时调用一次 apply；同一 ctx 上再次 apply
 * （例如自检、热重载或宿主重复装配）必须复用已注册的服务与既有 section/context，
 * 而不是再次 ctx.provide（cordis 会把重复注册当作错误）。
 */
const installed = new WeakMap();

function existingService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(PREFIX);
      if (found && typeof found === 'object') return found;
    }
  } catch {
    // 尚未注册时 reflect.get 可能抛错；继续走正常注册路径。
  }
  return null;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function clampText(v) {
  if (typeof v !== 'string') return '';
  return v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) + '…[truncated]' : v;
}

function normalizeStateOutput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('state output must be a plain object');
  }
  const status = input.status;
  if (!isNonEmptyString(status)) {
    throw new TypeError('state output requires a non-empty string status');
  }
  const reasoning = input.reasoning === undefined ? '' : input.reasoning;
  const response = input.response === undefined ? '' : input.response;
  if (typeof reasoning !== 'string') {
    throw new TypeError('reasoning must be a string when provided');
  }
  if (typeof response !== 'string') {
    throw new TypeError('response must be a string when provided');
  }
  return {
    status: clampText(status),
    reasoning: clampText(reasoning),
    response: clampText(response),
  };
}

function normalizeTask(task) {
  if (typeof task === 'string') {
    if (!isNonEmptyString(task)) throw new TypeError('task name must be non-empty');
    return { id: randomUUID(), name: clampText(task), done: false };
  }
  if (task === null || typeof task !== 'object' || Array.isArray(task)) {
    throw new TypeError('task must be a string or object');
  }
  if (!isNonEmptyString(task.name)) {
    throw new TypeError('task requires a non-empty name');
  }
  return {
    id: isNonEmptyString(task.id) ? task.id : randomUUID(),
    name: clampText(task.name),
    done: task.done === true,
  };
}

/**
 * Pure state container. No I/O, no globals. Deterministic given inputs.
 */
export function createStateMemory(options = {}) {
  const maxHistory = Number.isInteger(options.maxHistory) && options.maxHistory > 0
    ? options.maxHistory
    : MAX_HISTORY;
  const maxQueue = Number.isInteger(options.maxQueue) && options.maxQueue > 0
    ? options.maxQueue
    : MAX_QUEUE;

  let currentState = null;
  let queue = [];
  let history = [];
  let memory = [];

  function pushHistory(entry) {
    history.push(entry);
    if (history.length > maxHistory) {
      history = history.slice(history.length - maxHistory);
    }
  }

  return {
    setCurrentState(stateName) {
      if (!isNonEmptyString(stateName)) {
        throw new TypeError('state name must be a non-empty string');
      }
      currentState = clampText(stateName);
      pushHistory({ kind: 'state', state: currentState, at: history.length });
      return currentState;
    },
    getCurrentState() {
      return currentState;
    },
    enqueueTask(task) {
      const normalized = normalizeTask(task);
      if (queue.length >= maxQueue) {
        throw new RangeError('task queue capacity exceeded');
      }
      queue.push(normalized);
      pushHistory({ kind: 'enqueue', task: normalized.name, at: history.length });
      return { ...normalized };
    },
    dequeueTask() {
      if (queue.length === 0) return null;
      const task = queue.shift();
      pushHistory({ kind: 'dequeue', task: task.name, at: history.length });
      return { ...task };
    },
    completeTask(id) {
      if (!isNonEmptyString(id)) {
        throw new TypeError('task id must be a non-empty string');
      }
      const task = queue.find((t) => t.id === id);
      if (!task) return false;
      task.done = true;
      pushHistory({ kind: 'complete', task: task.name, at: history.length });
      return true;
    },
    getQueue() {
      return queue.map((t) => ({ ...t }));
    },
    recordStateOutput(output) {
      const normalized = normalizeStateOutput(output);
      pushHistory({
        kind: 'output',
        state: currentState,
        status: normalized.status,
        reasoning: normalized.reasoning,
        response: normalized.response,
        at: history.length,
      });
      return { ...normalized };
    },
    addMemory(text, source) {
      if (!isNonEmptyString(text)) {
        throw new TypeError('memory text must be a non-empty string');
      }
      const entry = {
        id: randomUUID(),
        text: clampText(text),
        source: isNonEmptyString(source) ? clampText(source) : 'unspecified',
      };
      memory.push(entry);
      pushHistory({ kind: 'memory', source: entry.source, at: history.length });
      return { ...entry };
    },
    getMemory() {
      return memory.map((m) => ({ ...m }));
    },
    getHistory() {
      return history.map((h) => ({ ...h }));
    },
    summarize() {
      const lastOutput = [...history].reverse().find((h) => h.kind === 'output');
      return {
        currentState,
        pendingTasks: queue.filter((t) => !t.done).map((t) => t.name),
        completedTasks: queue.filter((t) => t.done).map((t) => t.name),
        memoryCount: memory.length,
        historyCount: history.length,
        lastStatus: lastOutput ? lastOutput.status : null,
      };
    },
  };
}

/**
 * Build the User-proxy prompt text from the four documented sources:
 * state instruction, user request, session history, tool results.
 */
export function buildUserProxyPrompt(parts) {
  if (parts === null || typeof parts !== 'object' || Array.isArray(parts)) {
    throw new TypeError('parts must be a plain object');
  }
  const { stateInstruction, userRequest, sessionHistory, toolResults } = parts;
  const lines = [];
  lines.push('## Current state instruction');
  lines.push(isNonEmptyString(stateInstruction) ? clampText(stateInstruction) : '(none)');
  lines.push('');
  lines.push('## User request');
  lines.push(isNonEmptyString(userRequest) ? clampText(userRequest) : '(none)');
  lines.push('');
  lines.push('## Session history');
  if (Array.isArray(sessionHistory) && sessionHistory.length > 0) {
    for (const item of sessionHistory) {
      if (isNonEmptyString(item)) lines.push('- ' + clampText(item));
    }
  } else {
    lines.push('(empty)');
  }
  lines.push('');
  lines.push('## Tool results');
  if (Array.isArray(toolResults) && toolResults.length > 0) {
    for (const item of toolResults) {
      if (isNonEmptyString(item)) lines.push('- ' + clampText(item));
    }
  } else {
    lines.push('(none)');
  }
  return lines.join('\n');
}

/**
 * Merge multiple source answers into a single final answer.
 * Sources are recorded into memory first, then summarized deterministically.
 */
export function mergeSourceAnswers(sources) {
  if (!Array.isArray(sources)) {
    throw new TypeError('sources must be an array');
  }
  const valid = [];
  for (const s of sources) {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) {
      throw new TypeError('each source must be a plain object');
    }
    if (!isNonEmptyString(s.name)) {
      throw new TypeError('each source requires a non-empty name');
    }
    if (!isNonEmptyString(s.answer)) {
      throw new TypeError('each source requires a non-empty answer');
    }
    valid.push({ name: clampText(s.name), answer: clampText(s.answer) });
  }
  if (valid.length === 0) {
    throw new RangeError('at least one source answer is required');
  }
  const header = 'Synthesized from ' + valid.length + ' source(s): ' + valid.map((v) => v.name).join(', ');
  const body = valid.map((v) => '[' + v.name + '] ' + v.answer).join('\n');
  return header + '\n' + body;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }

  // 幂等安装：同一 ctx 只注册一次服务与 prompt 片段。
  const previous = installed.get(ctx);
  if (previous) return previous;
  const detected = existingService(ctx);
  if (detected) {
    installed.set(ctx, detected);
    return detected;
  }

  const memory = createStateMemory({
    maxHistory: config.maxHistory,
    maxQueue: config.maxQueue,
  });

  const service = {
    setCurrentState: (s) => memory.setCurrentState(s),
    getCurrentState: () => memory.getCurrentState(),
    enqueueTask: (t) => memory.enqueueTask(t),
    dequeueTask: () => memory.dequeueTask(),
    completeTask: (id) => memory.completeTask(id),
    getQueue: () => memory.getQueue(),
    recordStateOutput: (o) => memory.recordStateOutput(o),
    addMemory: (text, source) => memory.addMemory(text, source),
    getMemory: () => memory.getMemory(),
    getHistory: () => memory.getHistory(),
    summarize: () => memory.summarize(),
    buildUserProxyPrompt,
    mergeSourceAnswers,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  } else {
    throw new TypeError('ctx.provide is required to expose ' + PREFIX);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PREFIX + '.state',
      order: 900,
      text: () => {
        const s = memory.summarize();
        const lines = [
          'Gene-editing workflow state (managed by ' + PREFIX + '):',
          '- current state: ' + (s.currentState === null ? '(unset)' : s.currentState),
          '- pending tasks: ' + (s.pendingTasks.length ? s.pendingTasks.join('; ') : '(none)'),
          '- completed tasks: ' + (s.completedTasks.length ? s.completedTasks.join('; ') : '(none)'),
          '- last recorded status: ' + (s.lastStatus === null ? '(none)' : s.lastStatus),
        ];
        return lines.join('\n');
      },
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: PREFIX + '.memory',
      order: 910,
      text: () => {
        const mem = memory.getMemory();
        if (mem.length === 0) {
          return 'Accumulated source memory: (empty)';
        }
        const lines = ['Accumulated source memory (most recent last):'];
        for (const m of mem) {
          lines.push('- [' + m.source + '] ' + m.text);
        }
        return lines.join('\n');
      },
    });
  }

  installed.set(ctx, service);
  return service;
}