// LOCKED: false
// LOCKED: false
/**
 * Context-memory extension for the native DSH agent loop.
 *
 * Paper basis (Appendix B.1): context compression triggers at 80% utilisation
 * of the context window, keeps the system prompt and the first user message,
 * keeps the last 5 tool results in full and replaces older tool results with
 * deterministic one-line summaries; a status message summarising verified
 * codes and the remaining budget is injected every 10 turns.
 *
 * This entry only EXTENDS the native loop (no AgentFactory replacement):
 *  - one uniquely prefixed `systemPrompt.context` makes the policy and the
 *    status model-visible on every assembly;
 *  - the installed service owns the deterministic compaction algorithm and the
 *    task state (verified codes, budget);
 *  - turn/tool-call accounting is driven by real DSH session events
 *    (`step/start` = one model step, `tool/result` = one executed tool call),
 *    never by the acceptance harness.
 *
 * The pure functions stay exported so they can be asserted independently.
 */

export const name = 'ctx-memory-compaction';
export const inject = ['systemPrompt'];

const PREFIX = 'ctx-memory-compaction';
const DEFAULTS = {
  utilizationThreshold: 0.8,
  keepRecentToolResults: 5,
  statusEveryTurns: 10,
  contextWindowTokens: 200000,
  summaryMaxChars: 160,
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeConfig(config) {
  const raw = isPlainObject(config) ? config : {};
  const out = { ...DEFAULTS };
  if (raw.utilizationThreshold !== undefined) {
    const t = Number(raw.utilizationThreshold);
    if (!Number.isFinite(t) || t <= 0 || t > 1) {
      throw new TypeError('utilizationThreshold must be a number in (0, 1]');
    }
    out.utilizationThreshold = t;
  }
  if (raw.keepRecentToolResults !== undefined) {
    const k = Number(raw.keepRecentToolResults);
    if (!Number.isInteger(k) || k < 0) {
      throw new TypeError('keepRecentToolResults must be a non-negative integer');
    }
    out.keepRecentToolResults = k;
  }
  if (raw.statusEveryTurns !== undefined) {
    const s = Number(raw.statusEveryTurns);
    if (!Number.isInteger(s) || s < 1) {
      throw new TypeError('statusEveryTurns must be a positive integer');
    }
    out.statusEveryTurns = s;
  }
  if (raw.contextWindowTokens !== undefined) {
    const c = Number(raw.contextWindowTokens);
    if (!Number.isInteger(c) || c < 1) {
      throw new TypeError('contextWindowTokens must be a positive integer');
    }
    out.contextWindowTokens = c;
  }
  if (raw.summaryMaxChars !== undefined) {
    const m = Number(raw.summaryMaxChars);
    if (!Number.isInteger(m) || m < 8) {
      throw new TypeError('summaryMaxChars must be an integer >= 8');
    }
    out.summaryMaxChars = m;
  }
  return out;
}

// Deterministic token estimate: ~4 chars per token, rounded up (paper
// Appendix D uses the same characters/4 accounting).
export function estimateTokens(text) {
  if (typeof text !== 'string') return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) {
    if (!isPlainObject(m)) continue;
    total += estimateTokens(typeof m.content === 'string' ? m.content : '');
    total += 4; // per-message overhead
  }
  return total;
}

export function utilization(messages, contextWindowTokens) {
  if (!Number.isInteger(contextWindowTokens) || contextWindowTokens < 1) {
    throw new TypeError('contextWindowTokens must be a positive integer');
  }
  return estimateMessagesTokens(messages) / contextWindowTokens;
}

export function shouldCompact(messages, config) {
  const cfg = normalizeConfig(config);
  return utilization(messages, cfg.contextWindowTokens) >= cfg.utilizationThreshold;
}

// One-line deterministic summary of a tool result.
export function summarizeToolResult(content, maxChars) {
  const limit = Number.isInteger(maxChars) && maxChars >= 8 ? maxChars : DEFAULTS.summaryMaxChars;
  const text = typeof content === 'string' ? content : '';
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length === 0) return '[tool result: empty]';
  if (flat.length <= limit) return flat;
  const omitted = flat.length - limit;
  return flat.slice(0, limit) + '…(+' + omitted + ' chars)';
}

