// LOCKED: false
// LOCKED: false
//
// Orchestration extension for a multi-turn ICD-10-CM coding Agent. This plugin
// keeps the native ReAct loop and drives it through three real DSH hooks:
//   agent/pre-step      - counts model steps, enforces turn/time budgets and
//                         injects a model-visible status message every 10 turns.
//   tools/pre-execute   - counts ICD tool calls, enforces the tool-call budget,
//                         blocks the fourth identical call, and applies the
//                         discovery gate before the tool body can accept a code.
//   tools/post-execute  - ingests codes from real navigation/verification tool
//                         results, and records accepted submissions.
// On timeout, model error or a detected stuck loop the accumulated verified
// codes are auto-submitted and the native turn is stopped.
import { randomUUID } from 'node:crypto';

export const name = 'med-orchestration-icd-loop';
export const inject = ['systemPrompt'];

const PREFIX = 'medOrchIcdLoop';
const SERVICE_NAME = `${PREFIX}Service`;
const SECTION_NAME = `${PREFIX}-budget`;
const MAX_TURNS = 200;
const MAX_TOOL_CALLS = 200;
const MAX_ELAPSED_MS = 600000;
const STATUS_EVERY_TURNS = 10;
const STUCK_REPEAT_LIMIT = 3;

const TOOL_CLASSES = Object.freeze({
  navigation: Object.freeze([
    'suggest_candidate_codes',
    'search_alphabetical_index',
    'search_drug_table',
    'search_neoplasm_table',
    'search_external_cause_index',
    'browse_code_children',
  ]),
  verification: Object.freeze(['verify_code_in_tabular']),
  reference: Object.freeze(['lookup_coding_guidelines']),
  submission: Object.freeze(['submit_codes']),
});

const CODE_RE = /^[A-TV-Z][0-9][0-9A-Z](?:\.[0-9A-Z]{1,4})?$/;
const EXTERNAL_CAUSE_RE = /^[TVWXY][0-9]{2}/;
const INJURY_RE = /^[ST][0-9]{2}/;
const PLACE_RE = /^Y92/;

export function classifyTool(toolName) {
  if (typeof toolName !== 'string' || toolName.length === 0) {
    throw new TypeError('toolName must be a non-empty string');
  }
  for (const [cls, names] of Object.entries(TOOL_CLASSES)) {
    if (names.includes(toolName)) return cls;
  }
  return 'unknown';
}

export function isValidCode(code) {
  return typeof code === 'string' && CODE_RE.test(code);
}

export function seventhCharacter(code) {
  if (!isValidCode(code)) return null;
  const body = code.replace('.', '');
  if (body.length < 7) return null;
  return body[6];
}

export function isExternalCauseCode(code) {
  return isValidCode(code) && EXTERNAL_CAUSE_RE.test(code);
}

export function isInjuryCode(code) {
  return isValidCode(code) && INJURY_RE.test(code);
}

export function isPlaceOfOccurrenceCode(code) {
  return isValidCode(code) && PLACE_RE.test(code);
}

export function checkExternalCauseSequence(codes) {
  if (!Array.isArray(codes)) {
    throw new TypeError('codes must be an array');
  }
  const valid = codes.filter(isValidCode);
  const injuries = valid.filter(isInjuryCode);
  const causes = valid.filter(isExternalCauseCode);
  const places = valid.filter(isPlaceOfOccurrenceCode);
  const missing = [];
  if (injuries.length > 0 && causes.length === 0) {
    missing.push('cause-or-event');
  }
  if (injuries.length > 0 && places.length === 0) {
    missing.push('place-of-occurrence');
  }
  const mismatched = [];
  if (injuries.length > 0 && causes.length > 0) {
    const injurySeventh = new Set(
      injuries.map(seventhCharacter).filter((c) => c !== null),
    );
    for (const cause of causes) {
      const sc = seventhCharacter(cause);
      if (sc !== null && injurySeventh.size > 0 && !injurySeventh.has(sc)) {
        mismatched.push(cause);
      }
    }
  }
  return {
    ok: missing.length === 0 && mismatched.length === 0,
    missing,
    mismatchedSeventhCharacter: mismatched,
    suggestedPlaceCode: injuries.length > 0 && places.length === 0 ? 'Y92.9' : null,
  };
}

