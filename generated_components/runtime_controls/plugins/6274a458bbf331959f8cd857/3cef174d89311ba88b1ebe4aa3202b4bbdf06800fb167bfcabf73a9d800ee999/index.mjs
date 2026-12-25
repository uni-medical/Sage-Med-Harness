// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'hc-context-memory';
export const inject = ['systemPrompt', 'tools'];

const FIELDS = ['goals', 'constrants', 'preferences', 'feedback', 'summary'];
const MAX_ITEMS = 20;
const MAX_TEXT = 500;

function emptyMemory() {
  return { goals: [], constraints: [], preferences: [], feedback: [], summary: [], confirmedGoals: [], confirmedConstraints: [] };
}

function normText(v) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new Error('text must be a string');
  const t = v.trim().replace(/\s+/g, ' ');
  if (t.length > MAX_TEXT) throw new Error(`text too long (>${MAX_TEXT})`);
  return t;
}

function pushCapped(list, text) {
  if (!text) return list;
  if (list.includes(text)) return list;
  const next = [...list, text];
  return next.length > MAX_ITEMS ? next.slice(next.length - MAX_ITEMS) : next;
}

function toArray(v) {
  if (Array.isArray(v)) return v;
  if (v == null) return [];
  return [v];
}

export function validateUpdate(args) {
  const mem = emptyMemory();
  if (args.goals !== undefined) mem.goals = toArray(args.goals).map(normText).filter(Boolean);
  if (args.constraints !== undefined) mem.constraints = toArray(args.constraints).map(normText).filter(Boolean);
  if (args.preferences !== undefined) mem.preferences = toArray(args.preferences).map(normText).filter(Boolean);
  if (args.feedback !== undefined) mem.feedback = toArray(args.feedback).map(normText).filter(Boolean);
  if (args.summary !== undefined) mem.summary = toArray(args.summary).map(normText).filter(Boolean);
  return mem;
}

export function applyUpdate(current, args) {
  const mem = current ? { ...emptyMemory(), ...current } : emptyMemory();
  if (args.goals !== undefined) {
    for (const g of toArray(args.goals)) mem.goals = pushCapped(mem.goals, normText(g));
  }
  if (args.constraints !== undefined) {
    for (const c of toArray(args.constraints)) mem.constraints = pushCapped(mem.constraints, normText(c));
  }
  if (args.preferences !== undefined) {
    for (const p of toArray(args.preferences)) mem.preferences = pushCapped(mem.preferences, normText(p));
  }
  if (args.feedback !== undefined) {
    for (const f of toArray(args.feedback)) mem.feedback = pushCapped(mem.feedback, normText(f));
  }
  if (args.summary !== undefined) {
    for (const s of toArray(args.summary)) mem.summary = pushCapped(mem.summary, normText(s));
  }
  if (args.confirm === true) {
    mem.confirmedGoals = [...mem.goals];
    mem.confirmedConstraints = [...mem.constraints];
  }
  return mem;
}

export function summarizeContext(mem) {
  if (!mem) return { goals: 0, constraints: 0, preferences: 0, feedback: 0, summary: 0, confirmed: false };
}

export function formatContextSection(mem) {
  if (!mem) return '';
  const lines = [];
  lines.push('## Structured health-coaching context (cross-turn memory)');
  if (mem.goals?.length) {
    lines.push('User goals:');
    lines.push(...mem.goals.map((g) => `- ${g}`));
  }
  if (mem.constraints?.length) {
    lines.push('Constraints:');
    lines.push(...mem.constraints.map((c) => `- ${c}`));
  }
  if (mem.preferences?.length) {
    lines.push('Preferences:');
    lines.push(...mem.preferences.map((p) => `- ${p}`));
  }
  if (mem.feedback?.length) {
    lines.push('Feedback so far:');
    lines.push(...mem.feedback.map((f) => `- ${f}`));
  }
  if (mem.summary?.length) {
    lines.push('Interaction summary:');
    lines.push(...mem.summary.map((s) => `- ${s}`));
  }
  if (lines.length <= 1) return '';
  lines.push('');
  lines.push('Coaching flow rule: confirm goals and background before giving advice; solicit user feedback first; update later advice from feedback; end with a summary restating key points.');
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const memories = new Map();
  const defaults = emptyMemory();
  let lastKey = null;

  const sessionIdOf = (src) => {
    if (!src) return null;
    if (typeof src === 'string') return src;
    if (typeof src.session === 'string') return src.session;
    if (typeof src.sessionId === 'string') return src.sessionId;
    if (src.session && typeof src.session === 'object') {
      if (typeof src.session.id === 'string') return src.session.id;
      if (typeof src.session.sessionId === 'string') return src.session.sessionId;
    }
    if (src.agent && typeof src.agent === 'object') {
      const fromAgent = sessionIdOf(src.agent);
      if (fromAgent) return fromAgent;
    }
    if (typeof src.append === 'function' && typeof src.id === 'string') return src.id;
    return null;
  };

  const getKey = (exec) => sessionIdOf(exec?.agent) || '__default__';
  const getMem = (key) => memories.get(key) || null;
  const setMem = (key, mem) => {
    memories.set(key, mem);
    lastKey = key;
  };

  ctx.provide('hcContextMemory', { describeail: { get: (key) => getMem(key) } });

  ctx.systemPrompt.section({
    name: 'hc-context-memory-structured',
    order: config.order ?? 850,
    text: (assembleCtx) => {
      const sid = sessionIdOf(assembleCtx);
      let mem = sid ? memories.get(sid) : null;
      if (!mem) {
        if (sid) return '';
        mem = lastKey ? memories.get(lastKey) : null;
      }
      if (!mem) return '';
      return formatContextSection(mem);
    },
  });

  const toolDef = {
    name: 'hc_context_memory',
    description: 'Read, update, confirm, summarize or reset the structured health-coaching context memory for the current session. Fields: goals, constraints, preferences, feedback, summary. Always confirm goals+constraints before recommending; solicit feedback before advice.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update', 'confirm', 'summary', 'reset'], description: 'Operation to perform' },
        goals: { type: ['array', 'string'] },
        constraints: { type: ['array', 'string'] },
        preferences: { type: ['array', 'string'] },
        feedback: { type: ['array', 'string'] },
        summary: { type: ['array', 'string'] },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const key = getKey(exec);
      const action = args?.action;
      if (!['get', 'update', 'confirm', 'summary', 'reset'].includes(action)) {
        throw new Error(`unknown action: ${action}`);
      }
      if (action === 'get') {
        const mem = getMem(key) || emptyMemory();
        return { action, memory: mem, contextText: formatContextSection(mem) };
      }
      if (action === 'reset') {
        memories.delete(key);
        lastKey = null;
        return { action, memory: emptyMemory() };
      }
      const prev = getMem(key) || emptyMemory();
      const merged = applyUpdate(prev, args || {});
      if (action === 'confirm') {
        merged.confirmedGoals = [...merged.goals];
        merged.confirmedConstraints = [...merged.constraints];
      }
      setMem(key, merged);
      return { action, memory: merged, contextText: formatContextSection(merged) };
    },
  };

  ctx.tools.register(toolDef);

  ctx.effect(() => () => {
    memories.clear();
    lastKey = null;
  });
}
