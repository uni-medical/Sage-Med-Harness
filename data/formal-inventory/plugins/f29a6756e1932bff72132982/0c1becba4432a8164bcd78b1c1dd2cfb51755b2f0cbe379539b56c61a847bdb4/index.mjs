// LOCKED: false
// LOCKED: false
/**
 * DiscoveryAgent director orchestration as a host mechanism (Entry role: orchestration).
 *
 * This module is a pure extension of the profile: it never replaces the native
 * agent loop, the tool executor, or the AgentFactory. It keeps the paper's
 * director decisions (Methods 4.2 "director" / 4.4 "context compaction" and the
 * outer round plan) as executable behaviour on top of the real host turn:
 *
 *  - a director turn is a rationale plus exactly one `<agent>TOOL>QUERY</agent>`
 *    dispatch (or `<<STOP>>`);
 *  - one dispatch drives one real host tool call through `ctx.tools.execute`,
 *    i.e. the tool comes from `ctx.tools.definitions(agent)` and settles through
 *    the deployment's own executor;
 *  - the dispatch is materialized where a tool call can legally live: the
 *    director decision is staged when the model step stops, and inside the step
 *    the plugin reopens it advertises the staged query as an assistant tool call,
 *    appends `tool/call`, executes it, and appends `tool/result`. A host tool
 *    lifecycle therefore balances inside one open step instead of being
 *    back-dated into a closed one, and the deployment's Session log stays
 *    replayable (`tool/call` cannot be written outside an open turn and step);
 *  - the settled report is written back into the director's model-visible
 *    context, so the next model request continues from real evidence;
 *  - a multiple/unknown/ill-formed dispatch executes nothing and receives a
 *    readable correction before the round continues;
 *  - the per-round query budget and `<<STOP>>` truncate execution and stop
 *    reopening the turn;
 *  - the director context is compacted (threshold, or the host's
 *    CONTEXT_WINDOW_EXCEEDED fallback) into a summary that keeps the
 *    hypothesis, earlier results, and outstanding next steps;
 *  - each outer round resets the director context and re-injects accumulated
 *    memory plus the round's hypothesis.
 *
 * Host session history is never rewritten: compaction replaces only the
 * director-context node this plugin owns.
 */

export const name = 'discoveryagent-director-orchestration';

export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'discoveryagentOrchestration';
/**
 * Producer-owned source kind for plugin-authored context messages. The Session
 * format retires the wrapper `{kind: 'plugin'}` shape (`assertV4MessageSources`
 * rejects it before adoption), so attribution names the producer instead.
 */
const PRODUCER_KIND = `plugin:${name}`;
const SECTION_NAME = `${PREFIX}.director`;
const STOP_TOKEN = '<<STOP>>';
const DISPATCH_RE = /<agent>([\s\S]*?)<\/agent>/g;

const DEFAULTS = {
  queryBudgetPerRound: 10,
  compactionThresholdChars: 24000,
  keepRecentTurns: 2,
  maxRounds: 8,
  hypotheses: [],
};

function normalizeConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const out = { ...DEFAULTS };
  if (Number.isInteger(cfg.queryBudgetPerRound) && cfg.queryBudgetPerRound > 0) {
    out.queryBudgetPerRound = cfg.queryBudgetPerRound;
  }
  if (Number.isInteger(cfg.compactionThresholdChars) && cfg.compactionThresholdChars > 0) {
    out.compactionThresholdChars = cfg.compactionThresholdChars;
  }
  if (Number.isInteger(cfg.keepRecentTurns) && cfg.keepRecentTurns >= 0) {
    out.keepRecentTurns = cfg.keepRecentTurns;
  }
  if (Number.isInteger(cfg.maxRounds) && cfg.maxRounds > 0) {
    out.maxRounds = cfg.maxRounds;
  }
  if (Array.isArray(cfg.hypotheses)) {
    out.hypotheses = cfg.hypotheses.filter((item) => typeof item === 'string');
  }
  return out;
}

/**
 * Parse a director turn. Returns { rationale, agent, query, stop, error }.
 * Exactly one <agent>...</agent> dispatch is allowed unless stop is set.
 */
export function parseDirectorTurn(text) {
  if (typeof text !== 'string') {
    return { rationale: '', agent: null, query: null, stop: false, error: 'non-string input' };
  }
  const stop = text.includes(STOP_TOKEN);
  const matches = [...text.matchAll(DISPATCH_RE)];
  const rationale = text.replace(DISPATCH_RE, '').replace(STOP_TOKEN, '').trim();
  if (matches.length === 0) {
    return { rationale, agent: null, query: null, stop, error: stop ? null : 'no dispatch' };
  }
  if (matches.length > 1) {
    return { rationale, agent: null, query: null, stop, error: 'multiple dispatches' };
  }
  const inner = matches[0][1];
  const sep = inner.indexOf('>');
  if (sep === -1) {
    return { rationale, agent: null, query: null, stop, error: 'malformed dispatch' };
  }
  const agent = inner.slice(0, sep).trim();
  const query = inner.slice(sep + 1).trim();
  if (!agent || !query) {
    return { rationale, agent: null, query: null, stop, error: 'empty agent or query' };
  }
  return { rationale, agent, query, stop, error: null };
}

