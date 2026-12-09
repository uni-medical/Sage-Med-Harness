// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'rhoagent-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'rhoagentContextMemory';
const DEFAULT_MAX_HISTORY = 20;
const DEFAULT_MAX_EXAMPLES = 3;
const DEFAULT_MAX_CHARS = 6000;

// ---------- pure logic ----------

export function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

export function tokenize(text) {
  const norm = normalizeText(text).toLowerCase();
  if (!norm) return [];
  const parts = norm.split(/[^a-z0-9\u4e00-\u9fff]+/u).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    if (p.length < 2) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

export function scoreExample(example, queryTokens) {
  if (!example || typeof example !== 'object') return 0;
  if (!Array.isArray(queryTokens) || queryTokens.length === 0) return 0;
  const haystack = tokenize(
    [example.title, example.task, example.tools, example.notes]
      .filter((v) => typeof v === 'string')
      .join(' ')
  );
  if (haystack.length === 0) return 0;
  const set = new Set(haystack);
  let hits = 0;
  for (const t of queryTokens) {
    if (set.has(t)) hits += 1;
  }
  if (hits === 0) return 0;
  // deterministic tie-break: prefer shorter, more specific examples
  return hits * 1000 - haystack.length;
}

export function selectExamples(examples, query, limit = DEFAULT_MAX_EXAMPLES) {
  const list = Array.isArray(examples) ? examples : [];
  const max = Number.isInteger(limit) && limit >= 0 ? limit : DEFAULT_MAX_EXAMPLES;
  if (max === 0 || list.length === 0) return [];
  const queryTokens = tokenize(query);
  const scored = [];
  for (let i = 0; i < list.length; i += 1) {
    const ex = list[i];
    if (!ex || typeof ex !== 'object') continue;
    const score = scoreExample(ex, queryTokens);
    if (score <= 0) continue;
    scored.push({ index: i, score, example: ex });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return scored.slice(0, max).map((s) => s.example);
}

export function appendHistory(history, entry, maxEntries = DEFAULT_MAX_HISTORY) {
  const list = Array.isArray(history) ? history.slice() : [];
  if (!entry || typeof entry !== 'object') return list;
  const max = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_HISTORY;
  list.push({
    round: Number.isInteger(entry.round) ? entry.round : list.length + 1,
    goal: normalizeText(entry.goal),
    constraints: normalizeText(entry.constraints),
    candidates: normalizeText(entry.candidates),
    feedback: normalizeText(entry.feedback),
  });
  while (list.length > max) list.shift();
  return list;
}

export function summarizeRound(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const bits = [];
  if (Number.isInteger(entry.round)) bits.push(`round ${entry.round}`);
  if (entry.goal) bits.push(`goal: ${normalizeText(entry.goal)}`);
  if (entry.constraints) bits.push(`constraints: ${normalizeText(entry.constraints)}`);
  if (entry.candidates) bits.push(`candidates: ${normalizeText(entry.candidates)}`);
  if (entry.feedback) bits.push(`wet-lab feedback: ${normalizeText(entry.feedback)}`);
  return bits.join(' | ');
}

export function renderTemplate(template, variables) {
  if (typeof template !== 'string') return '';
  const vars = variables && typeof variables === 'object' ? variables : {};
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    const v = vars[key];
    if (v === undefined || v === null) return '';
    return String(v);
  });
}

export function buildContextText(state, options = {}) {
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars
    : DEFAULT_MAX_CHARS;
  const maxExamples = Number.isInteger(options.maxExamples) && options.maxExamples >= 0
    ? options.maxExamples
    : DEFAULT_MAX_EXAMPLES;
  const history = Array.isArray(state && state.history) ? state.history : [];
  const examples = Array.isArray(state && state.examples) ? state.examples : [];
  const template = state && typeof state.template === 'string' ? state.template : '';
  const goal = state && typeof state.goal === 'string' ? state.goal : '';

  const lines = [];
  lines.push('## Design session memory');
  if (goal) lines.push(`Current design goal: ${normalizeText(goal)}`);
  if (template) {
    const rendered = renderTemplate(template, { goal: normalizeText(goal) });
    if (rendered) lines.push(`Workflow template: ${rendered}`);
  }
  if (history.length === 0) {
    lines.push('No prior rounds recorded.');
  } else {
    lines.push('Prior rounds (oldest first):');
    for (const entry of history) {
      const s = summarizeRound(entry);
      if (s) lines.push(`- ${s}`);
    }
  }
  const picked = selectExamples(examples, goal, maxExamples);
  if (picked.length > 0) {
    lines.push('Relevant tool-usage examples:');
    for (const ex of picked) {
      const title = normalizeText(ex.title) || 'example';
      const task = normalizeText(ex.task);
      const tools = normalizeText(ex.tools);
      const notes = normalizeText(ex.notes);
      const parts = [title];
      if (task) parts.push(`task: ${task}`);
      if (tools) parts.push(`tools: ${tools}`);
      if (notes) parts.push(`notes: ${notes}`);
      lines.push(`- ${parts.join(' | ')}`);
    }
  }
  let text = lines.join('\n');
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n[truncated]`;
  }
  return text;
}

// ---------- plugin ----------

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const maxHistory = Number.isInteger(cfg.maxHistory) && cfg.maxHistory > 0
    ? cfg.maxHistory
    : DEFAULT_MAX_HISTORY;
  const maxExamples = Number.isInteger(cfg.maxExamples) && cfg.maxExamples >= 0
    ? cfg.maxExamples
    : DEFAULT_MAX_EXAMPLES;
  const maxChars = Number.isInteger(cfg.maxChars) && cfg.maxChars > 0
    ? cfg.maxChars
    : DEFAULT_MAX_CHARS;

  const state = {
    goal: typeof cfg.goal === 'string' ? cfg.goal : '',
    template: typeof cfg.template === 'string' ? cfg.template : '',
    history: [],
    examples: Array.isArray(cfg.examples) ? cfg.examples.slice() : [],
  };

  const service = {
    setGoal(goal) {
      state.goal = typeof goal === 'string' ? goal : '';
    },
    setTemplate(template) {
      state.template = typeof template === 'string' ? template : '';
    },
    addExample(example) {
      if (!example || typeof example !== 'object') return false;
      state.examples.push(example);
      return true;
    },
    recordRound(entry) {
      state.history = appendHistory(state.history, entry, maxHistory);
      return state.history.length;
    },
    getHistory() {
      return state.history.map((e) => ({ ...e }));
    },
    getExamples() {
      return state.examples.map((e) => ({ ...e }));
    },
    render() {
      return buildContextText(state, { maxChars, maxExamples });
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}:instructions`,
    order: 40,
    text: [
      'You are operating with a persistent design-session memory.',
      'Before proposing new candidates, consult the recorded prior rounds and their wet-lab feedback.',
      'Reuse the listed tool-usage examples as in-context guidance; do not assume capabilities beyond the provided tools.',
      'If a required design principle is absent from memory, state the gap instead of inventing it.',
    ].join(' '),
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:session`,
    order: 41,
    text: () => service.render(),
  });

  return service;
}

export default { name, inject, apply };