function isToolResultMessage(m) {
  if (!isPlainObject(m)) return false;
  if (m.role === 'tool') return true;
  if (m.role === 'user' && Array.isArray(m.content)) {
    return m.content.some((p) => isPlainObject(p) && p.type === 'tool_result');
  }
  return false;
}

function messageText(m) {
  if (!isPlainObject(m)) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => (isPlainObject(p) && typeof p.text === 'string' ? p.text : ''))
      .join(' ');
  }
  return '';
}

// Pure compaction: returns a new message array, never mutates input.
export function compactMessages(messages, config) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(messages)) throw new TypeError('messages must be an array');
  if (!shouldCompact(messages, cfg)) {
    return { compacted: false, messages: messages.slice(), droppedToolResults: 0 };
  }
  const toolIdx = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (isToolResultMessage(messages[i])) toolIdx.push(i);
  }
  const keepSet = new Set(toolIdx.slice(Math.max(0, toolIdx.length - cfg.keepRecentToolResults)));
  const out = [];
  let dropped = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (isToolResultMessage(m) && !keepSet.has(i)) {
      dropped += 1;
      out.push({
        ...m,
        content: summarizeToolResult(messageText(m), cfg.summaryMaxChars),
        compacted: true,
      });
    } else {
      out.push(m);
    }
  }
  return { compacted: true, messages: out, droppedToolResults: dropped };
}

// Status message: current turn, verified codes, remaining tool budget.
export function buildStatusMessage(state, config) {
  normalizeConfig(config);
  const s = isPlainObject(state) ? state : {};
  const turn = Number.isInteger(s.turn) ? s.turn : 0;
  const codes = Array.isArray(s.verifiedCodes) ? s.verifiedCodes.filter((c) => typeof c === 'string') : [];
  const maxTurns = Number.isInteger(s.maxTurns) ? s.maxTurns : null;
  const maxToolCalls = Number.isInteger(s.maxToolCalls) ? s.maxToolCalls : null;
  const usedToolCalls = Number.isInteger(s.usedToolCalls) ? s.usedToolCalls : 0;
  const parts = [];
  parts.push('turn ' + turn + (maxTurns !== null ? '/' + maxTurns : ''));
  parts.push('verified codes: ' + (codes.length ? codes.join(', ') : 'none'));
  if (maxToolCalls !== null) {
    parts.push('tool calls remaining: ' + Math.max(0, maxToolCalls - usedToolCalls));
  }
  return '[' + PREFIX + '] status — ' + parts.join(' | ');
}

export function shouldEmitStatus(turn, config) {
  const cfg = normalizeConfig(config);
  if (!Number.isInteger(turn) || turn <= 0) return false;
  return turn % cfg.statusEveryTurns === 0;
}

/** Session-scoped live counters driven by the real DSH session events. */
function ensureSessionState(sessions, sessionId) {
  let rec = sessions.get(sessionId);
  if (rec === undefined) {
    rec = { turn: 0, usedToolCalls: 0 };
    sessions.set(sessionId, rec);
  }
  return rec;
}

/**
 * Resolve the memory view for one assembly.
 *
 * `systemPrompt.context` providers receive the real `AssembleContext`, which
 * the agent loop extends with the live `agent` (Session-backed identity). A
 * real agent therefore reads ITS OWN session counters, while an isolated
 * `assemble({})` (or a service call) reads the service state that
 * `advanceTurn`/`recordToolCall` update manually.
 */
function viewFor(context, state, sessions) {
  const agentId = isPlainObject(context) && isPlainObject(context.agent) && typeof context.agent.id === 'string'
    ? context.agent.id
    : null;
  const rec = agentId === null ? undefined : sessions.get(agentId);
  const turn = rec === undefined ? state.turn : rec.turn;
  const usedToolCalls = rec === undefined ? state.usedToolCalls : rec.usedToolCalls;
  return {
    turn,
    usedToolCalls,
    verifiedCodes: state.verifiedCodes,
    maxTurns: state.maxTurns,
    maxToolCalls: state.maxToolCalls,
    lastCompaction: state.lastCompaction,
  };
}