/**
 * Decide whether the round should continue.
 * Returns { action: 'dispatch'|'stop'|'budget-exhausted'|'invalid', reason }.
 */
export function decideRoundStep(state, turn) {
  const s = state && typeof state === 'object' ? state : {};
  const used = Number.isInteger(s.queriesUsed) ? s.queriesUsed : 0;
  const budget = Number.isInteger(s.queryBudget) ? s.queryBudget : DEFAULTS.queryBudgetPerRound;
  const parsed = turn && typeof turn === 'object' ? turn : parseDirectorTurn(turn);
  if (parsed.stop) {
    return { action: 'stop', reason: 'director emitted stop token' };
  }
  if (parsed.error) {
    return { action: 'invalid', reason: parsed.error };
  }
  if (used >= budget) {
    return { action: 'budget-exhausted', reason: `query budget ${budget} reached` };
  }
  return { action: 'dispatch', reason: `dispatch to ${parsed.agent}` };
}

/**
 * Build a compaction summary from prior turns. Deterministic: no model call.
 * Preserves hypothesis, results so far, and outstanding next steps.
 */
export function buildCompactionSummary({ hypothesis, turns, nextSteps }) {
  const list = Array.isArray(turns) ? turns : [];
  const results = list
    .filter((t) => t && typeof t.report === 'string' && t.report.trim())
    .map((t) => `- [${t.agent || 'agent'}] ${t.report.trim()}`);
  const steps = Array.isArray(nextSteps) ? nextSteps.filter((x) => typeof x === 'string' && x.trim()) : [];
  const lines = [];
  lines.push('## Hypothesis');
  lines.push(typeof hypothesis === 'string' && hypothesis.trim() ? hypothesis.trim() : '(none recorded)');
  lines.push('');
  lines.push('## Results so far');
  lines.push(results.length ? results.join('\n') : '(no results recorded)');
  lines.push('');
  lines.push('## Outstanding next steps');
  lines.push(steps.length ? steps.map((x) => `- ${x.trim()}`).join('\n') : '(none recorded)');
  return lines.join('\n');
}

/**
 * Decide whether compaction should fire.
 * Returns { compact: boolean, reason }.
 */
export function shouldCompact({ contextChars, thresholdChars, overflowError }) {
  const chars = Number.isFinite(contextChars) ? contextChars : 0;
  const threshold = Number.isFinite(thresholdChars) && thresholdChars > 0 ? thresholdChars : DEFAULTS.compactionThresholdChars;
  if (overflowError) {
    return { compact: true, reason: 'context-overflow fallback' };
  }
  if (chars >= threshold) {
    return { compact: true, reason: `context ${chars} >= threshold ${threshold}` };
  }
  return { compact: false, reason: 'below threshold' };
}

/**
 * Apply compaction to a turn list: keep the last N turns, summarize the rest.
 * Returns { summary, keptTurns, droppedCount }.
 */
export function compactTurns({ hypothesis, turns, keepRecentTurns, nextSteps }) {
  const list = Array.isArray(turns) ? turns : [];
  const keep = Number.isInteger(keepRecentTurns) && keepRecentTurns >= 0 ? keepRecentTurns : DEFAULTS.keepRecentTurns;
  const cut = Math.max(0, list.length - keep);
  const dropped = list.slice(0, cut);
  const kept = list.slice(cut);
  const summary = buildCompactionSummary({ hypothesis, turns: dropped, nextSteps });
  return { summary, keptTurns: kept, droppedCount: dropped.length };
}

/**
 * Plan the outer loop: reset conversation each round, re-inject memory + hypothesis.
 * Returns an array of round descriptors.
 */
export function planRounds({ rounds, memory, hypotheses }) {
  const n = Number.isInteger(rounds) && rounds > 0 ? rounds : DEFAULTS.maxRounds;
  const mem = typeof memory === 'string' ? memory : '';
  const hyps = Array.isArray(hypotheses) ? hypotheses : [];
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push({
      round: i,
      resetConversation: true,
      memory: mem,
      hypothesis: typeof hyps[i] === 'string' ? hyps[i] : null,
    });
  }
  return out;
}

/**
 * Build the director prompt section text.
 */
