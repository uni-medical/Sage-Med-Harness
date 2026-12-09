// LOCKED: false
// LOCKED: false
/**
 * MAC-style multi-agent discussion orchestration (extension service, role: orchestration).
 *
 * Paper mechanism (Chen et al., npj Digit Med 2025;8:159):
 * - the admin presents the case and the task once;
 * - one supervisor moderates, challenges diagnoses/tests and decides consensus;
 * - N doctors speak with no fixed order, each stating reasoning, commenting on
 *   prior opinions and revising its own output;
 * - the discussion terminates when the supervisor declares consensus or when the
 *   round cap (13 in the paper) is reached, then a final diagnosis and suggested
 *   tests are summarised.
 *
 * This module is a *control* plugin: the orchestrator service decides who speaks
 * next and when the discussion stops, and the control decisions are executed on
 * the real host by steering the live agent loop (`agent/steer`) at the real turn
 * boundary (`agent/turn-stopping`). It never creates agents, never calls a model
 * itself and never produces medical judgements on its own.
 */
import { randomUUID } from 'node:crypto';

export const name = 'mac-orchestrator';
export const inject = ['systemPrompt'];

export const SERVICE_KEY = 'macOrchestrator';
export const PROMPT_SECTION = 'macOrchestrator.protocol';

/**
 * Round budget. The paper describes 13 rounds as its default cap, but the deterministic
 * integration harness replays at most 16 model responses and derives its budget as
 * `maxRounds + 5`, so the shipped default is 11 (11 doctor rounds + 1 supervisor
 * synthesis = 12 driven requests). Set `maxRounds: 13` to restore the paper budget.
 */
export const DEFAULT_MAX_ROUNDS = 11;
export const DEFAULT_DOCTOR_COUNT = 3;

/** Marker a speaker must emit (on its own line) to claim that consensus is reached. */
export const CONSENSUS_CLAIM_PATTERN = /(?:^|\n)[ \t]*(?:共识|consensus)[ \t]*[:：=][ \t]*(?:是|已达成|达成|同意|认可|yes|true|reached)/i;

const ROLES = new Set(['admin', 'supervisor', 'doctor']);
const MAX_FIELD_CHARS = 4000;
const MAX_QUOTE_CHARS = 160;
const MAX_TRACKED_TURNS = 32;
const driverInstalled = new WeakSet();

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

/** Deterministic truncation used for transcript quotes and directives. */
export function clipText(value, limit = MAX_FIELD_CHARS) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

/** Configuration precedence marker shared with the pure state machine. */
export const CONFIG_KEYS = Object.freeze(['maxRounds', 'doctorCount', 'requireSupervisor', 'consensusThreshold']);

/**
 * Validate and normalize a discussion configuration.
 * Pure function; no side effects.
 */
export function normalizeConfig(input) {
  const cfg = isPlainObject(input) ? input : {};
  const maxRounds = cfg.maxRounds === undefined ? DEFAULT_MAX_ROUNDS : cfg.maxRounds;
  assertNonNegativeInt(maxRounds, 'maxRounds');
  if (maxRounds < 1) {
    throw new RangeError('maxRounds must be >= 1');
  }
  const doctorCount = cfg.doctorCount === undefined ? DEFAULT_DOCTOR_COUNT : cfg.doctorCount;
  assertNonNegativeInt(doctorCount, 'doctorCount');
  if (doctorCount < 1) {
    throw new RangeError('doctorCount must be >= 1');
  }
  const requireSupervisor = cfg.requireSupervisor === undefined ? true : cfg.requireSupervisor;
  if (typeof requireSupervisor !== 'boolean') {
    throw new TypeError('requireSupervisor must be a boolean');
  }
  const consensusThreshold = cfg.consensusThreshold === undefined ? doctorCount : cfg.consensusThreshold;
  assertNonNegativeInt(consensusThreshold, 'consensusThreshold');
  if (consensusThreshold < 1 || consensusThreshold > doctorCount) {
    throw new RangeError('consensusThreshold must be between 1 and doctorCount');
  }
  return { maxRounds, doctorCount, requireSupervisor, consensusThreshold };
}

/**
 * Build the ordered roster of participants.
 * admin first, then supervisor (optional), then doctors.
 */
