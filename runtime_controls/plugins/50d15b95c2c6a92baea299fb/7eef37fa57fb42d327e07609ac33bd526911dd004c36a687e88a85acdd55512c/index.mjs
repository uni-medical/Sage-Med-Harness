// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'polaris-layered-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'polarisLayeredMemory';
const DEFAULT_MAX_PROMPT_TOKENS = 6000;
const DEFAULT_TASK_TTL_TURNS = 3;
const DEFAULT_SUMMARY_MAX_CHARS = 1200;

// ---------- pure logic ----------

export function estimateTokens(text) {
  if (typeof text !== 'string') return 0;
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

export function normalizeStatePatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('state patch must be a plain object');
  }
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (typeof k !== 'string' || k.length === 0) {
      throw new TypeError('state key must be a non-empty string');
    }
    if (v === undefined) continue;
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.map((x) => (typeof x === 'string' ? x : String(x)));
    } else {
      out[k] = JSON.stringify(v);
    }
  }
  return out;
}

export function mergeState(state, patch) {
  const base = state && typeof state === 'object' ? state : {};
  const norm = normalizeStatePatch(patch);
  return { ...base, ...norm };
}

export function createChecklist(sections) {
  if (!Array.isArray(sections) || sections.length === 0) {
    throw new TypeError('checklist sections must be a non-empty array');
  }
  return sections.map((s, i) => {
    if (typeof s === 'string') {
      return { id: `sec-${i}`, title: s, items: [], done: false };
    }
    if (s === null || typeof s !== 'object') {
      throw new TypeError('checklist section must be string or object');
    }
    const items = Array.isArray(s.items) ? s.items.map((x) => String(x)) : [];
    return {
      id: typeof s.id === 'string' && s.id ? s.id : `sec-${i}`,
      title: typeof s.title === 'string' && s.title ? s.title : `Section ${i}`,
      items,
      done: Boolean(s.done),
    };
  });
}

export function completeChecklistSection(checklist, sectionId) {
  if (!Array.isArray(checklist)) throw new TypeError('checklist must be an array');
  if (typeof sectionId !== 'string' || !sectionId) {
    throw new TypeError('sectionId must be a non-empty string');
  }
  let found = false;
  const next = checklist.map((s) => {
    if (s.id === sectionId) {
      found = true;
      return { ...s, done: true };
    }
    return s;
  });
  if (!found) throw new Error(`unknown checklist section: ${sectionId}`);
  return next;
}

export function pendingChecklist(checklist) {
  if (!Array.isArray(checklist)) throw new TypeError('checklist must be an array');
  return checklist.filter((s) => !s.done);
}

export function renderChecklist(checklist, maxChars = 800) {
  const pending = pendingChecklist(checklist);
  if (pending.length === 0) return '';
  const lines = [];
  for (const s of pending) {
    const head = `- [${s.id}] ${s.title}`;
    lines.push(head);
    for (const item of s.items) lines.push(`    * ${item}`);
  }
  let text = lines.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars) + '\n…(truncated)';
  return text;
}

export function addShortHorizonTask(tasks, task, turn, ttl = DEFAULT_TASK_TTL_TURNS) {
  if (!Array.isArray(tasks)) throw new TypeError('tasks must be an array');
  if (typeof task !== 'string' || !task.trim()) {
    throw new TypeError('task must be a non-empty string');
  }
  if (!Number.isInteger(turn) || turn < 0) {
    throw new TypeError('turn must be a non-negative integer');
  }
  if (!Number.isInteger(ttl) || ttl < 0) {
    throw new TypeError('ttl must be a non-negative integer');
  }
  const entry = { id: randomUUID(), text: task.trim(), createdTurn: turn, expiresTurn: turn + ttl };
  return [...tasks, entry];
}

export function expireTasks(tasks, currentTurn) {
  if (!Array.isArray(tasks)) throw new TypeError('tasks must be an array');
  if (!Number.isInteger(currentTurn) || currentTurn < 0) {
    throw new TypeError('currentTurn must be a non-negative integer');
  }
  return tasks.filter((t) => currentTurn < t.expiresTurn);
}

export function renderTasks(tasks, maxChars = 600) {
  if (!Array.isArray(tasks)) throw new TypeError('tasks must be an array');
  if (tasks.length === 0) return '';
  let text = tasks.map((t) => `- ${t.text}`).join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars) + '\n…(truncated)';
  return text;
}

export function shouldCompact(promptText, maxPromptTokens = DEFAULT_MAX_PROMPT_TOKENS) {
  if (typeof promptText !== 'string') throw new TypeError('promptText must be a string');
  if (!Number.isFinite(maxPromptTokens) || maxPromptTokens <= 0) {
    throw new TypeError('maxPromptTokens must be a positive number');
  }
  return estimateTokens(promptText) > maxPromptTokens;
}