export function buildDirectorPrompt({ queryBudget, stopToken }) {
  const budget = Number.isInteger(queryBudget) && queryBudget > 0 ? queryBudget : DEFAULTS.queryBudgetPerRound;
  const stop = typeof stopToken === 'string' && stopToken ? stopToken : STOP_TOKEN;
  return [
    'You are the director agent for a single research round.',
    'For each step, output a short natural-language rationale, then exactly one tool-agent dispatch:',
    '<agent>AGENT_NAME>QUERY_TEXT</agent>',
    `You may dispatch at most ${budget} queries this round.`,
    `When the hypothesis is sufficiently explored, emit ${stop} and stop dispatching.`,
    'Each tool agent returns a natural-language report that is appended to your context.',
  ].join('\n');
}

/**
 * Create the orchestration service object.
 */
export function createOrchestrationService(config) {
  const cfg = normalizeConfig(config);
  return {
    config: cfg,
    parseDirectorTurn,
    decideRoundStep,
    shouldCompact,
    compactTurns,
    buildCompactionSummary,
    planRounds,
    buildDirectorPrompt,
    newRoundState(round) {
      return {
        round: Number.isInteger(round) ? round : 0,
        queriesUsed: 0,
        queryBudget: cfg.queryBudgetPerRound,
        stopped: false,
        turns: [],
      };
    },
    recordTurn(state, turn) {
      const s = state && typeof state === 'object' ? state : this.newRoundState(0);
      const parsed = turn && typeof turn === 'object' ? turn : parseDirectorTurn(turn);
      if (parsed.error) {
        return { ...s, lastError: parsed.error };
      }
      if (parsed.stop) {
        return { ...s, stopped: true };
      }
      return {
        ...s,
        queriesUsed: (Number.isInteger(s.queriesUsed) ? s.queriesUsed : 0) + 1,
        turns: [...(Array.isArray(s.turns) ? s.turns : []), { agent: parsed.agent, query: parsed.query }],
      };
    },
  };
}

/* ── director driving layer ──────────────────────────────────────────────
 * Everything below only *extends* the host turn: it listens to the native
 * driving hooks, asks the native tool service to execute one dispatch, writes
 * the settled report back into the director context, and reopens the turn by
 * injecting one driver message. It never replaces agent-loop, tools, or the
 * AgentFactory.
 */

const MAX_INVALID_FEEDBACKS = 2;
const CONTEXT_WINDOW_EXCEEDED = 'CONTEXT_WINDOW_EXCEEDED';
const DISPATCH_FORMAT = '<agent>TOOL>QUERY</agent>';
const ID_PREFIX = `${PREFIX}-driver`;
const OVERFLOW_RE = /context[^.]{0,48}(overflow|too long|too large|window|length)/i;

/** Flatten model content blocks into the text the director reads as evidence. */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
}

/** A host user message carrying director-visible text. */
export function userMessage(id, text) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

/**
 * The assistant message that carries one director dispatch as a real tool call.
 * The director decided the dispatch, so the plugin advertises it in exactly the
 * shape the host tool executor and the Session log require: a tool-call block
 * whose id, name, and arguments are what the following `tool/call` records.
 */
export function dispatchAssistantMessage({ id, tool, query, callId, argumentsText, provider, model }) {
  const name = typeof tool === 'string' && tool ? tool : 'tool';
  return {
    id,
    role: 'assistant',
    content: [
      { type: 'text', text: `[director] dispatch ${name}: ${String(query === undefined ? '' : query)}` },
      { type: 'tool-call', id: callId, name, arguments: String(argumentsText) },
    ],
    // An assistant message is admitted only as model output, so the
    // transcription carries the identity of the model whose director turn
    // produced this dispatch.
    source: {
      kind: 'model',
      provider: typeof provider === 'string' && provider ? provider : 'unknown',
      model: typeof model === 'string' && model ? model : 'unknown',
    },
  };
}

/** The tool-role message that answers one materialized dispatch. */
export function dispatchResultMessage({ id, callId, report, isError }) {
  const text = typeof report === 'string' && report ? report : String(report === undefined ? '' : report);
  return {
    id,
    role: 'tool',
    toolCallId: callId,
    isError: Boolean(isError),
    source: { kind: 'tool', callId },
    content: [{ type: 'text', text }],
  };
}

/**
 * Build the argument object for one dispatch.
 * A `command`-style tool receives the query as its command (plus the required
 * short description); any other tool receives the query in its single required
 * string property. Returns { ok: true, arguments } or { ok: false, reason }.
 */
