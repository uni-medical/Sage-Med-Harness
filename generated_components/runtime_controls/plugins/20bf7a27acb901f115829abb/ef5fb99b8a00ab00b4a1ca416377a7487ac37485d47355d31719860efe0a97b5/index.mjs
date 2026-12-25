// LOCKED: false
export const name = 'med-orchestration';
export const inject = ['tools', 'systemPrompt', 'agents'];

export const DEFAULT_STEP_LIMIT = 500;
export const DEFAULT_TIME_LIMIT_MS = 3_600_000;
export const DEFAULT_REPEAT_LIMIT = 3;

const PLUGIN_PREFX = 'medOrch';
const PLAN_TOOL = 'update_plan';

// ---------- 纯逻辑 ----------
export function createState(now = 0, config = {}) {
  const timeLmit = Number.isFinite(config.maxMs) && config.maxMs > 0 ? config.maxMs : DEFAULT_TIME_LIMIT_MS;
  return {
    steps: 0,
    turns: 0,
    startedAt: now,
    deadlineAt: now + timeLmit,
    timeLmit,
    maxSteps: Number.isFinite(config.maxSteps) && config.maxSteps > 0 ? Math.floor(config.maxSteps) : DEFAULT_STEP_LIMIT,
    repeatLmit: Number.isFinite(config.repeatLimit) && config.repeatLimit > 0 ? Math.floor(config.repeatLimit) : DEFAULT_REPEAT_LIMIT,
    plan: [],
    loopCounts: new Object(),
    lastLoopTool: null,
    halted: null,
    seenSteps: new Set(),
  };
}

export function normalizePlan(args) {
  if (!args || typeof args !== 'object') return null;
  let raw = args.steps ?? args.plan;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw) {
    if (item == null) continue;
    const text = typeof item === 'string' ? item : (typeof item.text === 'string' ? item.text : null);
    if (!text || !text.trim()) continue;
    let done = false;
    if (typeof item === 'object') done = item.done === true || item.completed === true || item.status === 'done';
    out.push({ text: text.trim(), done });
  }
  if (out.length === 0) return null;
  return out;
}

export function applyPlan(state, args) {
  const plan = normalizePlan(args);
  if (!plan) return { ok: false, reason: 'invalid plan: expected non-empty steps array' };
  state.plan = plan;
  return { ok: true, total: plan.length, done: countDone(plan), pending: plan.filter(s => !s.done).length };
}

export function countDone(plan) {
  let n = 0;
  for (const s of plan || []) if (s.done) n++;
  return n;
}

export function allPlanDone(state) {
  return Array.isArray(state?.plan) && state.plan.length > 0 && state.plan.every(s => s.done);
}

export function planPending(state) {
  if (!Array.isArray(state?.plan)) return [];
  return state.plan.filter(s => !s.done).map(s => s.text);
}

export function renderPlan(state) {
  if (!Array.isArray(state.plan) || state.plan.length === 0) {
    return '[medOrch] No plan recorded yet. Use update_plan to declare steps and mark progress.';
  }
  const lines = [`[medOrch] Current plan (${countDone(state.plan)}/${state.plan.length} done):`];
  state.plan.forEach((s, i) => {
    lines.push(`${i + 1}. [${s.done ? 'x' : ' '}] ${s.text}`);
  });
  const pending = planPending(state);
  if (pending.length > 0) {
    lines.push('Unfinished steps: ' + pending.map((p, i) => `${i + 1}) ${p}`).join('; '));
  } else {
    lines.push('All planned steps marked complete.');
  }
  return lines.join('\n');
}

export function recordToolCall(state, toolName, args) {
  if (!toolName) return { loop: false, count: 0 };
  let sig;
  try { sig = toolName + ':' + JSON.stringify(args ?? null); } catch { sig = toolName; }
  if (sig === state.lastLoopTool) {
    state.loopCounts[sig] = (state.loopCounts[sig] || 1) + 1;
  } else {
    state.lastLoopTool = sig;
    state.loopCounts[sig] = 1;
  }
  const count = state.loopCounts[sig];
  if (count >= state.repeatLmit) {
    return { loop: true, count, reason: `loop detected: identical call repeated ${count} times` };
  }
  return { loop: false, count, reason: null };
}

export function decide(state, now = 0) {
  if (state.halted) return { halt: true, reason: state.halted };
  if (state.steps >= state.maxSteps) {
    return { halt: true, reason: `step limit reached (${state.steps}/${state.maxSteps})` };
  }
  if (now >= state.deadlineAt) {
    return { halt: true, reason: 'time budget exhausted (deadline reached)' };
  }
  return { halt: false, reason: null };
}