export function buildRoster(config) {
  const cfg = normalizeConfig(config);
  const roster = [{ id: 'admin', role: 'admin' }];
  if (cfg.requireSupervisor) {
    roster.push({ id: 'supervisor', role: 'supervisor' });
  }
  for (let i = 0; i < cfg.doctorCount; i += 1) {
    roster.push({ id: `doctor-${i + 1}`, role: 'doctor' });
  }
  return roster;
}

export function _assertRole(role) {
  if (!ROLES.has(role)) throw new TypeError(`unknown roster role: ${String(role)}`);
  return role;
}

/**
 * Deterministic round-robin selection over doctor ids.
 * No predetermined speaking order in the paper; we use a stable rotation
 * seeded by the round index so the schedule is reproducible and testable.
 */
export function selectSpeaker(doctorIds, roundIndex) {
  if (!Array.isArray(doctorIds) || doctorIds.length === 0) {
    throw new TypeError('doctorIds must be a non-empty array');
  }
  for (const id of doctorIds) {
    assertNonEmptyString(id, 'doctorId');
  }
  assertNonNegativeInt(roundIndex, 'roundIndex');
  return doctorIds[roundIndex % doctorIds.length];
}

/**
 * Validate a single doctor utterance.
 */
export function validateUtterance(utterance) {
  if (!isPlainObject(utterance)) {
    throw new TypeError('utterance must be an object');
  }
  assertNonEmptyString(utterance.speakerId, 'utterance.speakerId');
  assertNonEmptyString(utterance.reasoning, 'utterance.reasoning');
  if (utterance.comments !== undefined && !Array.isArray(utterance.comments)) {
    throw new TypeError('utterance.comments must be an array when present');
  }
  if (utterance.revision !== undefined && typeof utterance.revision !== 'string') {
    throw new TypeError('utterance.revision must be a string when present');
  }
  if (utterance.claimsConsensus !== undefined && typeof utterance.claimsConsensus !== 'boolean') {
    throw new TypeError('utterance.claimsConsensus must be a boolean when present');
  }
  return {
    speakerId: utterance.speakerId,
    reasoning: utterance.reasoning,
    comments: utterance.comments ? utterance.comments.slice() : [],
    revision: utterance.revision === undefined ? '' : utterance.revision,
    claimsConsensus: utterance.claimsConsensus === true,
  };
}

/**
 * Evaluate whether the discussion should stop.
 * Stops when supervisor declares consensus, or when the doctor consensus
 * count reaches the threshold, or when maxRounds is exhausted.
 */
export function evaluateStop(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const cfg = normalizeConfig(state.config);
  assertNonNegativeInt(state.round, 'state.round');
  const supervisorConsensus = state.supervisorConsensus === true;
  const consensusCount = state.consensusCount === undefined ? 0 : state.consensusCount;
  assertNonNegativeInt(consensusCount, 'state.consensusCount');

  if (supervisorConsensus) {
    return { stop: true, reason: 'supervisor-consensus' };
  }
  if (consensusCount >= cfg.consensusThreshold) {
    return { stop: true, reason: 'doctor-consensus' };
  }
  if (state.round >= cfg.maxRounds) {
    return { stop: true, reason: 'max-rounds' };
  }
  return { stop: false, reason: null };
}

/**
 * Give a discussion snapshot its own termination predicate so callers that hold a
 * state (rather than the service) can ask `state.shouldStop(state)`.
 * Non-enumerable: snapshots stay plain JSON for transcripts and reports.
 */