export function createSessionState(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  return {
    sessionId: options.sessionId ?? randomUUID(),
    startedAt: now(),
    now,
    turns: 0,
    toolCalls: 0,
    discovered: new Set(),
    verified: new Set(),
    submitted: [],
    terminated: null,
    statusMessages: [],
    callSignatures: new Map(),
  };
}

function budgetOf(state) {
  return {
    turnsRemaining: Math.max(0, MAX_TURNS - state.turns),
    toolCallsRemaining: Math.max(0, MAX_TOOL_CALLS - state.toolCalls),
    elapsedMs: state.now() - state.startedAt,
    elapsedRemainingMs: Math.max(0, MAX_ELAPSED_MS - (state.now() - state.startedAt)),
  };
}

function statusText(state) {
  const b = budgetOf(state);
  const verified = [...state.verified].sort().join(', ') || '(none)';
  return `[${PREFIX}] turn ${state.turns}/${MAX_TURNS}; tool calls ${state.toolCalls}/${MAX_TOOL_CALLS}; ` +
    `elapsed ${Math.round(b.elapsedMs / 1000)}s/${MAX_ELAPSED_MS / 1000}s; ` +
    `turns remaining ${b.turnsRemaining}; tool calls remaining ${b.toolCallsRemaining}; ` +
    `verified codes: ${verified}; discovered: ${state.discovered.size}`;
}

/** Terminate a session once, auto-submitting every verified code accumulated so far. */
function blockWithAutoSubmit(state, reason) {
  autoSubmit(state, reason);
  return { allowed: false, reason, statusMessage: null };
}

export function beginTurn(state) {
  if (state.terminated) {
    return { allowed: false, reason: state.terminated, statusMessage: null };
  }
  if (state.turns >= MAX_TURNS) {
    return blockWithAutoSubmit(state, 'max-turns');
  }
  if (state.now() - state.startedAt >= MAX_ELAPSED_MS) {
    return blockWithAutoSubmit(state, 'timeout');
  }
  state.turns += 1;
  let statusMessage = null;
  if (state.turns % STATUS_EVERY_TURNS === 0) {
    statusMessage = statusText(state);
    state.statusMessages.push(statusMessage);
  }
  return { allowed: true, reason: null, statusMessage };
}

export function recordToolCall(state, toolName, args) {
  if (state.terminated) {
    return { allowed: false, reason: state.terminated };
  }
  const cls = classifyTool(toolName);
  if (cls === 'unknown') {
    return { allowed: false, reason: 'unknown-tool' };
  }
  if (state.toolCalls >= MAX_TOOL_CALLS) {
    return blockWithAutoSubmit(state, 'max-tool-calls');
  }
  if (state.now() - state.startedAt >= MAX_ELAPSED_MS) {
    return blockWithAutoSubmit(state, 'timeout');
  }
  const signature = `${toolName}:${JSON.stringify(args ?? null)}`;
  const repeats = (state.callSignatures.get(signature) ?? 0) + 1;
  state.callSignatures.set(signature, repeats);
  if (repeats > STUCK_REPEAT_LIMIT) {
    return blockWithAutoSubmit(state, 'stuck-loop');
  }
  state.toolCalls += 1;
  return { allowed: true, reason: null, toolClass: cls };
}

export function recordToolResult(state, toolName, result) {
  const cls = classifyTool(toolName);
  const codes = Array.isArray(result?.codes) ? result.codes.filter(isValidCode) : [];
  if (cls === 'navigation') {
    for (const c of codes) state.discovered.add(c);
    return { discovered: codes.length };
  }
  if (cls === 'verification') {
    const target = result?.code;
    if (isValidCode(target) && state.discovered.has(target)) {
      state.verified.add(target);
      return { verified: target };
    }
    return { verified: null, rejected: target ?? null };
  }
  return {};
}

