// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'cellagent-memory';
const MAX_GLOBAL_ENTRIES = 200;
const MAX_LOCAL_ENTRIES = 200;
const MAX_TEXT_LEN = 20000;

function assertString(value, name) {
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a string`);
  }
}

function assertNonEmptyString(value, name) {
  assertString(value, name);
  if (value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function clampText(text) {
  if (text.length <= MAX_TEXT_LEN) return text;
  return text.slice(0, MAX_TEXT_LEN) + '\n...[truncated]';
}

function normalizeStepId(stepId) {
  if (stepId === undefined || stepId === null) return null;
  if (typeof stepId === 'number') {
    if (!Number.isFinite(stepId)) throw new TypeError('stepId number must be finite');
    return String(stepId);
  }
  assertNonEmptyString(stepId, 'stepId');
  return stepId;
}

/**
 * 全局记忆：按步骤保存最终产物。同一 stepId 重复写入时覆盖（保留最新最终产物）。
 */
export function createGlobalMemory(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : MAX_GLOBAL_ENTRIES;
  const entries = [];

  function record(stepId, content, meta = {}) {
    const id = normalizeStepId(stepId);
    if (id === null) throw new TypeError('stepId is required for global memory');
    assertString(content, 'content');
    if (content.trim().length === 0) throw new TypeError('content must be non-empty');
    const item = {
      stepId: id,
      content: clampText(content),
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
      recordedAt: Date.now(),
    };
    const existing = entries.findIndex((e) => e.stepId === id);
    if (existing >= 0) {
      entries[existing] = item;
    } else {
      entries.push(item);
      while (entries.length > maxEntries) entries.shift();
    }
    return { ...item };
  }

  function get(stepId) {
    const id = normalizeStepId(stepId);
    if (id === null) return null;
    const found = entries.find((e) => e.stepId === id);
    return found ? { ...found } : null;
  }

  function list() {
    return entries.map((e) => ({ ...e }));
  }

  function size() {
    return entries.length;
  }

  function clear() {
    entries.length = 0;
  }

  function render() {
    if (entries.length === 0) return '';
    const lines = entries.map((e) => `### Step ${e.stepId}\n${e.content}`);
    return lines.join('\n\n');
  }

  return { record, get, list, size, clear, render };
}

/**
 * 局部记忆：当前子任务内的对话/错误/迭代记录，子任务结束时 reset。
 */
export function createLocalMemory(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : MAX_LOCAL_ENTRIES;
  let taskId = null;
  let entries = [];

  function begin(id) {
    assertNonEmptyString(id, 'taskId');
    taskId = id;
    entries = [];
    return taskId;
  }

  function ensureTask() {
    if (taskId === null) {
      taskId = `local-${randomUUID()}`;
    }
    return taskId;
  }

  function append(kind, content, meta = {}) {
    assertNonEmptyString(kind, 'kind');
    assertString(content, 'content');
    if (content.trim().length === 0) throw new TypeError('content must be non-empty');
    ensureTask();
    const item = {
      taskId,
      kind,
      content: clampText(content),
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
      at: Date.now(),
    };
    entries.push(item);
    while (entries.length > maxEntries) entries.shift();
    return { ...item };
  }

  function list() {
    return entries.map((e) => ({ ...e }));
  }

  function size() {
    return entries.length;
  }

  function currentTaskId() {
    return taskId;
  }

  function reset() {
    entries = [];
    taskId = null;
  }

  function render() {
    if (entries.length === 0) return '';
    return entries
      .map((e) => `- [${e.kind}] ${e.content}`)
      .join('\n');
  }

  return { begin, append, list, size, currentTaskId, reset, render };
}

/**
 * 工具注册表：注册工具名与标准化文档（docstring），支持按关键词检索。
 */
export function createToolRegistry() {
  const tools = new Map();

  function register(name, doc, meta = {}) {
    assertNonEmptyString(name, 'tool name');
    assertString(doc, 'tool doc');
    if (doc.trim().length === 0) throw new TypeError('tool doc must be non-empty');
    tools.set(name, {
      name,
      doc: clampText(doc),
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
    });
    return { ...tools.get(name) };
  }

  function get(name) {
    assertNonEmptyString(name, 'tool name');
    const t = tools.get(name);
    return t ? { ...t } : null;
  }

  function list() {
    return [...tools.values()].map((t) => ({ ...t }));
  }

  function search(query, limit = 10) {
    assertString(query, 'query');
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new TypeError('limit must be a positive integer');
    }
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (terms.length === 0) return [];
    const scored = [];
    for (const tool of tools.values()) {
      const haystack = `${tool.name}\n${tool.doc}`.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (haystack.includes(term)) score += 1;
      }
      if (score > 0) scored.push({ tool: { ...tool }, score });
    }
    scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
    return scored.slice(0, limit).map((s) => s.tool);
  }

  function size() {
    return tools.size;
  }

  return { register, get, list, search, size };
}

/**
 * 组合服务：把全局/局部记忆与工具注册表组合，并生成注入 prompt 的文本。
 */
export function createMemoryService(options = {}) {
  const global = createGlobalMemory(options.global);
  const local = createLocalMemory(options.local);
  const tools = createToolRegistry();

  function renderGlobalSection() {
    const body = global.render();
    if (!body) return 'Global memory is empty.';
    return `Final artifacts from completed steps:\n\n${body}`;
  }

  function renderLocalSection() {
    const body = local.render();
    if (!body) return 'Local memory is empty.';
    return `Current subtask trace (task ${local.currentTaskId()}):\n\n${body}`;
  }

  function renderToolsSection(query) {
    if (typeof query === 'string' && query.trim().length > 0) {
      const hits = tools.search(query, 10);
      if (hits.length === 0) return 'No matching tools.';
      return hits.map((t) => `- ${t.name}: ${t.doc}`).join('\n');
    }
    const all = tools.list();
    if (all.length === 0) return 'No tools registered.';
    return all.map((t) => `- ${t.name}: ${t.doc}`).join('\n');
  }

  return { global, local, tools, renderGlobalSection, renderLocalSection, renderToolsSection };
}

export const name = 'cellagent-dual-memory';

export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }

  const service = createMemoryService(config);

  const globalSection = ctx.systemPrompt.section({
    name: `${PREFIX}:global`,
    order: 40,
    text: () => service.renderGlobalSection(),
  });

  const localSection = ctx.systemPrompt.section({
    name: `${PREFIX}:local`,
    order: 41,
    text: () => service.renderLocalSection(),
  });

  const toolsSection = ctx.systemPrompt.section({
    name: `${PREFIX}:tools`,
    order: 42,
    text: () => service.renderToolsSection(config.toolQuery),
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide('cellagentMemory', service);
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const s of [globalSection, localSection, toolsSection]) {
        if (s && typeof s.dispose === 'function') s.dispose();
      }
    });
  }

  return service;
}

export default { name, inject, apply };