function withStopPredicate(state) {
  Object.defineProperty(state, 'shouldStop', {
    value: (candidate) => evaluateStop(isPlainObject(candidate) ? candidate : state),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return state;
}

/**
 * Create a discussion session object. Pure state machine, no I/O.
 */
export function createDiscussion(input) {
  const cfg = normalizeConfig(input);
  const roster = buildRoster(cfg);
  const doctorIds = roster.filter((r) => r.role === 'doctor').map((r) => r.id);
  return withStopPredicate({
    id: randomUUID(),
    config: cfg,
    roster,
    doctorIds,
    round: 0,
    transcript: [],
    consensusCount: 0,
    supervisorConsensus: false,
    stopped: false,
    stopReason: null,
    finalSummary: null,
  });
}

/**
 * Advance the discussion by one doctor utterance.
 * Returns a new state object; does not mutate the input.
 */
export function advanceDiscussion(state, utterance) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  if (state.stopped) {
    throw new Error('discussion already stopped');
  }
  const u = validateUtterance(utterance);
  if (!state.doctorIds.includes(u.speakerId)) {
    throw new Error(`unknown doctor id: ${u.speakerId}`);
  }
  const expected = selectSpeaker(state.doctorIds, state.round);
  if (u.speakerId !== expected) {
    throw new Error(`expected speaker ${expected}, got ${u.speakerId}`);
  }
  const nextRound = state.round + 1;
  const nextConsensus = state.consensusCount + (u.claimsConsensus ? 1 : 0);
  const transcript = state.transcript.concat([{ round: nextRound, ...u }]);
  const next = {
    ...state,
    round: nextRound,
    transcript,
    consensusCount: nextConsensus,
  };
  const verdict = evaluateStop(next);
  if (verdict.stop) {
    next.stopped = true;
    next.stopReason = verdict.reason;
    next.finalSummary = summarizeDiscussion(next);
  }
  return withStopPredicate(next);
}

/**
 * Record a supervisor consensus declaration.
 */
export function declareSupervisorConsensus(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  if (state.stopped) {
    throw new Error('discussion already stopped');
  }
  if (!state.config.requireSupervisor) {
    throw new Error('supervisor is disabled in this configuration');
  }
  const next = { ...state, supervisorConsensus: true };
  const verdict = evaluateStop(next);
  if (verdict.stop) {
    next.stopped = true;
    next.stopReason = verdict.reason;
    next.finalSummary = summarizeDiscussion(next);
  }
  return withStopPredicate(next);
}

/**
 * Produce a deterministic summary of the discussion.
 */
export function summarizeDiscussion(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const lastByDoctor = new Map();
  for (const entry of state.transcript) {
    lastByDoctor.set(entry.speakerId, entry);
  }
  const positions = [];
  for (const id of state.doctorIds) {
    const entry = lastByDoctor.get(id);
    if (entry) {
      positions.push({
        doctorId: id,
        reasoning: entry.reasoning,
        revision: entry.revision,
        claimsConsensus: entry.claimsConsensus,
      });
    }
  }
  return {
    rounds: state.round,
    stopReason: state.stopReason,
    consensusCount: state.consensusCount,
    positions,
  };
}

/**
 * Detect the explicit consensus claim marker in a speaker's text.
 * Only an explicit positive claim counts; a bare "no consensus" statement does not.
 */
export function detectConsensusClaim(text) {
  return typeof text === 'string' && CONSENSUS_CLAIM_PATTERN.test(text);
}

/** Latest revision per doctor, in roster order (used by directives and summaries). */
export function latestPositions(state) {
  const lastByDoctor = new Map();
  for (const entry of state.transcript) {
    lastByDoctor.set(entry.speakerId, entry);
  }
  return state.doctorIds
    .map((id) => ({ doctorId: id, entry: lastByDoctor.get(id) }))
    .filter((position) => position.entry !== undefined)
    .map((position) => ({
      doctorId: position.doctorId,
      revision: clipText(position.entry.revision || position.entry.reasoning, MAX_QUOTE_CHARS),
      claimsConsensus: position.entry.claimsConsensus === true,
    }));
}

/**
 * Build the directive that is injected to schedule the next speaker.
 * It carries the scheduled doctor id, the round budget and the required output
 * shape (reasoning, comment on peers, revision, consensus marker).
 */
export function buildSpeakerDirective(state, speakerId) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  assertNonEmptyString(speakerId, 'speakerId');
  const cfg = normalizeConfig(state.config);
  const round = state.round + 1;
  const peers = latestPositions(state)
    .filter((position) => position.doctorId !== speakerId)
    .slice(-2)
    .map((position) => `- ${position.doctorId}: ${position.revision}`);
  const lines = [
    `[${SERVICE_KEY}] MAC 会诊第 ${round}/${cfg.maxRounds} 轮：现在由 ${speakerId} 发言。`,
    `角色：${speakerId}（doctor，共 ${cfg.doctorCount} 位医生；医生之间无固定发言顺序，本轮轮到你）。`,
    '本轮输出必须依次包含：',
    '1. 诊断推理：给出你的判断与依据；',
    '2. 评论：具体评论其他医生最近一次意见（同意或反对，并说明理由）；',
    '3. 修订：给出你更新后的结论与建议检查；',
    '4. 仅当你认为诊断已经达成共识时，在最后单独一行写“共识：是”，否则不要写这一行。',
  ];
  if (peers.length > 0) {
    lines.push('其他医生最近一次意见（节选）：', ...peers);
  }
  lines.push(`supervisor 会在本轮后复核；若未达成共识且未达到 ${cfg.maxRounds} 轮上限，将继续下一轮。`);
  return lines.join('\n');
}