export function submitCodes(state, codes) {
  if (!Array.isArray(codes)) {
    throw new TypeError('codes must be an array');
  }
  const rejected = codes.filter((c) => !isValidCode(c) || !state.discovered.has(c));
  const accepted = codes.filter((c) => isValidCode(c) && state.discovered.has(c));
  if (rejected.length === 0) {
    state.submitted = accepted.slice();
    state.terminated = state.terminated ?? 'submitted';
  }
  return { accepted, rejected };
}

export function autoSubmit(state, reason) {
  const codes = [...state.verified].sort();
  state.submitted = codes;
  state.terminated = reason ?? state.terminated ?? 'auto-submit';
  return { submitted: codes, reason: state.terminated };
}

// ---------------------------------------------------------------------------
// Real tool-result parsing. A DSH tool result exposes its structured value and
// rendered content blocks; both are read so the gate works for tools with and
// without an output schema.
// ---------------------------------------------------------------------------

function resultJsonValues(result) {
  const values = [];
  if (result && result.value !== undefined && result.value !== null) values.push(result.value);
  if (result && Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        try {
          values.push(JSON.parse(block.text));
        } catch {
          // Non-JSON rendered text carries no structured codes.
        }
      }
    }
  }
  return values;
}

function codesFromValue(value) {
  const codes = [];
  if (value && typeof value === 'object') {
    if (Array.isArray(value.codes)) codes.push(...value.codes);
    if (Array.isArray(value.accepted)) codes.push(...value.accepted);
    if (typeof value.code === 'string') codes.push(value.code);
  }
  return codes.filter(isValidCode);
}

