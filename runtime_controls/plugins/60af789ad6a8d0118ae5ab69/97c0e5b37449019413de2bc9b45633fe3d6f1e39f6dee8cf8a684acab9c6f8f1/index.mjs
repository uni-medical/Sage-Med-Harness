// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * O-T-A-C orchestration for DSH.
 *
 * This module is a small, dependency-free replacement for the native ReAct
 * agent loop. It keeps the paper's Observe -> Think -> Act -> Correct turn
 * controller, and it also supplies the real AgentFactory that the host
 * registry needs when `@deepseek-ai/dsh-agent-loop` is replaced.
 *
 * The implementation deliberately imports only Node built-ins. Installed
 * plugins live under a profile-local `@local` package and cannot rely on the
 * runtime's own `@deepseek-ai/*` resolution graph.
 */
import { randomUUID } from 'node:crypto';

export const name = 'otac-orchestration';

/** Services used by both the factory and the turn driver. */
export const inject = ['agents', 'sessions', 'llm', 'systemPrompt'];

/* ------------------------------------------------------------------ *
 * Pure decision layer (independently testable without a DSH runtime)
 * ------------------------------------------------------------------ */

export const DEFAULT_STRATEGIES = Object.freeze([
  'Instruction',
  'Other',
  'Full-Assistance',
  'Half-Assistance',
  'Reinforcement',
  'Pause',
]);

export const TERMINAL_STRATEGY = 'Pause';
export const GUARDED_STRATEGY = 'Instruction';

export const DEFAULT_COT_STAGES = Object.freeze([
  'contextual-anchoring',
  'intra-turn-state-tracking',
  'clinical-rule-application',
  'action-planning',
]);

export const DEFAULT_ACT_TEMPLATES = Object.freeze({
  Instruction: 'Give exactly one clear, simple instruction. Do not add praise or a second directive.',
  Other: 'Acknowledge the child in one declarative sentence. Do not add a new instruction.',
  'Full-Assistance': 'Provide the complete model answer in one declarative sentence.',
  'Half-Assistance': 'Provide a partial verbal cue in one sentence. Do not give the full answer.',
  Reinforcement: 'Give one short declarative or exclamatory praise. Do not add a new instruction.',
  Pause: 'Wait for the child. Produce no content.',
});

export const RESPONSE_TYPES = Object.freeze([
  'Relevant',
  'Irrelevant',
  'Repetitive',
  'Unresponsive',
]);

/** Two short plans keep the controller from stacking incompatible moves. */
const PLANS = Object.freeze({
  Relevant: Object.freeze(['Reinforcement', 'Instruction']),
  Irrelevant: Object.freeze(['Reinforcement', 'Instruction']),
  Repetitive: Object.freeze(['Reinforcement', 'Instruction']),
  Unresponsive: Object.freeze(['Half-Assistance', 'Full-Assistance']),
});

const UNRESPONSIVE_RE = /没有(?:给出)?(?:任何)?回答|无回应|没有回应|沉默|低着头|no\s*(?:verbal\s*)?response|silent|unresponsive/i;
const PAUSE_RE = /^(?:pause|等待|暂停)$/i;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertString(value, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
  return value;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

/** Stable comparison key: case-folded, punctuation-insensitive. */
export function normalizeStrategy(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const STRATEGY_BY_KEY = Object.freeze(
  Object.fromEntries(DEFAULT_STRATEGIES.map((strategy) => [normalizeStrategy(strategy), strategy])),
);

/** Map a model-provided label onto the canonical strategy spelling. */
export function canonicalStrategy(value) {
  const key = normalizeStrategy(value);
  return STRATEGY_BY_KEY[key] ?? null;
}

/**
 * Validate, de-duplicate, and preserve the order of a strategy list.
 * The terminal strategy is mandatory.
 */
export function normalizeStrategies(input) {
  const raw = input === undefined ? DEFAULT_STRATEGIES : input;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new TypeError('strategies must be a non-empty array');
  }
  const seen = new Set();
  const out = [];
  for (const value of raw) {
    const strategy = assertNonEmptyString(value, 'strategy').trim();
    if (!seen.has(strategy)) {
      seen.add(strategy);
      out.push(strategy);
    }
  }
  if (!seen.has(TERMINAL_STRATEGY)) {
    throw new Error(`strategies must include the terminal strategy ${TERMINAL_STRATEGY}`);
  }
  return Object.freeze(out);
}

/** Empty or explicitly unresponsive text is Unresponsive; otherwise live input is Relevant. */
export function classifyResponse(value) {
  assertString(value, 'response');
  const text = value.trim();
  if (text === '' || UNRESPONSIVE_RE.test(text)) return 'Unresponsive';
  return 'Relevant';
}

function lexicalOverlap(child, previous) {
  const c = child.toLowerCase().trim();
  const p = previous.toLowerCase();
  if (c === '' || p === '') return false;
  const cjk = /[\u4e00-\u9fff]/u.test(c);
  if (cjk) return c.length >= 2 && p.includes(c);
  const words = c.split(/[^a-z0-9]+/).filter((word) => word.length >= 3);
  if (words.length === 0) return false;
  const previousWords = new Set(p.split(/[^a-z0-9]+/).filter(Boolean));
  return words.every((word) => previousWords.has(word));
}

/** Repetition is only meaningful with a previous adult prompt. */
export function classifyResponseWithContext(childResponse, previousText = '') {
  const type = classifyResponse(childResponse);
  if (type !== 'Relevant') return type;
  if (typeof previousText !== 'string') throw new TypeError('previousText must be a string');
  return lexicalOverlap(childResponse, previousText) ? 'Repetitive' : 'Relevant';
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) throw new TypeError('history must be an array');
  return history.map((entry, index) => {
    if (!isPlainObject(entry)) throw new TypeError(`history[${index}] must be an object`);
    return Object.freeze({
      speaker: typeof entry.speaker === 'string' ? entry.speaker : 'unknown',
      text: typeof entry.text === 'string' ? entry.text : '',
    });
  });
}