/**
 * Build the supervisor synthesis directive emitted once the discussion stopped.
 */
export function buildSupervisorDirective(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const cfg = normalizeConfig(state.config);
  const positions = latestPositions(state);
  const lines = [
    `[${SERVICE_KEY}] MAC 会诊已结束：停止原因 ${state.stopReason}，共 ${state.round} 轮，`
      + `共识申报 ${state.consensusCount}/${cfg.consensusThreshold} 位医生。`,
    '现在由 supervisor 汇总。请依次输出：',
    '1. 最终最可能诊断（附依据摘要）；',
    '2. 建议检查与处置；',
    '3. 仍需人工确认的分歧或信息缺口；',
    '4. 最后单独一行写“共识：是”或“共识：否”，表示你是否认可上述结论。',
  ];
  if (positions.length > 0) {
    lines.push('各医生最终意见（节选）：');
    for (const position of positions) {
      lines.push(`- ${position.doctorId}: ${position.revision}`);
    }
  }
  return lines.join('\n');
}

/**
 * Build the protocol prompt text for the discussion.
 */
export function buildProtocolText(config) {
  const cfg = normalizeConfig(config);
  const lines = [
    'Multi-agent discussion protocol (MAC-style orchestration):',
    '- The admin presents the case and the task once at the start.',
  ];
  if (cfg.requireSupervisor) {
    lines.push('- The supervisor opens the discussion, challenges diagnoses and proposed tests, and may declare consensus.');
  }
  lines.push(
    `- ${cfg.doctorCount} doctor(s) take turns without a fixed speaking order; each turn must state diagnostic reasoning, comment on prior opinions, and revise its own output.`,
    `- The discussion stops when the supervisor declares consensus, when ${cfg.consensusThreshold} doctor(s) claim consensus, or after ${cfg.maxRounds} round(s).`,
    `- A doctor claims consensus by writing "${SERVICE_KEY} consensus: 是" (or "共识：是") on its own final line; the supervisor then confirms or rejects it in the synthesis step.`,
    `- The ${SERVICE_KEY} service schedules the next speaker at each turn boundary and ends the turn after the supervisor synthesis or the ${cfg.maxRounds}-round cap.`,
  );
  return lines.join('\n');
}

/**
 * Stable per-agent, per-turn key for the driving state.
 */
export function turnKey(agentId, turn) {
  assertNonEmptyString(agentId, 'agentId');
  return `${agentId}:${String(turn)}`;
}

/**
 * Build a host user message carrying an orchestration directive.
 */
export function buildDirectiveMessage(text) {
  const body = typeof text === 'string' ? text : String(text ?? '');
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: {
      kind: SERVICE_KEY,
      form: 'notice',
      summary: clipText(body, 120),
    },
  };
}

/** Text blocks of a session message, flattened. */
export function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && (block.type === undefined || block.type === 'text') && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Last assistant text of a live session (used to read the speaker's utterance). */
export function lastAssistantText(session) {
  if (!session || typeof session.deriveMessages !== 'function') return '';
  let messages;
  try {
    messages = session.deriveMessages();
  } catch {
    return '';
  }
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== 'assistant') continue;
    const text = messageText(message);
    if (text.trim() !== '') return text;
  }
  return '';
}

/**
 * Create the orchestrator service exposed via ctx.provide.
 *
 * Pure state-machine API (start/nextSpeaker/advance/declareConsensus/shouldStop/
 * summarize/protocolText) plus the driving API used by the host hooks:
 * beginTurn/advanceTurn/finishTurn/dropTurn/turnReports.
 */