export function summarizeTurns(turns, maxChars = DEFAULT_SUMMARY_MAX_CHARS) {
  if (!Array.isArray(turns)) throw new TypeError('turns must be an array');
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    throw new TypeError('maxChars must be a positive number');
  }
  const parts = [];
  for (const t of turns) {
    if (t === null || typeof t !== 'object') continue;
    const role = typeof t.role === 'string' ? t.role : 'unknown';
    const text = typeof t.text === 'string' ? t.text.trim() : '';
    if (!text) continue;
    parts.push(`${role}: ${text}`);
  }
  if (parts.length === 0) return '';
  let joined = parts.join(' | ');
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars) + ' …';
  }
  return joined;
}

export function compactHistory(history, maxPromptTokens = DEFAULT_MAX_PROMPT_TOKENS, summaryMaxChars = DEFAULT_SUMMARY_MAX_CHARS) {
  if (!Array.isArray(history)) throw new TypeError('history must be an array');
  const full = history.map((t) => `${t.role}: ${t.text}`).join('\n');
  if (!shouldCompact(full, maxPromptTokens)) {
    return { compacted: false, summary: '', kept: history.slice() };
  }
  const keepCount = Math.max(1, Math.floor(history.length / 3));
  const cut = history.length - keepCount;
  const older = history.slice(0, cut);
  const kept = history.slice(cut);
  const summary = summarizeTurns(older, summaryMaxChars);
  return { compacted: true, summary, kept };
}

export function renderState(state, maxChars = 800) {
  if (state === null || typeof state !== 'object') return '';
  const keys = Object.keys(state);
  if (keys.length === 0) return '';
  let text = keys.map((k) => `- ${k}: ${String(state[k])}`).join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars) + '\n…(truncated)';
  return text;
}

// ---------- plugin ----------

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt) {
    throw new Error('polaris-layered-context-memory requires ctx.systemPrompt');
  }
  const maxPromptTokens = Number.isFinite(config.maxPromptTokens)
    ? config.maxPromptTokens
    : DEFAULT_MAX_PROMPT_TOKENS;
  const taskTtl = Number.isInteger(config.taskTtl) ? config.taskTtl : DEFAULT_TASK_TTL_TURNS;
  const summaryMaxChars = Number.isFinite(config.summaryMaxChars)
    ? config.summaryMaxChars
    : DEFAULT_SUMMARY_MAX_CHARS;

  const memory = {
    state: {},
    checklist: [],
    tasks: [],
    history: [],
    summary: '',
    turn: 0,
    compactions: 0,
  };

  const service = {
    getState() {
      return { ...memory.state };
    },
    updateState(patch) {
      memory.state = mergeState(memory.state, patch);
      return { ...memory.state };
    },
    setChecklist(sections) {
      memory.checklist = createChecklist(sections);
      return memory.checklist.map((s) => ({ ...s }));
    },
    completeSection(sectionId) {
      memory.checklist = completeChecklistSection(memory.checklist, sectionId);
      return pendingChecklist(memory.checklist).map((s) => ({ ...s }));
    },
    pendingSections() {
      return pendingChecklist(memory.checklist).map((s) => ({ ...s }));
    },
    addTask(text, ttl = taskTtl) {
      memory.tasks = addShortHorizonTask(memory.tasks, text, memory.turn, ttl);
      return memory.tasks.map((t) => ({ ...t }));
    },
    advanceTurn() {
      memory.turn += 1;
      memory.tasks = expireTasks(memory.tasks, memory.turn);
      return memory.turn;
    },
    activeTasks() {
      return memory.tasks.map((t) => ({ ...t }));
    },
    appendTurn(role, text) {
      if (typeof role !== 'string' || !role) throw new TypeError('role must be a non-empty string');
      if (typeof text !== 'string') throw new TypeError('text must be a string');
      memory.history.push({ role, text });
      const result = compactHistory(memory.history, maxPromptTokens, summaryMaxChars);
      if (result.compacted) {
        memory.summary = result.summary;
        memory.history = result.kept;
        memory.compactions += 1;
      }
      return { compacted: result.compacted, summary: memory.summary, kept: memory.history.length };
    },
    getSummary() {
      return memory.summary;
    },
    stats() {
      return {
        turn: memory.turn,
        compactions: memory.compactions,
        pendingSections: pendingChecklist(memory.checklist).length,
        activeTasks: memory.tasks.length,
        historyTurns: memory.history.length,
      };
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}:state`,
    order: 40,
    text: () => {
      const body = renderState(memory.state);
      return body ? `Conversation state (St):\n${body}` : '';
    },
  });

  ctx.systemPrompt.section({
    name: `${PREFIX}:checklist`,
    order: 41,
    text: () => {
      const body = renderChecklist(memory.checklist);
      return body ? `Pending checklist sections:\n${body}` : '';
    },
  });

  ctx.systemPrompt.section({
    name: `${PREFIX}:tasks`,
    order: 42,
    text: () => {
      const body = renderTasks(memory.tasks);
      return body ? `Short-horizon tasks (expire automatically):\n${body}` : '';
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:summary`,
    order: 43,
    text: () => {
      if (!memory.summary) return '';
      return `Earlier conversation summary:\n${memory.summary}`;
    },
  });

  return service;
}

export default { name, inject, apply };