export function buildToolArguments(definition, query) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    return { ok: false, reason: 'empty query' };
  }
  const toolName = definition && typeof definition.name === 'string' ? definition.name : 'tool';
  const parameters = definition && typeof definition === 'object' ? definition.parameters : undefined;
  const properties =
    parameters && typeof parameters === 'object' && parameters.properties && typeof parameters.properties === 'object'
      ? parameters.properties
      : {};
  const required = parameters && Array.isArray(parameters.required)
    ? parameters.required.filter((key) => typeof key === 'string')
    : [];
  if (properties.command && typeof properties.command === 'object') {
    return {
      ok: true,
      arguments: { command: query, description: `director dispatch to ${toolName}`.slice(0, 160) },
    };
  }
  const stringProps = Object.keys(properties).filter((key) => {
    const property = properties[key];
    if (property === undefined) return true;
    if (typeof property !== 'object' || property === null) return false;
    return property.type === undefined || property.type === 'string';
  });
  const target =
    stringProps.length === 1
      ? stringProps[0]
      : required.length === 1 && stringProps.includes(required[0])
        ? required[0]
        : undefined;
  if (target === undefined) {
    return { ok: false, reason: `tool "${toolName}" has no single string argument for a dispatch query` };
  }
  return { ok: true, arguments: { [target]: query } };
}

/**
 * Render the director's model-visible context node: queries used, accumulated
 * memory, hypothesis, results (verbatim, or compacted), and next steps.
 */
export function buildDirectorContext({
  hypothesis,
  memory,
  turns,
  nextSteps,
  queriesUsed,
  queryBudget,
  compaction,
}) {
  const used = Number.isInteger(queriesUsed) ? queriesUsed : 0;
  const budget = Number.isInteger(queryBudget) && queryBudget > 0 ? queryBudget : DEFAULTS.queryBudgetPerRound;
  const list = Array.isArray(turns) ? turns.filter((turn) => turn && typeof turn === 'object') : [];
  const steps = Array.isArray(nextSteps) ? nextSteps.filter((step) => typeof step === 'string' && step.trim()) : [];
  const render = (turn) => `- [${turn.agent || 'agent'}] ${String(turn.report === undefined ? '' : turn.report).trim()}`;
  const lines = [`[director context] queries used ${used}/${budget}`];
  if (typeof memory === 'string' && memory.trim()) {
    lines.push('', '## Accumulated memory', memory.trim());
  }
  lines.push('', '## Hypothesis', typeof hypothesis === 'string' && hypothesis.trim() ? hypothesis.trim() : '(none recorded)');
  if (compaction && typeof compaction.summary === 'string' && compaction.summary) {
    lines.push('', `## Compacted earlier results (${compaction.reason || 'compaction threshold'})`, compaction.summary);
    const kept = Array.isArray(compaction.keptTurns) ? compaction.keptTurns : [];
    lines.push('', '## Recent results kept verbatim');
    lines.push(kept.length ? kept.map(render).join('\n') : '(no recent results)');
  } else {
    lines.push('', '## Results so far');
    lines.push(list.length ? list.map(render).join('\n') : '(no results yet)');
  }
  lines.push('', '## Outstanding next steps');
  lines.push(steps.length ? steps.map((step) => `- ${step.trim()}`).join('\n') : '(none recorded)');
  return lines.join('\n');
}

/** One-line instruction that reopens the turn after a settled dispatch. */
export function driverInstruction({ round, queriesUsed, queryBudget }) {
  const used = Number.isInteger(queriesUsed) ? queriesUsed : 0;
  const budget = Number.isInteger(queryBudget) && queryBudget > 0 ? queryBudget : DEFAULTS.queryBudgetPerRound;
  const roundNumber = Number.isInteger(round) ? round + 1 : 1;
  return [
    `[director] Round ${roundNumber}: the dispatched tool report is in your context.`,
    `Reply with a short rationale and then exactly one ${DISPATCH_FORMAT} dispatch, or emit ${STOP_TOKEN} to end the round.`,
    `Queries used ${used}/${budget} (${Math.max(0, budget - used)} left).`,
  ].join(' ');
}

/** Correction injected when a director turn cannot be executed. */
export function dispatchFeedback({ reason, available, queriesUsed, queryBudget }) {
  const used = Number.isInteger(queriesUsed) ? queriesUsed : 0;
  const budget = Number.isInteger(queryBudget) && queryBudget > 0 ? queryBudget : DEFAULTS.queryBudgetPerRound;
  const names = Array.isArray(available) && available.length ? available.slice(0, 12).join(', ') : '(none registered)';
  return [
    `[director] Invalid dispatch (${reason}): nothing was executed.`,
    `A director turn must contain a short rationale and then exactly one ${DISPATCH_FORMAT} dispatch, or ${STOP_TOKEN} to end the round.`,
    `Available tool agents: ${names}. Queries used ${used}/${budget}.`,
  ].join(' ');
}