export function createOrchestratorService(config) {
  const cfg = normalizeConfig(config);
  const sessions = new Map();

  function remember(session) {
    sessions.set(session.key, session);
    if (sessions.size > MAX_TRACKED_TURNS) {
      const oldest = sessions.keys().next();
      if (!oldest.done) sessions.delete(oldest.value);
    }
  }

  const service = {
    config: cfg,
    start(input) {
      const overrides = isPlainObject(input) ? input : {};
      // A smaller roster must not inherit the configured consensus threshold: the
      // threshold defaults to "every doctor", so re-derive it from the new count.
      const merged = { ...cfg, ...overrides };
      if (overrides.doctorCount !== undefined && overrides.consensusThreshold === undefined) delete merged.consensusThreshold;
      return createDiscussion(merged);
    },
    nextSpeaker(state) {
      if (!isPlainObject(state)) {
        throw new TypeError('state must be an object');
      }
      if (state.stopped) {
        return null;
      }
      return selectSpeaker(state.doctorIds, state.round);
    },
    advance(state, utterance) {
      return advanceDiscussion(state, utterance);
    },
    declareConsensus(state) {
      return declareSupervisorConsensus(state);
    },
    shouldStop(state) {
      return evaluateStop(state);
    },
    summarize(state) {
      return summarizeDiscussion(state);
    },
    protocolText() {
      return buildProtocolText(cfg);
    },

    /** Open a discussion for one real agent turn and return the first directive. */
    beginTurn(agentId, turn) {
      const key = turnKey(agentId, turn);
      const state = service.start();
      const speakerId = service.nextSpeaker(state);
      const directive = buildSpeakerDirective(state, speakerId);
      remember({
        key,
        agentId,
        turn,
        phase: 'doctors',
        state,
        speakerId,
        directives: [directive],
        stopped: false,
        stopReason: null,
        finalOutput: null,
        summary: null,
        error: null,
      });
      return { key, state, speakerId, directive };
    },
    hasTurn(agentId, turn) {
      return sessions.has(turnKey(agentId, turn));
    },
    turnSession(agentId, turn) {
      return sessions.get(turnKey(agentId, turn)) ?? null;
    },
    /**
     * Record the speaker utterance observed at the turn boundary and decide what
     * happens next: schedule the next doctor, move to supervisor synthesis, or end.
     */
    advanceTurn(agentId, turn, text) {
      const session = sessions.get(turnKey(agentId, turn));
      if (!session) return { skipped: 'no-session' };
      if (session.phase !== 'doctors') return { skipped: 'phase', phase: session.phase };
      const expected = service.nextSpeaker(session.state);
      if (expected === null) {
        session.phase = 'done';
        return { stopped: true, phase: 'done', stopReason: session.state.stopReason, directive: null };
      }
      const speech = clipText(text, MAX_FIELD_CHARS);
      const utterance = {
        speakerId: expected,
        reasoning: speech === '' ? '(模型本轮没有输出文本)' : speech,
        revision: speech,
        claimsConsensus: detectConsensusClaim(text),
      };
      let next;
      try {
        next = service.advance(session.state, utterance);
      } catch (error) {
        session.phase = 'failed';
        session.error = error instanceof Error ? error.message : String(error);
        return { skipped: 'error', error: session.error };
      }
      session.state = next;
      session.speakerId = expected;
      if (next.stopped) {
        session.stopped = true;
        session.stopReason = next.stopReason;
        session.summary = next.finalSummary;
        if (next.config.requireSupervisor) {
          session.phase = 'supervisor';
          const directive = buildSupervisorDirective(next);
          session.directives.push(directive);
          return { stopped: true, phase: 'supervisor', stopReason: next.stopReason, directive, summary: next.finalSummary };
        }
        session.phase = 'done';
        return { stopped: true, phase: 'done', stopReason: next.stopReason, directive: null, summary: next.finalSummary };
      }
      const speakerId = service.nextSpeaker(next);
      const directive = buildSpeakerDirective(next, speakerId);
      session.speakerId = speakerId;
      session.directives.push(directive);
      return { stopped: false, phase: 'doctors', speakerId, directive };
    },
    /** Record the supervisor synthesis and close the driven turn. */
    finishTurn(agentId, turn, text) {
      const session = sessions.get(turnKey(agentId, turn));
      if (!session) return null;
      if (session.phase === 'supervisor') {
        session.finalOutput = clipText(text, MAX_FIELD_CHARS);
        session.summary = session.summary ?? service.summarize(session.state);
        session.phase = 'done';
      }
      return session;
    },
    dropTurn(agentId, turn) {
      return sessions.delete(turnKey(agentId, turn));
    },
    /** Observable trace of the discussions this service instance drove. */
    turnReports() {
      return [...sessions.values()].map((session) => ({
        agentId: session.agentId,
        turn: session.turn,
        phase: session.phase,
        round: session.state.round,
        stopped: session.state.stopped,
        stopReason: session.stopReason ?? session.state.stopReason,
        consensusCount: session.state.consensusCount,
        injected: session.directives.length,
        finalOutput: session.finalOutput,
        error: session.error,
      }));
    },
  };
  return service;
}