/**
 * Observe: normalize the conversation, topic, and the child's latest response
 * into one decision input. The response type is the branch the O-T-A-C plan
 * uses; no model call is made here.
 */
export function observe(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  const history = normalizeHistory(input.history ?? []);
  const topic = assertNonEmptyString(input.topic, 'topic');
  const childResponse = input.childResponse === undefined ? '' : assertString(input.childResponse, 'childResponse');
  const previousText = history.map((entry) => entry.text).join('\n');
  const responseType = classifyResponseWithContext(childResponse, previousText);
  return Object.freeze({
    history: Object.freeze(history),
    topic,
    childResponse,
    previousText,
    responseType,
    relevant: responseType === 'Relevant' || responseType === 'Repetitive',
    unresponsive: responseType === 'Unresponsive',
  });
}

function cotSkeleton() {
  return Object.freeze([...DEFAULT_COT_STAGES]);
}

/**
 * Think: choose the next strategy. The function is deterministic and enforces
 * both terminal rules: Pause after Instruction and Pause once the plan is
 * exhausted. Pause itself is never returned through `act()`.
 */
export function think(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  const observation = input.observation;
  if (!isPlainObject(observation)) throw new TypeError('observation must be an object');
  if (!Array.isArray(input.past)) throw new TypeError('past must be an array');
  const strategies = normalizeStrategies(input.strategies);
  const past = input.past.map((value) => assertNonEmptyString(value, 'past strategy'));

  if (past.length > 0 && past[past.length - 1] === GUARDED_STRATEGY) {
    return Object.freeze({
      strategy: TERMINAL_STRATEGY,
      forced: true,
      reason: `${GUARDED_STRATEGY} was the previous strategy; force ${TERMINAL_STRATEGY}`,
      cot: cotSkeleton(),
      action: null,
    });
  }

  const responseType = RESPONSE_TYPES.includes(observation.responseType)
    ? observation.responseType
    : (observation.unresponsive ? 'Unresponsive' : 'Relevant');
  const plan = PLANS[responseType] ?? PLANS.Relevant;
  const usable = plan.filter((strategy) => strategies.includes(strategy));
  const next = usable.find((strategy) => !past.includes(strategy));

  if (next === undefined) {
    return Object.freeze({
      strategy: TERMINAL_STRATEGY,
      forced: true,
      reason: 'the turn plan is exhausted or no unused planned strategy remains; force Pause',
      cot: cotSkeleton(),
      action: null,
    });
  }

  const action = act({ strategy: next, templates: input.templates });
  return Object.freeze({
    strategy: next,
    forced: false,
    reason: `${responseType} response selects the ${next} branch of the turn plan`,
    cot: cotSkeleton(),
    action,
  });
}

/** Act: choose the selected strategy's behavioral template. */
export function act(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  const strategy = assertNonEmptyString(input.strategy, 'strategy');
  const templates = input.templates === undefined ? DEFAULT_ACT_TEMPLATES : input.templates;
  if (!isPlainObject(templates)) throw new TypeError('templates must be an object');
  const prompt = templates[strategy];
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new Error(`no act template for strategy "${strategy}"`);
  }
  return Object.freeze({ strategy, prompt });
}

function normalizeSegments(input) {
  if (!Array.isArray(input)) throw new TypeError('segments must be an array');
  const out = [];
  for (const entry of input) {
    if (!isPlainObject(entry)) continue;
    let strategy = entry.strategy;
    let text = entry.text;
    if ((strategy === undefined || text === undefined) && Object.keys(entry).length > 0) {
      for (const [key, value] of Object.entries(entry)) {
        if (canonicalStrategy(key) !== null && typeof value === 'string') {
          strategy = key;
          text = value;
          break;
        }
      }
    }
    if (typeof strategy !== 'string' || typeof text !== 'string') continue;
    const canonical = canonicalStrategy(strategy);
    if (canonical === null) continue;
    out.push({ strategy: canonical, text });
  }
  return out;
}