/** Round-start context: resets the in-round view and re-injects memory + hypothesis. */
export function roundStartContext({ round, maxRounds, memory, hypothesis, nextSteps, queryBudget }) {
  const roundNumber = Number.isInteger(round) ? round + 1 : 1;
  const limit = Number.isInteger(maxRounds) && maxRounds > 0 ? maxRounds : DEFAULTS.maxRounds;
  const budget = Number.isInteger(queryBudget) && queryBudget > 0 ? queryBudget : DEFAULTS.queryBudgetPerRound;
  const steps = Array.isArray(nextSteps) ? nextSteps.filter((step) => typeof step === 'string' && step.trim()) : [];
  return [
    `[director context] round ${roundNumber}/${limit} starts; the in-round context was reset.`,
    '',
    '## Accumulated memory',
    typeof memory === 'string' && memory.trim() ? memory.trim() : '(no memory recorded yet)',
    '',
    '## Round hypothesis',
    typeof hypothesis === 'string' && hypothesis.trim() ? hypothesis.trim() : '(no hypothesis selected for this round)',
    '',
    '## Outstanding next steps',
    steps.length ? steps.map((step) => `- ${step.trim()}`).join('\n') : '(none recorded)',
    '',
    `Dispatch at most ${budget} queries this round and emit ${STOP_TOKEN} when the hypothesis is sufficiently explored.`,
  ].join('\n');
}

/** The round-start text is a director context node, so it reuses the same shape. */
function roundContextNode(st, chosen, config) {
  return roundStartContext({
    round: st.roundIndex,
    maxRounds: config.maxRounds,
    memory: chosen.memory,
    hypothesis: chosen.hypothesis,
    nextSteps: st.nextSteps,
    queryBudget: config.queryBudgetPerRound,
  });
}

/**
 * Install the live director on a Context: real tools, real Session, real turn.
 * The native agent loop keeps owning turns, requests, and tool batches.
 */