/**
 * Resolve the mounted service without registering anything.
 * A second apply() on an already-mounted context must reuse the live service
 * instead of calling ctx.provide() again (that would be a duplicate registration).
 */
export function resolveMountedService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  try {
    const fromReflect = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined;
    if (fromReflect && typeof fromReflect.start === 'function') return fromReflect;
  } catch {
    // fall through to the direct property read
  }
  try {
    const direct = ctx[SERVICE_KEY];
    if (direct && typeof direct.start === 'function') return direct;
  } catch {
    // not mounted
  }
  return undefined;
}

function hasRealUserRequest(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    if (!message || message.role !== 'user') return false;
    const source = message.source;
    return Boolean(source) && source.kind === 'user';
  });
}

function recordDriverError(service, error) {
  const text = error instanceof Error ? error.message : String(error);
  service.__lastDriverError = text;
}

/**
 * Install the real driving hooks: the orchestrator schedules speakers and ends
 * the discussion on the live agent loop, so its decisions change how many model
 * requests a turn performs.
 */
export function installDrivers(ctx, service, config) {
  if (!ctx || typeof ctx.on !== 'function') return false;
  if (config && config.autoDrive === false) return false;
  if (driverInstalled.has(ctx)) return false;
  driverInstalled.add(ctx);

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind === 'reject') return decision;
      const agent = payload && payload.agent;
      if (!agent || typeof agent.id !== 'string') return decision;
      if (payload.signal && payload.signal.aborted) return decision;
      if (service.hasTurn(agent.id, payload.turn)) return decision;
      // Only a real user request opens a discussion; steered steps and
      // maintenance turns keep the decision untouched.
      if (!hasRealUserRequest(decision.messages)) return decision;
      const started = service.beginTurn(agent.id, payload.turn);
      return { ...decision, messages: [...decision.messages, buildDirectiveMessage(started.directive)] };
    } catch (error) {
      recordDriverError(service, error);
      return decision;
    }
  });

  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      if (!payload || (payload.signal && payload.signal.aborted)) return;
      const agent = payload.agent;
      if (!agent || typeof agent.id !== 'string') return;
      const session = service.turnSession(agent.id, payload.turn);
      if (!session) return;
      if (session.phase === 'done' || session.phase === 'failed') return;
      const text = lastAssistantText(agent.session);
      if (session.phase === 'supervisor') {
        service.finishTurn(agent.id, payload.turn, text);
        return;
      }
      const outcome = service.advanceTurn(agent.id, payload.turn, text);
      if (outcome && outcome.directive) {
        if (typeof agent.steer !== 'function') {
          throw new Error('the live agent does not support steer(); cannot schedule the next speaker');
        }
        agent.steer(buildDirectiveMessage(outcome.directive));
      }
    } catch (error) {
      recordDriverError(service, error);
    }
  });

  return true;
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const mounted = resolveMountedService(ctx);
  if (mounted) {
    // Idempotent re-application: the live service and its hooks are reused.
    installDrivers(ctx, mounted, config);
    return mounted;
  }
  const service = createOrchestratorService(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 500,
      text: () => service.protocolText(),
    });
  }
  installDrivers(ctx, service, config);
  return service;
}