export function detectEcho(state, event) {
  const turnId = event?.data?.turnId ?? event?.data?.turn ?? event?.data?.id;
  if (!turnId) return false;
  const key = String(turnId);
  if (state.seenSteps.has(key)) return true;
  state.seenSteps.add(key);
  return false;
}

// ---------- 插件实现 ----------
const sessionStates = new Map();
const sessionActives = new Map();

function stateFor(session) {
  const id = session?.id ?? '__bare__';
  if (!sessionStates.has(id)) {
    const cfg = globalThis.__medOrchConfig || {};
    sessionStates.set(id, createState(Date.now(), cfg));
  }
  return sessionStates.get(id);
}

export function apply(ctx, config = {}) {
  const cfg = {
    maxSteps: config?.maxSteps ?? DEFAULT_STEP_LIMIT,
    maxMs: config?.maxMs ?? DEFAULT_TIME_LIMIT_MS,
    repeatLimit: config?.repeatLimit ?? DEFAULT_REPEAT_LIMIT,
  };
  globalThis.__medOrchConfig = cfg;

  for (const id of sessionStates.keys()) sessionStates.delete(id);

  ctx.tools.register({
    name: PLAN_TOOL,
    description: 'Record or update the execution plan for the current task. Provide the ordered steps and whether each is done; unfinished steps are shown to the model on every turn.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Ordered plan steps.',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              done: { type: 'boolean' },
            },
            required: ['text'],
          },
        },
      },
      required: ['steps'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const session = exec?.agent?.session;
      const state = stateFor(session);
      const res = applyPlan(state, args);
      if (!res.ok) return { allowed: false, reason: res.reason };
      return { allowed: true, total: res.total, done: res.done, pending: res.pending, plan: state.plan };
    },
  });

  ctx.systemPrompt.section({
    name: PLUGIN_PREFX + '-plan',
    order: 60,
    text: (assembleCtx) => {
      const sid = assembleCtx?.session?.id ?? assembleCtx?.agent?.session?.id;
      const st = sid && sessionStates.get(sid);
      if (st) return renderPlan(st);
      const latest = Array.from(sessionStates.values()).sort((a, b) => b.startedAt - a.startedAt)[0];
      // plan shown every turn from the latest recorded plan
      return renderPlan(latest || { plan: [] });
    },
  });

  const resolveSession = (sessionId) => ({ id: sessionId });

  ctx.on('session/event', (session, event) => {
    const t = event?.type;
    if (t === 'session/end' || t === 'session/disposed') {
      if (session?.id) sessionStates.delete(session.id);
      return;
    }
    const state = stateFor(session);
    if (t === 'tool/call') {
      state.steps += 1;
      const toolName = event?.data?.name || event?.data?.toolName || event?.data?.call?.name;
      if (toolName && toolName !== PLAN_TOOL) {
        const hit = recordToolCall(state, toolName, event?.data?.arguments);
        if (hit.loop && !state.halted) state.halted = hit.reason;
      }
      const d = decide(state, Date.now());
      if (d.halt) {
        state.halted = d.reason;
        const agent = sessionActives.get(session?.id);
        if (agent) {
          const prompt = `[medOrch] STOP: ${d.reason}. Do not call more tools; provide the final result.`;
          agent.steer({ id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] });
        }
      }
    } else if (t === 'turn/start') {
      if (detectEcho(state, event)) return;
      state.turns += 1;
      if (allPlanDone(state) && !state.halted) {
        state.halted = 'plan completed';
      }
      const d = decide(state, Date.now());
      if (d.halt) {
        state.halted = state.halted || d.reason;
        const agent = sessionActives.get(session?.id);
        if (agent) {
          const prompt = `[medOrch] STOP: ${d.reason}. Do not call more tools; provide the final result.`;
          agent.steer({ id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] });
        }
      }
    } else if (t === 'turn/end') {
      if (state.plan && state.plan.length) {
        const pending = planPending(state);
        if (pending.length) {
          const agent = sessionActives.get(session?.id);
          if (agent) {
            const prompt = `[medOrch] Unfinished steps remain: ${pending.map((p, i) => `${i + 1}) ${p}`).join('; ')}. Continue with the next step.`;
            agent.steer({ id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] });
          }
        }
      }
    }
  }, { global: true });

  ctx.on('agent/created', ({ agent }) => {
    if (!agent?.id) return;
    sessionActives.set(agent.id, agent);
    const cleanup = () => {
      if (sessionActives.get(agent.id) === agent) sessionActives.delete(agent.id);
      sessionStates.delete(agent.id);
    };
    return cleanup;
  }, { global: true });

  ctx.effect(() => {
    return () => {
      sessionStates.clear();
      sessionActives.clear();
    };
  });
}