/**
 * Correct: keep only segments whose strategy is the one selected by Think.
 * Dropped segments are counted and never merged back or paraphrased.
 */
export function correct(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  const strategy = assertNonEmptyString(input.strategy, 'strategy');
  const canonical = canonicalStrategy(strategy) ?? strategy;
  const segments = normalizeSegments(input.segments);
  const kept = segments.filter((segment) => segment.strategy === canonical && segment.text.trim() !== '');
  return Object.freeze({
    strategy: canonical,
    text: kept.map((segment) => segment.text).join('\n'),
    kept: Object.freeze(kept),
    keptCount: kept.length,
    droppedCount: segments.length - kept.length,
  });
}

/**
 * Parse the frozen Act/CORRECT JSON contract. Returns null when the response is
 * not a segment document, so the driver can fall back to raw text for adapters
 * that do not yet emit labels.
 */
export function parseSegments(value) {
  if (isPlainObject(value) && Array.isArray(value.segments)) {
    return normalizeSegments(value.segments);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  const candidates = [text];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return normalizeSegments(parsed);
      if (isPlainObject(parsed) && Array.isArray(parsed.segments)) return normalizeSegments(parsed.segments);
    } catch {
      // Try the next representation.
    }
  }
  return null;
}

/**
 * Local O-T-A-C simulation used by unit tests and by callers that need a dry
 * run. The host turn driver below performs the same decisions while issuing
 * real model requests.
 */
export function runTurn(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  const maxSteps = input.maxSteps === undefined ? 6 : input.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps <= 0) throw new TypeError('maxSteps must be a positive integer');
  const strategies = normalizeStrategies(input.strategies);
  const observation = observe(input);
  const steps = [];
  const used = [];
  let terminated = false;

  for (let index = 0; index < maxSteps; index += 1) {
    const decision = think({ observation, past: used, strategies, templates: input.templates });
    steps.push(Object.freeze({
      phase: 'think',
      strategy: decision.strategy,
      forced: decision.forced,
      reason: decision.reason,
      cot: decision.cot,
    }));
    if (decision.strategy === TERMINAL_STRATEGY) {
      terminated = true;
      steps.push(Object.freeze({ phase: 'pause', strategy: TERMINAL_STRATEGY }));
      break;
    }
    const action = act({ strategy: decision.strategy, templates: input.templates });
    const corrected = correct({
      strategy: decision.strategy,
      segments: [{ strategy: decision.strategy, text: action.prompt }],
    });
    steps.push(Object.freeze({
      phase: 'think-act-correct',
      strategy: decision.strategy,
      text: corrected.text,
      cot: decision.cot,
    }));
    used.push(decision.strategy);
  }

  return Object.freeze({
    observation,
    steps: Object.freeze(steps),
    strategies: Object.freeze([...used]),
    terminated,
  });
}

/* ------------------------------------------------------------------ *
 * DSH Agent factory and turn driver
 * ------------------------------------------------------------------ */

function noopScope() {}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * Canonicalize one request header the way DSH session storage folds it: an
 * empty tool list becomes absent and adapter defaults survive only when they
 * materialized a control the caller left unset. Keeping this shape lets a
 * replayed log reconstruct the exact request epoch.
 */