function installDirector(ctx, service) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') return;
  const cfg = service.config;
  const states = new WeakMap();
  const lastAssistant = new WeakMap();

  const newState = () => ({
    turn: null,
    roundIndex: 0,
    round: service.newRoundState(0),
    hypothesis: null,
    memory: '',
    nextSteps: [],
    contextSeq: null,
    contextBaseChars: 0,
    overflow: false,
    dispatches: 0,
    invalidFeedbacks: 0,
    handledSeq: -1,
    pending: null,
  });

  const stateOf = (agent) => {
    let state = states.get(agent);
    if (state === undefined) {
      state = newState();
      states.set(agent, state);
    }
    return state;
  };

  const toolNames = (agent) => {
    try {
      const definitions = ctx.tools.definitions(agent);
      return Array.isArray(definitions)
        ? definitions.map((definition) => definition && definition.name).filter((toolName) => typeof toolName === 'string')
        : [];
    } catch (error) {
      return [];
    }
  };

  /** Measure the director context the way the compaction threshold expects. */
  const measuredChars = (state) => {
    const turns = Array.isArray(state.round.turns) ? state.round.turns : [];
    const body = turns.reduce((total, turn) => total + String(turn.report === undefined ? '' : turn.report).length + 16, 0);
    return state.contextBaseChars + body + state.memory.length;
  };

  /** Commit the director context node; replace the previous one so it cannot pile up. */
  const commitContext = (state, session, text) => {
    const id = `${ID_PREFIX}-context-${state.roundIndex}-${state.dispatches}-${state.handledSeq}`;
    const message = userMessage(id, text);
    try {
      if (state.contextSeq === null) {
        state.contextSeq = session.append('user/message', message, { surfaceOp: 'append' }).seq;
      } else {
        const previous = state.contextSeq;
        state.contextSeq = session.append('user/message', message, {
          surfaceOp: { op: 'replace', startSeq: previous, endSeq: previous },
          sourceEventSeqs: [previous],
        }).seq;
      }
      return true;
    } catch (error) {
      // A rejected replacement must not break the turn: fall back to a fresh
      // appended node and keep the full text in the injected driver message.
      state.contextSeq = null;
      return false;
    }
  };

  const appendUser = (session, id, text) => {
    try {
      session.append('user/message', userMessage(id, text), { surfaceOp: 'append' });
      return true;
    } catch (error) {
      return false;
    }
  };

  /** Close the round and carry its outcome into the accumulated memory. */
  const finishRound = (state, reason) => {
    const turns = Array.isArray(state.round.turns) ? state.round.turns : [];
    const summary = service.buildCompactionSummary({
      hypothesis: state.hypothesis,
      turns,
      nextSteps: state.nextSteps,
    });
    const block = `### Round ${state.roundIndex + 1} ended (${reason})\n${summary}`;
    state.memory = state.memory ? `${state.memory}\n\n${block}` : block;
    state.roundIndex += 1;
    state.round = service.newRoundState(state.roundIndex);
    state.contextBaseChars = 0;
    state.invalidFeedbacks = 0;
    state.overflow = false;
    state.pending = null;
  };

  /** Reset the in-round state and select this round's memory + hypothesis. */
  const resetRound = (state) => {
    const plan = service.planRounds({
      rounds: cfg.maxRounds,
      memory: state.memory,
      hypotheses: cfg.hypotheses,
    });
    const index = Math.min(state.roundIndex, Math.max(0, plan.length - 1));
    const chosen = plan[index] || {
      round: state.roundIndex,
      resetConversation: true,
      memory: state.memory,
      hypothesis: null,
    };
    state.hypothesis = typeof chosen.hypothesis === 'string' ? chosen.hypothesis : null;
    state.nextSteps = state.hypothesis ? [`explore the round hypothesis: ${state.hypothesis}`] : [];
    state.round = service.newRoundState(state.roundIndex);
    state.contextBaseChars = 0;
    state.invalidFeedbacks = 0;
    state.overflow = false;
    state.dispatches = 0;
    state.pending = null;
    return chosen;
  };

  /** Reject a turn without executing anything, then hand the correction back. */
  const rejectTurn = (agent, state, turn, reason) => {
    state.round = service.recordTurn(state.round, { error: reason, stop: false });
    state.invalidFeedbacks += 1;
    const budget = Number.isInteger(state.round.queryBudget) ? state.round.queryBudget : cfg.queryBudgetPerRound;
    const text = dispatchFeedback({
      reason,
      available: toolNames(agent),
      queriesUsed: state.round.queriesUsed,
      queryBudget: budget,
    });
    if (state.invalidFeedbacks > MAX_INVALID_FEEDBACKS) {
      finishRound(state, `invalid dispatch: ${reason}`);
      return;
    }
    appendUser(agent.session, `${ID_PREFIX}-invalid-${turn}-${state.handledSeq}-${state.invalidFeedbacks}`, text);
    try {
      agent.inject(userMessage(`${ID_PREFIX}-reject-${turn}-${state.handledSeq}-${state.invalidFeedbacks}`,
        driverInstruction({ round: state.roundIndex, queriesUsed: state.round.queriesUsed, queryBudget: budget })));
    } catch (error) {
      finishRound(state, 'the host refused to reopen the turn');
    }
  };

  /**
   * Validate one director dispatch and stage it for the step it reopens.
   * Nothing executes here: `agent/turn-stopping` fires after the model step has
   * already ended, so a tool call written from that hook would land outside an
   * open turn/step and make the stored Session unreplayable.
   */
  const stageDispatch = (agent, state, turn, step, parsed) => {
    const definitions = typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions(agent) : [];
    const definition = (Array.isArray(definitions) ? definitions : []).find(
      (item) => item && item.name === parsed.agent,
    );
    if (definition === undefined) {
      rejectTurn(agent, state, turn, `unknown dispatch target "${parsed.agent}"`);
      return;
    }
    const built = buildToolArguments(definition, parsed.query);
    if (!built.ok) {
      rejectTurn(agent, state, turn, built.reason);
      return;
    }
    // The query consumes one unit of the round budget before it executes.
    state.round = service.recordTurn(state.round, parsed);
    state.dispatches += 1;
    const budget = Number.isInteger(state.round.queryBudget) ? state.round.queryBudget : cfg.queryBudgetPerRound;
    state.pending = {
      turn,
      step: Number.isInteger(step) ? step : 0,
      tool: parsed.agent,
      query: parsed.query,
      argumentsText: JSON.stringify(built.arguments),
      callId: `${ID_PREFIX}-call-${turn}-${state.handledSeq}-${state.dispatches}`,
    };
    try {
      agent.inject(userMessage(
        `${ID_PREFIX}-next-${turn}-${state.handledSeq}-${state.dispatches}`,
        driverInstruction({ round: state.roundIndex, queriesUsed: state.round.queriesUsed, queryBudget: budget }),
      ));
    } catch (error) {
      state.pending = null;
      finishRound(state, 'the host refused to reopen the turn');
    }
  };

  /**
   * Execute one staged dispatch inside the reopened step. The advertised
   * assistant tool call, the `tool/call` record, the real execution, and the
   * `tool/result` record all live in the same open step, which is the only
   * shape the host Session format accepts.
   */
  const materializeDispatch = async (agent, state, session, turn, step, signal) => {
    const pending = state.pending;
    state.pending = null; // claim once: a retried request never re-executes
    const { tool, query, argumentsText, callId } = pending;
    const identity = modelIdentity(session);
    let callSeq = null;
    try {
      session.append('assistant/message', {
        turn,
        step,
        stream: [],
        message: dispatchAssistantMessage({
          id: `${ID_PREFIX}-dispatch-${turn}-${step}-${state.dispatches}`,
          tool,
          query,
          callId,
          argumentsText,
          provider: identity.provider,
          model: identity.model,
        }),
      }, { surfaceOp: 'append' });
      callSeq = session.append('tool/call', { turn, step, callId, name: tool, arguments: argumentsText }).seq;
    } catch (error) {
      // An advertised call must never stay unresolved: rejecting the request
      // hands the step to the loop's own tool recovery, which repairs the log.
      throw error;
    }
    let report = '';
    let isError = false;
    let concluded = false;
    const contexts = [];
    try {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: tool, arguments: argumentsText }],
        signal,
        agent,
      });
      const results = batch && Array.isArray(batch.results) ? batch.results : [];
      const settled = results.find((item) => item && item.callId === callId) || results[0];
      const result = settled && settled.result ? settled.result : undefined;
      report = textOfContent(result && result.content).trim();
      isError = Boolean(result && result.isError);
      concluded = Boolean(batch && batch.concluded);
      if (isError && isOverflow(result)) state.overflow = true;
      if (batch && Array.isArray(batch.additionalContexts)) contexts.push(...batch.additionalContexts);
    } catch (error) {
      isError = true;
      report = `tool execution failed: ${errorMessage(error)}`;
    }
    if (!report) report = isError ? '(the tool failed without a report)' : '(the tool returned no report)';
    session.append('tool/result', {
      turn,
      step,
      message: dispatchResultMessage({
        id: `${ID_PREFIX}-result-${turn}-${step}-${state.dispatches}`,
        callId,
        report,
        isError,
      }),
    }, callSeq === null
      // `sourceEventSeqs` must never be an empty array, so it is only cited
      // when the call record really exists.
      ? { surfaceOp: 'append' }
      : { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
    for (let index = 0; index < contexts.length; index += 1) {
      try {
        session.append('user/message', withProducerSource(contexts[index]), { surfaceOp: 'append' });
      } catch (error) {
        // Deferred tool context is advisory; never fail the dispatch for it.
      }
    }

    const turns = Array.isArray(state.round.turns) ? state.round.turns.slice() : [];
    if (turns.length > 0) {
      turns[turns.length - 1] = { ...turns[turns.length - 1], report, isError };
    } else {
      turns.push({ agent: tool, query, report, isError });
    }
    state.round = { ...state.round, turns };

    const gate = service.shouldCompact({
      contextChars: measuredChars(state),
      thresholdChars: cfg.compactionThresholdChars,
      overflowError: state.overflow,
    });
    const compaction = gate.compact
      ? {
          ...service.compactTurns({
            hypothesis: state.hypothesis,
            turns,
            keepRecentTurns: cfg.keepRecentTurns,
            nextSteps: state.nextSteps,
          }),
          reason: gate.reason,
        }
      : undefined;
    const text = buildDirectorContext({
      hypothesis: state.hypothesis,
      memory: state.memory,
      turns,
      nextSteps: state.nextSteps,
      queriesUsed: state.round.queriesUsed,
      queryBudget: state.round.queryBudget,
      compaction,
    });
    commitContext(state, session, text);
    if (compaction !== undefined) {
      state.contextBaseChars = text.length;
      state.overflow = false;
    }
    if (concluded) finishRound(state, 'the tool batch concluded the turn');
  };

  /** Keep host-supplied context messages admissible: the retired wrapper kind
   *  would abort the whole Session persist, so attribution is replaced. */
  const withProducerSource = (message) => {
    if (!message || typeof message !== 'object') return message;
    const source = message.source;
    if (source && typeof source === 'object' && typeof source.kind === 'string' && source.kind !== 'plugin') return message;
    return { ...message, source: { kind: PRODUCER_KIND } };
  };

  /** The provider/model the Session already logged for this request series. */
  const modelIdentity = (session) => {
    try {
      const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
      const config = header && typeof header === 'object' ? header.config : undefined;
      if (config && typeof config === 'object'
        && typeof config.provider === 'string' && config.provider
        && typeof config.model === 'string' && config.model) {
        return { provider: config.provider, model: config.model };
      }
    } catch (error) {
      // A Session without a durable header still needs a dispatch identity.
    }
    return { provider: 'unknown', model: 'unknown' };
  };

  const isOverflow = (result) => {
    if (!result) return false;
    const info = result.error && typeof result.error === 'object' ? result.error.info : undefined;
    if (info && typeof info === 'object') {
      if (info.code === CONTEXT_WINDOW_EXCEEDED) return true;
      if (OVERFLOW_RE.test(String(info.message || ''))) return true;
    }
    return OVERFLOW_RE.test(textOfContent(result.content));
  };

  // Remember the director's last assistant text per Session without reading the
  // (deprecated) synchronous session log.
  ctx.on(
    'session/event',
    (session, event) => {
      if (!session || !event || event.type !== 'assistant/message') return;
      const data = event.data;
      if (!data || typeof data.turn !== 'number') return;
      const message = data.message;
      // Only model turns are director turns: the dispatch transcription this
      // plugin writes is a tool-call carrier, not a director decision.
      if (message && typeof message.id === 'string' && message.id.startsWith(`${ID_PREFIX}-`)) return;
      lastAssistant.set(session, {
        turn: data.turn,
        step: typeof data.step === 'number' ? data.step : 0,
        seq: event.seq,
        text: textOfContent(message && message.content),
      });
    },
    { global: true },
  );

  // Dispatch materialization: the step the director reopened is the only place
  // where a tool call has an open turn and step to belong to.
  ctx.on(
    'agent/request',
    async (payload, next) => {
      const agent = payload && payload.agent;
      const turn = payload && payload.turn;
      const step = payload && payload.step;
      if (agent !== undefined && typeof turn === 'number' && typeof step === 'number') {
        const state = states.get(agent);
        const pending = state === undefined ? null : state.pending;
        if (pending !== null && pending !== undefined && pending.turn === turn && step > pending.step) {
          try {
            await materializeDispatch(agent, state, agent.session, turn, step, payload.signal);
          } catch (error) {
            try {
              if (!state.round.stopped) finishRound(state, `dispatch error: ${errorMessage(error)}`);
            } catch (inner) {
              // Nothing left to record safely.
            }
            // Rejecting the request lets the host repair the advertised call.
            throw error;
          }
        }
      }
      return next();
    },
    { global: true },
  );

  // Round pressure: a host context-window failure selects the overflow fallback.
  ctx.on(
    'agent/request-error',
    async (payload, next) => {
      try {
        const agent = payload && payload.agent;
        const failure = payload && payload.failure;
        if (agent !== undefined && failure && typeof failure === 'object') {
          const state = states.get(agent);
          if (state !== undefined
            && (failure.code === CONTEXT_WINDOW_EXCEEDED || OVERFLOW_RE.test(String(failure.message || '')))) {
            state.overflow = true;
          }
        }
      } catch (error) {
        // Observation only: the waterfall below still owns the decision.
      }
      return next();
    },
    { global: true },
  );

  // Round start: reset the in-round state and re-inject memory + hypothesis
  // before the first model request of the round.
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      try {
        const agent = payload && payload.agent;
        if (agent === undefined || !decision || decision.kind !== 'enter') return decision;
        const state = stateOf(agent);
        const turn = payload.turn;
        if (state.turn === turn) return decision;
        state.turn = turn;
        state.handledSeq = -1;
        const chosen = resetRound(state);
        const startsRound = state.roundIndex > 0 || chosen.memory !== '' || state.hypothesis !== null;
        if (startsRound) commitContext(state, agent.session, roundContextNode(state, chosen, cfg));
      } catch (error) {
        // Round bookkeeping must never block the host request.
      }
      return decision;
    },
    { global: true },
  );

  // Director turns: at most one dispatch per turn, executed through real tools.
  ctx.on(
    'agent/turn-stopping',
    async (payload) => {
      const agent = payload && payload.agent;
      const turn = payload && payload.turn;
      if (agent === undefined || typeof turn !== 'number') return;
      try {
        const state = stateOf(agent);
        if (state.turn !== turn) {
          state.turn = turn;
          state.handledSeq = -1;
          resetRound(state);
        }
        const record = lastAssistant.get(agent.session);
        if (record === undefined || record.turn !== turn || record.seq === state.handledSeq) return;
        state.handledSeq = record.seq;
        const parsed = service.parseDirectorTurn(record.text);
        const decision = service.decideRoundStep(state.round, parsed);
        if (decision.action === 'stop') {
          finishRound(state, 'director emitted the stop token');
          return;
        }
        if (decision.action === 'budget-exhausted') {
          finishRound(state, 'the per-round query budget is exhausted');
          return;
        }
        if (decision.action === 'invalid') {
          // A plain text reply outside an active director round is left alone.
          if (parsed.error === 'no dispatch' && state.dispatches === 0) {
            finishRound(state, 'no dispatch');
            return;
          }
          rejectTurn(agent, state, turn, parsed.error || 'invalid turn');
          return;
        }
        await stageDispatch(agent, state, turn, record.step, parsed);
      } catch (error) {
        try {
          const state = stateOf(agent);
          if (!state.round.stopped) finishRound(state, `dispatch error: ${errorMessage(error)}`);
        } catch (inner) {
          // Nothing left to record safely.
        }
      }
    },
    { global: true },
  );
}

export function apply(ctx, config) {
  const service = createOrchestrationService(config);
  ctx.provide(PREFIX, service);
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: () => buildDirectorPrompt({ queryBudget: service.config.queryBudgetPerRound, stopToken: STOP_TOKEN }),
    });
  }
  installDirector(ctx, service);
}

export default { name, inject, apply };