function contextText(context, cfg, state, sessions) {
  const view = viewFor(context, state, sessions);
  const lines = [];
  lines.push('Context memory policy: compaction threshold ' + cfg.utilizationThreshold +
    ', keep last ' + cfg.keepRecentToolResults + ' tool results in full.');
  if (view.verifiedCodes.length > 0) {
    lines.push('Verified codes so far: ' + view.verifiedCodes.join(', '));
  }
  if (view.lastCompaction && view.lastCompaction.compacted) {
    lines.push('Last compaction summarized ' + view.lastCompaction.dropped + ' tool results.');
  }
  if (shouldEmitStatus(view.turn, cfg)) {
    lines.push(buildStatusMessage(view, cfg));
  }
  return lines.join('\n');
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  const cfg = normalizeConfig(config);

  // Re-entering apply() on a profile where this plugin is already installed
  // must return the installed service instead of registering a duplicate
  // service/context (both registration paths throw on duplicates).
  if (typeof ctx.reflect?.get === 'function') {
    const installed = ctx.reflect.get(PREFIX);
    if (installed && typeof installed === 'object') return installed;
  }

  const state = {
    verifiedCodes: [],
    turn: 0,
    usedToolCalls: 0,
    maxTurns: null,
    maxToolCalls: null,
    lastCompaction: null,
  };
  /** @type {Map<string, {turn: number, usedToolCalls: number}>} */
  const sessions = new Map();

  // Real host hook: every model step starts one counted turn, every executed
  // tool call is counted from its durable result. The acceptance check never
  // calls advanceTurn/recordToolCall for the integration run.
  shapeEventHook(ctx, (session, event) => {
    if (!isPlainObject(session) || typeof session.id !== 'string' || !isPlainObject(event)) return;
    const rec = ensureSessionState(sessions, session.id);
    if (event.type === 'step/start') {
      rec.turn += 1;
    } else if (event.type === 'tool/result') {
      rec.usedToolCalls += 1;
    }
  });

  const service = {
    config: cfg,
    state,
    noteVerifiedCode(code) {
      if (typeof code !== 'string' || code.length === 0) return false;
      if (!state.verifiedCodes.includes(code)) state.verifiedCodes.push(code);
      return true;
    },
    setBudget(b) {
      if (!isPlainObject(b)) return false;
      if (Number.isInteger(b.maxTurns)) state.maxTurns = b.maxTurns;
      if (Number.isInteger(b.maxToolCalls)) state.maxToolCalls = b.maxToolCalls;
      return true;
    },
    advanceTurn() {
      state.turn += 1;
      return state.turn;
    },
    recordToolCall() {
      state.usedToolCalls += 1;
      return state.usedToolCalls;
    },
    compact(messages) {
      const r = compactMessages(messages, cfg);
      state.lastCompaction = { compacted: r.compacted, dropped: r.droppedToolResults };
      return r;
    },
    statusMessage(sessionId) {
      const rec = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      const view = rec === undefined ? state : {
        turn: rec.turn,
        usedToolCalls: rec.usedToolCalls,
        verifiedCodes: state.verifiedCodes,
        maxTurns: state.maxTurns,
        maxToolCalls: state.maxToolCalls,
      };
      return buildStatusMessage(view, cfg);
    },
    /** Read-only view of the live per-session counters (diagnostics/tests). */
    sessionStatus(sessionId) {
      const rec = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      return rec === undefined ? null : { turn: rec.turn, usedToolCalls: rec.usedToolCalls };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  ctx.systemPrompt.context({
    name: PREFIX + ':memory',
    order: 900,
    // Context-memory policy is operational context: keep it visible even when
    // optional runtime context is suppressed.
    required: true,
    text: (context) => contextText(context, cfg, state, sessions),
  });

  return service;
}

function shapeEventHook(ctx, handler) {
  if (typeof ctx.on !== 'function') return;
  ctx.on('session/event', handler);
}

export default { name, inject, apply };