export function canonicalRequestHeader(header) {
  if (!header || typeof header !== 'object') throw new TypeError('request header must be an object');
  const config = header.config;
  if (!config || typeof config !== 'object') throw new TypeError('request header config must be an object');
  if (typeof config.provider !== 'string' || config.provider === '') {
    throw new TypeError('request header config requires a non-empty provider');
  }
  if (typeof config.model !== 'string' || config.model === '') {
    throw new TypeError('request header config requires a non-empty model');
  }
  const defaults = header.adapterDefaults;
  const hasDefaults = Boolean(defaults && typeof defaults === 'object'
    && (defaults.reasoningEffort === true || defaults.maxTokens === true));
  const tools = Array.isArray(header.tools) ? header.tools : [];
  return {
    config,
    ...(hasDefaults ? { adapterDefaults: defaults } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  };
}

/** Order-independent JSON shape used to compare call configs and tool schemas. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Field-wise header equality matching DSH's fold semantics (tools compare in order). */
export function requestHeadersEqual(a, b) {
  if (!a || !b) return a === b;
  if (canonicalJson(a.config) !== canonicalJson(b.config)) return false;
  if ((a.adapterDefaults?.reasoningEffort === true) !== (b.adapterDefaults?.reasoningEffort === true)) return false;
  if ((a.adapterDefaults?.maxTokens === true) !== (b.adapterDefaults?.maxTokens === true)) return false;
  const left = a.tools ?? [];
  const right = b.tools ?? [];
  return left.length === right.length && left.every((tool, index) => canonicalJson(tool) === canonicalJson(right[index]));
}

/**
 * Decide the request/header snapshot for one real request, mirroring the
 * native loop: the first request logs `initial`/`resume`, a changed envelope
 * logs `change`, and a new surface series logs `series`; unchanged repeats log
 * nothing so replay folds the same epoch.
 */
export function nextRequestHeaderEvent({ header, baseline, logged, startsSeries = false }) {
  const canonical = canonicalRequestHeader(header);
  const series = startsSeries ? { startsSeries: true } : {};
  if (!logged) {
    return { header: canonical, reason: baseline === undefined ? 'initial' : 'resume', ...series };
  }
  if (baseline === undefined || !requestHeadersEqual(baseline, canonical)) {
    return { header: canonical, reason: 'change', ...series };
  }
  if (startsSeries) return { header: canonical, reason: 'series' };
  return null;
}

function createUserMessage(text) {
  return {
    id: `otac-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function createDeveloperMessage(text) {
  return {
    id: `otac-directive-${randomUUID()}`,
    role: 'developer',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function createAssistantMessage(text, selection) {
  return {
    id: `otac-assistant-${randomUUID()}`,
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: {
      kind: 'model',
      provider: selection?.provider ?? 'unknown',
      model: selection?.model ?? 'unknown',
    },
  };
}

function createSystemMessage(text) {
  return {
    id: `otac-system-${randomUUID()}`,
    role: 'system',
    content: [{ type: 'text', text }],
    source: { kind: 'system-prompt' },
  };
}

function renderAssembly(assembly) {
  if (!assembly || !Array.isArray(assembly.sections)) return '';
  const variables = isPlainObject(assembly.variables) ? assembly.variables : {};
  return assembly.sections
    .map((section) => {
      const raw = typeof section?.text === 'string' ? section.text : '';
      if (section?.interpolate === false) return raw;
      return raw.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key) => {
        const replacement = variables[key];
        return replacement === undefined ? match : String(replacement);
      });
    })
    .filter((text) => text.length > 0)
    .join('\n\n');
}

function abortReason(signal) {
  const reason = signal?.reason;
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') return reason;
  return { kind: 'user' };
}

function errorEndReason(error) {
  return {
    kind: 'error',
    error: {
      message: error instanceof Error ? error.message : String(error),
      code: 'UNKNOWN',
    },
  };
}

class OtacInbox {
  constructor(agent) {
    this.agent = agent;
  }

  get nextTurn() {
    return [...this.agent._inboxTurn];
  }

  get nextStep() {
    return [...this.agent._inboxStep];
  }

  _queue(target) {
    if (target === 'next-turn') return this.agent._inboxTurn;
    if (target === 'next-step') return this.agent._inboxStep;
    throw new TypeError(`unknown inbox target "${String(target)}"`);
  }

  _record(target, start, removedCount, inserted) {
    const data = {
      target,
      start,
      inserted,
      ...(removedCount === 0 ? {} : { removedCount }),
    };
    try {
      this.agent.session.append('agent/inbox/spliced', data);
    } catch {
      // The in-memory queue remains authoritative for this driver. A durable
      // inbox record is an observability projection, not a prerequisite for
      // accepting a followup/steer.
    }
  }

  append(target, message) {
    this.splice(target, this._queue(target).length, 0, message);
  }

  prepend(target, message) {
    this.splice(target, 0, 0, message);
  }

  replace(target, message) {
    this.splice(target, 0, this._queue(target).length, message);
  }

  splice(target, start, deleteCount, ...items) {
    const queue = this._queue(target);
    const values = items.length === 1 && Array.isArray(items[0]) ? items[0] : items;
    const actualStart = start === undefined ? 0 : Math.max(0, Math.min(queue.length, Number(start) || 0));
    const actualDelete = deleteCount === undefined
      ? queue.length - actualStart
      : Math.max(0, Math.min(queue.length - actualStart, Number(deleteCount) || 0));
    const removed = queue.splice(actualStart, actualDelete, ...values);
    this._record(target, actualStart, removed.length, values);
    return removed;
  }

  remove(id) {
    for (const target of ['next-step', 'next-turn']) {
      const queue = this._queue(target);
      const index = queue.findIndex((message) => message?.id === id);
      if (index >= 0) return this.splice(target, index, 1)[0];
    }
    return undefined;
  }

  clear() {
    if (this.agent._inboxStep.length > 0) this.splice('next-step', 0, this.agent._inboxStep.length);
    if (this.agent._inboxTurn.length > 0) this.splice('next-turn', 0, this.agent._inboxTurn.length);
  }

  _claim() {
    const claimed = [];
    if (this.agent._inboxStep.length > 0) {
      claimed.push(...this.splice('next-step', 0, this.agent._inboxStep.length));
    }
    if (this.agent._inboxTurn.length > 0) {
      claimed.push(...this.splice('next-turn', 0, 1));
    }
    return claimed;
  }

  _hasPending() {
    return this.agent._inboxStep.length > 0 || this.agent._inboxTurn.length > 0;
  }
}

class OtacModel {
  constructor(agent, options) {
    this.agent = agent;
    this._fallback = options && typeof options.provider === 'string' && typeof options.model === 'string'
      ? { provider: options.provider, model: options.model, ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}) }
      : undefined;
    this._selection = this._fallback;
  }

  current() {
    return this._selection ? { ...this._selection } : undefined;
  }

  select(selection) {
    if (!selection || typeof selection.provider !== 'string' || selection.provider === ''
      || typeof selection.model !== 'string' || selection.model === '') {
      throw new TypeError('model.select requires a non-empty provider and model');
    }
    const next = {
      provider: selection.provider,
      model: selection.model,
      ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
        ? { reasoningEffort: selection.reasoningEffort }
        : {}),
    };
    this.agent.session.append('model/selection', next);
    this._selection = next;
  }
}

class OtacAgent {
  constructor(pluginCtx, agentCtx, session, options) {
    this.id = session.id;
    this.session = session;
    this.ctx = agentCtx;
    this.options = options ?? {};
    this._pluginCtx = pluginCtx;
    this._inboxTurn = [];
    this._inboxStep = [];
    this._phase = 'idle';
    this._disposed = false;
    this._turn = 0;
    this._abort = undefined;
    this._maintenanceAbort = undefined;
    this._wakeRequested = false;
    this._requestHeaderLogged = false;
    this._requestContextLogged = undefined;
    this._requestSurfaceGeneration = -1;
    this._activity = Promise.resolve();
    this.inbox = new OtacInbox(this);
    this.model = new OtacModel(this, this.options);
  }

  get status() {
    return this._phase === 'running' ? 'running' : 'idle';
  }

  async whenIdle() {
    for (;;) {
      const activity = this._activity;
      await activity;
      if (this._activity === activity) return;
    }
  }

  _assertOpen() {
    if (this._disposed) throw new Error('agent is disposed');
  }

  _startDriver() {
    if (this._disposed) return;
    if (this._phase !== 'idle') {
      this._wakeRequested = true;
      return;
    }
    this._phase = 'running';
    this._wakeRequested = false;
    const controller = new AbortController();
    this._abort = controller;
    const run = this._drive(controller.signal).catch((error) => {
      // _drive normally settles its own turn. This is a last-resort guard so a
      // bug cannot leave whenIdle() pending forever.
      if (!controller.signal.aborted) controller.abort({ kind: 'user' });
      void error;
    });
    this._activity = run.finally(() => {
      this._phase = 'idle';
      this._abort = undefined;
      if (this._wakeRequested && this.inbox._hasPending() && !this._disposed) {
        this._wakeRequested = false;
        this._startDriver();
      }
    });
  }

  _endTurn(turn, reason) {
    this.session.append('turn/end', { turn, reason });
  }

  async _ensureSystemPrompt(turn, step) {
    if (this.session.deriveMessages().some((message) => message.role === 'system')) return;
    let text = '';
    try {
      const assembly = await this.ctx.systemPrompt.assemble({});
      text = renderAssembly(assembly);
    } catch {
      // A prompt assembly failure must not make the turn unable to run. The
      // O-T-A-C developer directive still carries the mechanism context.
      return;
    }
    if (text.trim() === '') return;
    this.session.append('system/message', {
      turn,
      step,
      message: createSystemMessage(text),
    }, { surfaceOp: 'append' });
  }

  /**
   * Resolve the exact call configuration for the next request and bind its
   * adapter when the LLM service supports capability preparation. The bound
   * call materializes adapter defaults; a plain service still streams the
   * proposed config.
   */
  async _prepareRequest(signal) {
    const selection = this.model.current();
    if (!selection) throw new Error('agent has no model selection');
    const proposed = {
      provider: selection.provider,
      model: selection.model,
    };
    if (typeof this.options.maxTokens === 'number') proposed.maxTokens = this.options.maxTokens;
    if (typeof this.options.temperature === 'number') proposed.temperature = this.options.temperature;
    if (typeof selection.reasoningEffort === 'string') proposed.reasoningEffort = selection.reasoningEffort;
    let config = proposed;
    let preparedCall;
    if (this.ctx.llm && typeof this.ctx.llm.prepareCall === 'function') {
      try {
        preparedCall = await this.ctx.llm.prepareCall(proposed, signal);
        config = preparedCall?.config ?? proposed;
      } catch (error) {
        // Adapters that only implement streaming still accept the proposed
        // config through llm.stream(). The real dispatch surfaces the error if
        // the route is genuinely unusable; the header must still be logged.
        if (signal?.aborted) throw abortReason(signal);
        preparedCall = undefined;
        config = proposed;
      }
    }
    return { config, preparedCall };
  }

  /**
   * Append the native request/header snapshot (and route context) before a
   * real model request. DSH replay and epoch reconstruction fold these events,
   * so the O-T-A-C driver must log the same envelope the native loop logs.
   */
  _logRequestHeader(config, preparedCall) {
    const baseline = typeof this.session.requestHeader === 'function'
      ? this.session.requestHeader()
      : undefined;
    const generation = this.session.surface?.contentGeneration;
    const startsSeries = this._requestSurfaceGeneration !== generation;
    const event = nextRequestHeaderEvent({
      header: {
        config,
        ...(preparedCall?.adapterDefaults && Object.keys(preparedCall.adapterDefaults).length > 0
          ? { adapterDefaults: preparedCall.adapterDefaults }
          : {}),
      },
      baseline,
      logged: this._requestHeaderLogged,
      startsSeries,
    });
    if (event !== null) {
      this.session.append('request/header', event);
      this._requestHeaderLogged = true;
    }
    this._requestSurfaceGeneration = generation;

    const contextWindow = preparedCall?.context?.contextWindow;
    const systemPromptUpdate = preparedCall?.systemPromptUpdate;
    const requestContext = {
      provider: config.provider,
      model: config.model,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
    };
    const previous = this._requestContextLogged;
    if (
      previous === undefined
      || previous.provider !== requestContext.provider
      || previous.model !== requestContext.model
      || previous.contextWindow !== requestContext.contextWindow
      || previous.systemPromptUpdate !== requestContext.systemPromptUpdate
    ) {
      this.session.append('request/context', requestContext);
      this._requestContextLogged = requestContext;
    }
  }

  async _request(signal) {
    const { config, preparedCall } = await this._prepareRequest(signal);
    if (signal.aborted) throw abortReason(signal);
    // The header precedes message derivation, exactly like the native loop, so
    // the request boundary is reconstructible from the persisted session.
    this._logRequestHeader(config, preparedCall);
    const request = {
      ...config,
      messages: this.session.deriveMessages(),
      signal,
      sessionId: this.id,
    };
    let text = '';
    let sawDelta = false;
    const stream = preparedCall ? preparedCall.stream(request) : this.ctx.llm.stream(request);
    for await (const chunk of stream) {
      if (signal.aborted) throw abortReason(signal);
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text;
        sawDelta = true;
      } else if (!sawDelta && chunk?.type === 'block-end' && chunk.block?.type === 'text'
        && typeof chunk.block.text === 'string') {
        text += chunk.block.text;
      } else if (chunk?.type === 'finish') {
        if (chunk.reason?.kind === 'error') {
          throw new Error(chunk.reason.error?.message ?? 'model stream failed');
        }
        if (chunk.reason?.kind === 'aborted') throw abortReason(signal);
      }
    }
    return text;
  }

  _childText(messages) {
    const claimed = messages
      .map((message) => messageText(message))
      .filter((text) => text.trim() !== '');
    if (claimed.length > 0) return claimed.join('\n');
    const all = this.session.deriveMessages().filter((message) => message.role === 'user');
    return all.length > 0 ? messageText(all[all.length - 1]) : '';
  }

  _topic(text) {
    const match = text.match(/（主题[：:]\s*([^）]+)）/u);
    return match?.[1]?.trim() || '引导主题';
  }

  _directive({ observation, step, used, strategy, action }) {
    const responseType = observation.responseType;
    const observationLabel = responseType === 'Unresponsive'
      ? 'Unresponsive（无回应 / 沉默 / 没有回答 / silent / no response）'
      : `${responseType}（相关 / related / on-topic / relevant）`;
    const weight = strategy === 'Reinforcement'
      ? 'reinforcement praise 表扬 强化'
      : (strategy === 'Half-Assistance' || strategy === 'Full-Assistance')
        ? 'assistance assist 辅助 协助'
        : strategy === 'Instruction'
          ? 'instruction directive 指令'
          : '';
    const weightBlock = weight === ''
      ? ''
      : Array.from({ length: 12 }, () => weight).join('; ');
    return [
      'OTAC orchestration directive (developer context).',
      `Step ${step} of this turn.`,
      `Observe: childResponse=${JSON.stringify(observation.childResponse)}; responseType=${observationLabel}; topic=${JSON.stringify(observation.topic)}.`,
      'Think (four CoT stages, in order): 1. contextual-anchoring: anchor the child utterance and topic. 2. intra-turn-state-tracking: track strategies already used in this turn. 3. clinical-rule-application: choose the next behavioral strategy. 4. action-planning: prepare exactly one action for this step.',
      `Turn state: usedStrategies=${JSON.stringify(used)}; doNotRepeat=true; terminalStrategy=${TERMINAL_STRATEGY}; afterInstructionForcePause=true.`,
      `Current strategy: ${strategy}.`,
      `Act template: ${action.prompt}`,
      `Strategy menu (choose only the current strategy): ${DEFAULT_STRATEGIES.join(' | ')}.`,
      weightBlock === '' ? '' : `Strategy evidence (${strategy}): ${weightBlock}.`,
      strategy === GUARDED_STRATEGY
        ? 'Previous strategy is Instruction; the next decision must be Pause. Do not issue another model request after this step.'
        : '',
      'Correct: answer with JSON only: {"segments":[{"strategy":"<strategy>","text":"..."}]}. Put the selected strategy text in one or more segments. Any other strategy segment will be discarded by Correct; do not merge, paraphrase, or reorder kept text.',
    ].filter(Boolean).join('\n');
  }

  async _runOtac(turn, claimed, signal) {
    const childText = this._childText(claimed);
    const observation = observe({
      history: [],
      topic: this._topic(childText),
      childResponse: childText,
    });
    const used = [];
    for (let step = 1; step <= 5; step += 1) {
      if (signal.aborted) throw abortReason(signal);
      const decision = think({ observation, past: used, strategies: DEFAULT_STRATEGIES });
      if (decision.strategy === TERMINAL_STRATEGY) break;
      const action = decision.action ?? act({ strategy: decision.strategy });
      const directive = createSystemMessage(this._directive({
        observation,
        step,
        used,
        strategy: decision.strategy,
        action,
      }));
      this.session.append('step/start', { turn, step });
      // Session format v4 requires the first system message to be the protected
      // surface head and every system/message to sit inside an open step. The
      // base prompt is therefore logged at the turn's first step, before the
      // user messages and the O-T-A-C directive.
      await this._ensureSystemPrompt(turn, step);
      if (step === 1) for (const message of claimed) {
        this.session.append('user/message', message, { surfaceOp: 'append' });
      }
      // DSH's LLM projection strips developer messages (they only carry tool
      // additions/removals). The O-T-A-C directive must therefore travel as a
      // system message so the real model request actually contains it.
      this.session.append('system/message', { turn, step, message: directive }, { surfaceOp: 'append' });
      const raw = await this._request(signal);
      const segments = parseSegments(raw);
      let text;
      if (segments === null) {
        text = raw;
      } else {
        text = correct({ strategy: decision.strategy, segments }).text;
      }
      this.session.append('assistant/message', {
        turn,
        step,
        message: createAssistantMessage(text, this.model.current()),
        stream: [],
      }, { surfaceOp: 'append' });
      this.session.append('step/end', { turn, step });
      used.push(decision.strategy);
      if (text.trim() === '') break;
      if (decision.strategy === GUARDED_STRATEGY) break;
    }
  }

  async _drive(signal) {
    let openTurn = 0;
    try {
      while (!signal.aborted) {
        openTurn = ++this._turn;
        this.session.append('turn/start', { turn: openTurn });
        // Let the caller remove a just-enqueued message before it is claimed.
        // This is the native wakeup contract: a wake with no claimable input
        // still opens and closes a real turn without requesting the model.
        await Promise.resolve();
        const claimed = this.inbox._claim();
        if (claimed.length === 0) {
          this._endTurn(openTurn, { kind: 'completed' });
          openTurn = 0;
          break;
        }
        if (signal.aborted) throw abortReason(signal);
        await this._runOtac(openTurn, claimed, signal);
        if (signal.aborted) throw abortReason(signal);
        this._endTurn(openTurn, { kind: 'completed' });
        openTurn = 0;
        if (this._inboxTurn.length === 0) break;
      }
      if (signal.aborted && openTurn !== 0) {
        this._endTurn(openTurn, { kind: 'aborted', reason: abortReason(signal) });
        openTurn = 0;
      }
    } catch (error) {
      if (openTurn !== 0) {
        const reason = signal.aborted ? { kind: 'aborted', reason: abortReason(signal) } : errorEndReason(error);
        try {
          this._endTurn(openTurn, reason);
        } catch {
          // Session may already be detached during a shutdown race.
        }
      }
    }
  }

  async runMaintenance(job) {
    this._assertOpen();
    if (typeof job !== 'function') throw new TypeError('runMaintenance requires a callback');
    if (this._phase !== 'idle') await this.whenIdle();
    this._phase = 'maintenance';
    this._wakeRequested = false;
    const controller = new AbortController();
    this._maintenanceAbort = controller;
    const task = (async () => job(controller.signal))();
    this._activity = task.then(() => undefined, () => undefined);
    try {
      return await task;
    } finally {
      this._phase = 'idle';
      this._maintenanceAbort = undefined;
      const wake = this._wakeRequested;
      this._wakeRequested = false;
      if (wake && this.inbox._hasPending() && !this._disposed) this._startDriver();
    }
  }

  send(message, target = 'next-turn', wakeup = true) {
    this._assertOpen();
    if (!message || typeof message !== 'object') throw new TypeError('message must be an object');
    if (target !== 'next-turn' && target !== 'next-step') throw new TypeError(`unknown send target "${String(target)}"`);
    this.inbox.append(target, message);
    if (wakeup) {
      if (this._phase === 'idle') this._startDriver();
      else this._wakeRequested = true;
    }
    return Promise.resolve();
  }

  followup(message) {
    return this.send(message, 'next-turn', true);
  }

  steer(message) {
    return this.send(message, 'next-step', true);
  }

  inject(message) {
    return this.send(message, 'next-step', false);
  }

  cancel(cause = { kind: 'user' }, options = {}) {
    if (this._disposed) return;
    if (options?.keepInbox !== true) this.inbox.clear();
    this._wakeRequested = false;
    const controller = this._maintenanceAbort ?? this._abort;
    if (controller && !controller.signal.aborted) controller.abort(cause);
  }
}

/**
 * The real AgentFactory. It uses `prepare` + `enter` + `announce` so the
 * session and its agent share one ordered lifecycle, then publishes the agent
 * to the host registry and awaits the serial `agent/created` dispatch.
 */
export class OtacAgentFactory {
  constructor(ctx) {
    this.ctx = ctx;
  }

  /**
   * Take write ownership of a fresh session when a persistence backend is
   * mounted. The backend routes every later `session/event` for this id to the
   * returned handle; events that already exist in the session (a seeded
   * fork) are appended once before the handle is wired into the live store.
   * Without persistence the returned handle is `undefined` and the session
   * stays purely live, matching a profile that disables session storage.
   */
  async _openStoredSession(session, signal) {
    let persistence;
    try {
      persistence = typeof this.ctx.get === 'function' ? this.ctx.get('sessionPersistence') : undefined;
    } catch {
      persistence = undefined;
    }
    if (!persistence || typeof persistence.create !== 'function' || !session || !session.header) return undefined;
    const handle = await persistence.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...(signal === undefined ? {} : { signal }),
    });
    const stored = { handle, storedCount: 0 };
    const suffix = typeof session.snapshotEvents === 'function' ? session.snapshotEvents(0) : [];
    if (suffix.length > 0) await handle.append(suffix);
    stored.storedCount = suffix.length;
    return stored;
  }

  async _build(ownerCtx, session, options) {
    const scope = this.ctx.plugin(noopScope);
    const agentCtx = scope.ctx;
    let detachSession;
    let detachAgent;
    let stored;
    let agent;
    let disposing;
    const dispose = () => {
      if (disposing) return disposing;
      disposing = (async () => {
        if (agent) {
          agent.cancel({ kind: 'disposed' });
          await agent.whenIdle();
        }
        try {
          if (stored) await stored.handle.close();
        } catch {
          // A closed or failed backend handle must not block host teardown.
        }
        stored = undefined;
        detachAgent?.();
        detachAgent = undefined;
        detachSession?.();
        detachSession = undefined;
        if (agent) agent._disposed = true;
        try {
          await scope.dispose();
        } catch {
          // Scope teardown is best effort during host shutdown.
        }
      })();
      return disposing;
    };

    try {
      stored = await this._openStoredSession(session, options.signal);
      detachSession = agentCtx.sessions.enter(session);
      agentCtx.sessions.announce(session);
      agent = new OtacAgent(this.ctx, agentCtx, session, options.agentOptions ?? {});
      const commit = await options.setup?.(agentCtx, agent);
      commit?.commit?.();
      detachAgent = this.ctx.agents.enter(agent);
      await this.ctx.agents.announce(agent, 'startup', options.signal);
      if (typeof ownerCtx?.effect === 'function') {
        try {
          ownerCtx.effect(() => dispose, 'otac.agent-handle');
        } catch {
          // Ownership cleanup is optional when the caller stores the handle.
        }
      }
      return { agent, dispose };
    } catch (error) {
      await dispose().catch(() => {});
      throw error;
    }
  }

  async createAgent(ownerCtx, options) {
    if (!options || typeof options.sessionId !== 'string' || options.sessionId === '') {
      throw new TypeError('createAgent requires a sessionId');
    }
    const session = this.ctx.sessions.prepare(options.sessionId, {
      meta: options.meta ?? {},
      ...(options.seed === undefined ? {} : { seed: options.seed }),
    });
    return this._build(ownerCtx, session, options);
  }

  async resume() {
    // A persisted resume needs sessionPersistence, which this orchestration
    // plugin does not inject. Failing explicitly is preferable to creating a
    // blank session while claiming to have resumed one.
    throw new Error('otac-orchestration does not support resume without sessionPersistence');
  }
}

/** Install the factory and prompt variables in the plugin scope. */
export function apply(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply requires a Cordis context');
  const factory = new OtacAgentFactory(ctx);
  const effect = (callback, label) => {
    if (typeof ctx.effect === 'function') return ctx.effect(callback, label);
    return callback();
  };
  effect(() => ctx.agents.setFactory(factory), 'otac.agents.setFactory()');
  effect(() => ctx.systemPrompt.variable('provider', () => ''), 'otac.systemPrompt.variable(provider)');
  effect(() => ctx.systemPrompt.variable('model', () => ''), 'otac.systemPrompt.variable(model)');
}

export default { name, inject, apply, OtacAgentFactory };