function runtimeContextMessage(text) {
  return {
    id: `medOrchIcdLoop-status-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: `${PREFIX}-runtime-context`,
      form: 'snapshot',
      sections: [{ name: SECTION_NAME, text }],
    },
  };
}

export function apply(ctx, config = {}) {
  const sessions = new Map();

  const service = {
    start(sessionId) {
      const state = createSessionState({ sessionId });
      sessions.set(state.sessionId, state);
      return state;
    },
    get(sessionId) {
      return sessions.get(sessionId) ?? null;
    },
    beginTurn,
    recordToolCall,
    recordToolResult,
    submitCodes,
    autoSubmit,
    checkExternalCauseSequence,
    budget(sessionId) {
      const s = sessions.get(sessionId);
      return s ? budgetOf(s) : null;
    },
    limits: Object.freeze({
      maxTurns: MAX_TURNS,
      maxToolCalls: MAX_TOOL_CALLS,
      maxElapsedMs: MAX_ELAPSED_MS,
      statusEveryTurns: STATUS_EVERY_TURNS,
      stuckRepeatLimit: STUCK_REPEAT_LIMIT,
    }),
  };

  ctx.provide(SERVICE_NAME, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: () => {
        const lines = [
          `Tool-call budget: at most ${MAX_TURNS} turns, ${MAX_TOOL_CALLS} tool calls, ${MAX_ELAPSED_MS / 1000}s per sample.`,
          'Navigation tools populate the discovery set; verification and submission accept only discovered codes.',
          'External cause sequencing: cause/event code first, then place of occurrence (Y92.9 if unstated), then match the 7th character to the injury code.',
        ];
        return lines.join('\n');
      },
    });
  }

  /** Resolve the live session state for one real Agent, creating it lazily. */
  function stateOf(agent) {
    if (!agent) return null;
    const id = agent.id ?? (agent.session && agent.session.id);
    if (!id) return null;
    return service.get(id) ?? service.start(id);
  }

  function classOf(toolName) {
    try {
      return classifyTool(toolName);
    } catch {
      return 'unknown';
    }
  }

  function discoveryGate(state, cls, args) {
    if (cls === 'verification') {
      const code = args && typeof args === 'object' ? args.code : undefined;
      if (isValidCode(code) && !state.discovered.has(code)) {
        return `medOrchIcdLoop: verification denied — code ${code} was not discovered by a navigation tool. ` +
          'Search the Alphabetical Index (or another navigation tool) before verifying.';
      }
      return null;
    }
    if (cls === 'submission') {
      const codes = args && Array.isArray(args.codes) ? args.codes : [];
      const undiscovered = codes.filter((code) => !isValidCode(code) || !state.discovered.has(code));
      if (undiscovered.length > 0) {
        return `medOrchIcdLoop: submission rejected — undiscovered code(s): ${undiscovered.join(', ')}. ` +
          'Only codes returned by an earlier navigation tool may be submitted.';
      }
    }
    return null;
  }

  // Real model-step layer: count admitted steps, enforce the turn/time budget,
  // and inject the turn-10 (and every 10th turn) status into model-visible
  // runtime context. A terminated session never rejects the native step: the
  // tool layer refuses further ICD work and the turn ends on the model's final
  // message, so the host still observes a completed turn.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const state = stateOf(agent);
    if (!state) return next();
    const decision = await next();
    if (!decision || decision.kind === 'reject' || (signal && signal.aborted)) return decision;
    const turn = service.beginTurn(state);
    if (!turn.allowed) return decision;
    if (!turn.statusMessage) return decision;
    return {
      ...decision,
      messages: [...(decision.messages ?? []), runtimeContextMessage(turn.statusMessage)],
    };
  });

  // Real tool layer: budget, stuck-loop and discovery gating run before the
  // tool body, so an undiscovered code can never reach the accepting tool.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const state = stateOf(exec.agent);
    const cls = classOf(exec.name);
    if (!state || cls === 'unknown') return next();
    const call = service.recordToolCall(state, exec.name, exec.arguments);
    if (!call.allowed) {
      return {
        kind: 'deny',
        reason: `medOrchIcdLoop: tool call refused (${call.reason}); ` +
          `budget used: ${state.turns}/${MAX_TURNS} turns, ${state.toolCalls}/${MAX_TOOL_CALLS} tool calls.`,
      };
    }
    const gate = discoveryGate(state, cls, exec.arguments);
    if (gate) return { kind: 'deny', reason: gate };
    return next();
  });

  // Real result layer: ingest navigation codes into the discovery set, record
  // verified codes, and record accepted submissions.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (!decision || decision.kind === 'block' || result.isError) return decision;
    const state = stateOf(exec.agent);
    if (!state) return decision;
    const cls = classOf(exec.name);
    const args = exec.arguments;
    const values = resultJsonValues(result);
    if (cls === 'navigation') {
      const codes = [...new Set(values.flatMap(codesFromValue))];
      if (codes.length > 0) service.recordToolResult(state, exec.name, { codes });
    } else if (cls === 'verification') {
      const fromResult = values
        .map((value) => (value && typeof value === 'object' ? value.code : undefined))
        .find(isValidCode);
      const code = fromResult ?? (args && typeof args === 'object' ? args.code : undefined);
      if (isValidCode(code)) service.recordToolResult(state, exec.name, { code });
    } else if (cls === 'submission') {
      const accepted = [...new Set(values.flatMap(codesFromValue))];
      const codes = accepted.length > 0
        ? accepted
        : (args && Array.isArray(args.codes) ? args.codes.filter(isValidCode) : []);
      if (codes.length > 0) service.submitCodes(state, codes);
    }
    return decision;
  });

  // Terminal model failure: auto-submit the partial result before the turn ends.
  ctx.on('agent/request-error', async ({ agent }, next) => {
    const decision = await next();
    const state = agent ? service.get(agent.id) : null;
    if (state && state.terminated === null && decision === undefined) {
      service.autoSubmit(state, 'model-error');
    }
    return decision;
  });

  return service;
}

export default { name, inject, apply };