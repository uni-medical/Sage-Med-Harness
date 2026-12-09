// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'mh-shared-react-loop';
export const inject = ['loader', 'agents', 'tools', 'systemPrompt'];

const PLUGIN_PREFIX = 'mhSharedReactLoop';
const DEFAULT_MAX_STEPS = 500;
const DEFAULT_INPUT_BUDGET = 65536;
const DEFAULT_RESERVE_RATIO = 0.05;
const DEFAULT_COMPACT_AT = 0.8;
const DEFAULT_TOOL_RESULT_CAP = 24000;
const DEFAULT_MAX_ELAPSED_MS = 3600000;
const DEFAULT_KEEP_RECENT = 6;

export const COMPONENTS = Object.freeze(['contextManagement', 'planning', 'toolExposure']);
export const TOOL_EXPOSURE_MODES = Object.freeze(['direct', 'search']);

export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const components = cfg.components && typeof cfg.components === 'object' ? cfg.components : {};
  const toolExposure = components.toolExposure && typeof components.toolExposure === 'object' ? components.toolExposure : {};
  const mode = toolExposure.mode === undefined ? 'direct' : toolExposure.mode;
  if (!TOOL_EXPOSURE_MODES.includes(mode)) {
    throw new TypeError(`toolExposure.mode must be one of ${TOOL_EXPOSURE_MODES.join(', ')}`);
  }
  const num = (value, fallback, label, { min = 0, integer = false } = {}) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${label} must be a finite number`);
    if (integer && !Number.isInteger(value)) throw new TypeError(`${label} must be an integer`);
    if (value < min) throw new RangeError(`${label} must be >= ${min}`);
    return value;
  };
  const reserveRatio = num(cfg.reserveRatio, DEFAULT_RESERVE_RATIO, 'reserveRatio');
  if (reserveRatio < 0 || reserveRatio >= 1) throw new RangeError('reserveRatio must be in [0, 1)');
  const compactAt = num(cfg.compactAt, DEFAULT_COMPACT_AT, 'compactAt');
  if (compactAt <= 0 || compactAt > 1) throw new RangeError('compactAt must be in (0, 1]');
  return {
    maxSteps: num(cfg.maxSteps, DEFAULT_MAX_STEPS, 'maxSteps', { min: 1, integer: true }),
    inputBudget: num(cfg.inputBudget, DEFAULT_INPUT_BUDGET, 'inputBudget', { min: 1, integer: true }),
    reserveRatio,
    compactAt,
    keepRecent: num(cfg.keepRecent, DEFAULT_KEEP_RECENT, 'keepRecent', { min: 1, integer: true }),
    toolResultCap: num(cfg.toolResultCap, DEFAULT_TOOL_RESULT_CAP, 'toolResultCap', { min: 1, integer: true }),
    maxElapsedMs: num(cfg.maxElapsedMs, DEFAULT_MAX_ELAPSED_MS, 'maxElapsedMs', { min: 1, integer: true }),
    components: {
      contextManagement: components.contextManagement !== false,
      planning: components.planning !== false,
      toolExposure: { enabled: toolExposure.enabled !== false, mode },
    },
  };
}

export function effectiveInputBudget(config) {
  const cfg = normalizeConfig(config);
  return Math.max(1, Math.floor(cfg.inputBudget * (1 - cfg.reserveRatio)));
}

export function estimateTokens(text) {
  if (typeof text !== 'string') return 0;
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    total += 4;
    total += estimateTokens(typeof message.content === 'string' ? message.content : '');
    if (Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) {
        total += estimateTokens(typeof call?.name === 'string' ? call.name : '');
        total += estimateTokens(typeof call?.arguments === 'string' ? call.arguments : JSON.stringify(call?.arguments ?? ''));
      }
    }
  }
  return total;
}

export function shouldCompact(messages, config) {
  const cfg = normalizeConfig(config);
  if (!cfg.components.contextManagement) return false;
  const budget = effectiveInputBudget(cfg);
  const threshold = Math.floor(budget * cfg.compactAt);
  return estimateMessagesTokens(messages) >= threshold;
}

export function compactHistory(messages, config) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(messages)) throw new TypeError('messages must be an array');
  if (!cfg.components.contextManagement) {
    return { messages: messages.slice(), compacted: false, droppedCount: 0, summary: null };
  }
  if (messages.length <= cfg.keepRecent) {
    return { messages: messages.slice(), compacted: false, droppedCount: 0, summary: null };
  }
  const keep = messages.slice(messages.length - cfg.keepRecent);
  const dropped = messages.slice(0, messages.length - cfg.keepRecent);
  const lines = [];
  for (const message of dropped) {
    if (!message || typeof message !== 'object') continue;
    const role = typeof message.role === 'string' ? message.role : 'unknown';
    const body = typeof message.content === 'string' ? message.content.replace(/\s+/g, ' ').trim() : '';
    const toolNames = Array.isArray(message.toolCalls)
      ? message.toolCalls.map((call) => (typeof call?.name === 'string' ? call.name : '?')).join(',')
      : '';
    const head = body.length > 160 ? `${body.slice(0, 160)}…` : body;
    lines.push(`- [${role}]${toolNames ? ` tools=${toolNames}` : ''} ${head}`.trim());
  }
  const summary = lines.length > 0 ? `Earlier turns (compressed):\n${lines.join('\n')}` : null;
  const next = summary ? [{ role: 'system', content: summary, compressed: true }, ...keep] : keep;
  return { messages: next, compacted: true, droppedCount: dropped.length, summary };
}

export function createPlanState() {
  return { steps: [], updatedAt: null };
}

export function applyPlanUpdate(planState, payload) {
  if (!planState || typeof planState !== 'object') throw new TypeError('planState must be an object');
  if (!payload || typeof payload !== 'object') throw new TypeError('plan payload must be an object');
  if (!Array.isArray(payload.steps)) throw new TypeError('plan payload.steps must be an array');
  const steps = payload.steps.map((step, index) => {
    if (!step || typeof step !== 'object') throw new TypeError(`plan step ${index} must be an object`);
    const title = typeof step.title === 'string' ? step.title.trim() : '';
    if (title.length === 0) throw new TypeError(`plan step ${index} needs a non-empty title`);
    const status = step.status === undefined ? 'pending' : step.status;
    if (!['pending', 'in_progress', 'done', 'blocked'].includes(status)) {
      throw new TypeError(`plan step ${index} has invalid status ${String(status)}`);
    }
    return { title, status };
  });
  return { steps, updatedAt: Date.now() };
}

export function renderPlan(planState) {
  if (!planState || !Array.isArray(planState.steps) || planState.steps.length === 0) return null;
  const mark = { pending: '[ ]', in_progress: '[~]', done: '[x]', blocked: '[!]' };
  const body = planState.steps.map((step, index) => `${index + 1}. ${mark[step.status] ?? '[ ]'} ${step.title}`).join('\n');
  return `Current plan:\n${body}`;
}

export function planProgress(planState) {
  if (!planState || !Array.isArray(planState.steps) || planState.steps.length === 0) {
    return { total: 0, done: 0, remaining: 0, complete: false };
  }
  const done = planState.steps.filter((step) => step.status === 'done').length;
  return { total: planState.steps.length, done, remaining: planState.steps.length - done, complete: done === planState.steps.length };
}

export function createExposureState() {
  return { discovered: new Set(), rejectedCalls: 0, discoveryCalls: 0 };
}

export function visibleTools(tools, exposureState, config) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
  if (!cfg.components.toolExposure.enabled) return tools.slice();
  if (cfg.components.toolExposure.mode === 'direct') return tools.slice();
  const discovered = exposureState && exposureState.discovered instanceof Set ? exposureState.discovered : new Set();
  return tools.filter((tool) => discovered.has(tool?.name));
}

export function gateToolCall(toolName, tools, exposureState, config) {
  const cfg = normalizeConfig(config);
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return { allowed: false, reason: 'invalid-tool-name' };
  }
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
  const known = tools.some((tool) => tool?.name === toolName);
  if (!known) return { allowed: false, reason: 'unknown-tool' };
  if (!cfg.components.toolExposure.enabled || cfg.components.toolExposure.mode === 'direct') {
    return { allowed: true, reason: 'direct-exposure' };
  }
  const discovered = exposureState && exposureState.discovered instanceof Set ? exposureState.discovered : new Set();
  if (discovered.has(toolName)) return { allowed: true, reason: 'discovered' };
  if (exposureState && typeof exposureState === 'object') exposureState.rejectedCalls += 1;
  return { allowed: false, reason: 'not-discovered' };
}

export function recordDiscovery(toolName, tools, exposureState) {
  if (typeof toolName !== 'string' || toolName.length === 0) throw new TypeError('toolName must be a non-empty string');
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
  if (!tools.some((tool) => tool?.name === toolName)) return { discovered: false, reason: 'unknown-tool' };
  if (!exposureState || !(exposureState.discovered instanceof Set)) throw new TypeError('exposureState must come from createExposureState');
  exposureState.discovered.add(toolName);
  exposureState.discoveryCalls += 1;
  return { discovered: true, reason: 'ok' };
}

export function truncateToolResult(text, config) {
  const cfg = normalizeConfig(config);
  if (typeof text !== 'string') return '';
  if (text.length <= cfg.toolResultCap) return text;
  return `${text.slice(0, cfg.toolResultCap)}\n[truncated ${text.length - cfg.toolResultCap} chars]`;
}

export function decideStop(state, config) {
  const cfg = normalizeConfig(config);
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  const steps = Number.isInteger(state.steps) ? state.steps : 0;
  const elapsedMs = typeof state.elapsedMs === 'number' ? state.elapsedMs : 0;
  if (state.cancelled === true) return { stop: true, reason: 'cancelled' };
  if (state.finalAnswer !== undefined && state.finalAnswer !== null) return { stop: true, reason: 'final-answer' };
  if (steps >= cfg.maxSteps) return { stop: true, reason: 'max-steps' };
  if (elapsedMs >= cfg.maxElapsedMs) return { stop: true, reason: 'deadline' };
  if (state.pendingToolCalls === 0 && state.lastTurnHadNoToolCalls === true) return { stop: true, reason: 'no-tool-calls' };
  return { stop: false, reason: null };
}

export function buildContextSections({ instructions, tools, plan, history, config }) {
  const cfg = normalizeConfig(config);
  const sections = [];
  if (typeof instructions === 'string' && instructions.length > 0) {
    sections.push({ name: `${PLUGIN_PREFIX}.instructions`, order: 10, text: instructions });
  }
  if (cfg.components.planning) {
    const rendered = renderPlan(plan);
    if (rendered) sections.push({ name: `${PLUGIN_PREFIX}.plan`, order: 20, text: rendered });
  }
  const exposure = cfg.components.toolExposure;
  const toolList = Array.isArray(tools) ? tools : [];
  if (exposure.enabled && exposure.mode === 'search') {
    sections.push({
      name: `${PLUGIN_PREFIX}.toolDiscovery`,
      order: 30,
      text: 'Tools are hidden behind discovery. Call tool_search to find a tool, then call it by name.',
    });
  } else if (toolList.length > 0) {
    const lines = toolList.map((tool) => `- ${tool.name}: ${typeof tool.description === 'string' ? tool.description : ''}`.trim());
    sections.push({ name: `${PLUGIN_PREFIX}.tools`, order: 30, text: `Available tools:\n${lines.join('\n')}` });
  }
  if (Array.isArray(history) && history.length > 0) {
    sections.push({ name: `${PLUGIN_PREFIX}.history`, order: 40, text: history.map((m) => `[${m.role}] ${m.content ?? ''}`).join('\n') });
  }
  return sections;
}

export function validateAblation(base, variant) {
  const a = normalizeConfig(base);
  const b = normalizeConfig(variant);
  const changed = [];
  for (const key of COMPONENTS) {
    const av = JSON.stringify(a.components[key]);
    const bv = JSON.stringify(b.components[key]);
    if (av !== bv) changed.push(key);
  }
  const fixedKeys = ['maxSteps', 'inputBudget', 'reserveRatio', 'compactAt', 'keepRecent', 'toolResultCap', 'maxElapsedMs'];
  const fixedViolations = fixedKeys.filter((key) => a[key] !== b[key]);
  return { valid: changed.length === 1 && fixedViolations.length === 0, changed, fixedViolations };
}

export const CONTROL_SERVICE = 'mhSharedReactLoop';
export const COMPACTION_SUMMARY_PREFIX = 'Earlier turns were compacted';
export const PLAN_TOOL = 'update_plan';
export const TOOL_SEARCH = 'tool_search';

const RUN_CODE_TOOL = 'run_code';
const SUMMARY_LINE_LIMIT = 160;

/**
 * Deep-merge a partial override into an already-normalized configuration. Only
 * object-valued settings are merged (`components`, `components.toolExposure`);
 * every other key replaces the previous value, so one override can change one
 * component without discarding the rest of the effective configuration.
 */
export function mergeConfig(base, overrides) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) throw new TypeError('base config must be an object');
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('configure(agent, overrides) needs a plain object of overrides');
  }
  const merged = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (key === 'components') {
      if (value === null) continue;
      if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('components must be an object');
      const components = { ...(base.components ?? {}) };
      for (const [name, setting] of Object.entries(value)) {
        if (setting === undefined) continue;
        if (name === 'toolExposure') {
          if (setting === null) continue;
          if (typeof setting !== 'object' || Array.isArray(setting)) {
            throw new TypeError('components.toolExposure must be an object');
          }
          components.toolExposure = { ...(components.toolExposure ?? {}), ...setting };
          continue;
        }
        components[name] = setting;
      }
      merged.components = components;
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Decide whether the declared step budget or wall-clock deadline ends the
 * current turn. The stop is reported at the step boundary that was already
 * admitted, so the admitted request still runs and the batch closes the turn.
 */
export function budgetDecision(position, config) {
  const cfg = normalizeConfig(config);
  if (!position || typeof position !== 'object') throw new TypeError('position must be an object');
  const step = Number.isInteger(position.step) ? position.step : 0;
  const elapsedMs = typeof position.elapsedMs === 'number' ? position.elapsedMs : 0;
  if (elapsedMs >= cfg.maxElapsedMs) return { stop: true, reason: 'deadline' };
  if (step >= cfg.maxSteps) return { stop: true, reason: 'max-steps' };
  return { stop: false, reason: null };
}

/**
 * Render the shadowed surface entries as one deterministic summary message.
 * Every removed event is cited by the replacement, so Session validation can
 * still reject an incomplete replacement instead of losing transcript entries.
 */
export function buildCompactionSummary(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const lines = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const role = typeof entry.role === 'string' && entry.role.length > 0 ? entry.role : 'context';
    const body = typeof entry.text === 'string' ? entry.text.replace(/\s+/g, ' ').trim() : '';
    const head = body.length > SUMMARY_LINE_LIMIT ? `${body.slice(0, SUMMARY_LINE_LIMIT)}...` : body;
    lines.push(`- [${role}] ${head}`.trim());
  }
  if (lines.length === 0) return null;
  return `${COMPACTION_SUMMARY_PREFIX} to stay within the input budget:\n${lines.join('\n')}`;
}

/**
 * Mount the shared ReAct loop and publish the paper's executed mechanisms.
 *
 * The Entry is an *assembly* replacement: the host's declarative
 * `@deepseek-ai/dsh-agent-loop` row is disabled by `replaces`, and this plugin
 * loads that same package through the profile loader and mounts its real
 * `AgentLoop`. Agent creation, the Session log, the turn lifecycle and the
 * native AgentFactory therefore stay host code. What changes is the mechanism
 * set composed around the loop: planning state and its tool, context
 * management at the step boundary, discovery-gated tool exposure, and the
 * budget/deadline termination of a turn.
 */
export async function apply(ctx, config) {
  const base = normalizeConfig(config);
  const states = new WeakMap();

  /** Per-Agent mechanism state; created for any real Agent handle. */
  const stateFor = (agent) => {
    if (!agent || typeof agent !== 'object') return undefined;
    const known = states.get(agent);
    if (known !== undefined) return known;
    const state = createAgentState(agent, base);
    states.set(agent, state);
    return state;
  };

  const configOf = (agent) => {
    const state = agent ? states.get(agent) : undefined;
    return state === undefined ? base : state.config;
  };

  // The shared ReAct loop stays the host implementation; only the declarative
  // row is replaced by this explicit mount.
  const { AgentLoop } = await ctx.loader.import('@deepseek-ai/dsh-agent-loop', () => {});
  if (typeof AgentLoop !== 'function') throw new TypeError('the runtime must export the native AgentLoop class');
  await ctx.plugin(AgentLoop, { agents: [] }).await();

  // The control service is the runtime switch the paper's ablations need: one
  // real Agent, reconfigured in place, with its execution trace observable.
  ctx.provide(CONTROL_SERVICE, {
    configure(agent, overrides) {
      const state = stateFor(agent);
      if (state === undefined) throw new TypeError(`${CONTROL_SERVICE}.configure(agent, overrides) needs a real Agent handle`);
      state.config = normalizeConfig(mergeConfig(state.config, overrides));
      applyExposureRestriction(state);
      return state.config;
    },
    status(agent) {
      const state = stateFor(agent);
      if (state === undefined) throw new TypeError(`${CONTROL_SERVICE}.status(agent) needs a real Agent handle`);
      return describeState(state);
    },
  });

  // A later-created Agent inherits the mount configuration; `configure` can
  // then switch one component for that Agent only.
  ctx.on('agent/created', ({ agent }) => {
    stateFor(agent);
  });

  // Planning: the tool schema is always registered, but `when` decides whether
  // the step's model request may use it, so an Agent can switch planning off
  // after creation. The section renders the current replacement plan only.
  ctx.tools.register(planToolDefinition(stateFor), {
    when: ({ agent }) => configOf(agent).components.planning,
  });
  ctx.systemPrompt.section({
    name: `${PLUGIN_PREFIX}.plan`,
    order: 20,
    // Model-supplied step titles must never be treated as prompt templates.
    interpolate: false,
    text: ({ scope }) => {
      const state = scope ? states.get(scope) : undefined;
      if (state === undefined || !state.config.components.planning) return '';
      return renderPlan(state.plan) ?? '';
    },
  });

  // Tool exposure: in search mode the task tools are hidden from the model
  // request and only a real discovery call makes one callable again.
  ctx.tools.register(searchToolDefinition(stateFor), {
    when: ({ agent }) => exposureModeOf(configOf(agent)) === 'search',
  });
  ctx.systemPrompt.section({
    name: `${PLUGIN_PREFIX}.toolDiscovery`,
    order: 30,
    interpolate: false,
    text: ({ scope }) => {
      const state = scope ? states.get(scope) : undefined;
      if (state === undefined || exposureModeOf(state.config) !== 'search') return '';
      return `Tool exposure mode is search: most tools are hidden from this request. Call ${TOOL_SEARCH} with a query to discover a tool, then call the discovered tool by name.`;
    },
  });

  // Step boundary: count the step, apply context management, and decide
  // whether this turn must end after the admitted step. The hook never rejects
  // the step — a rejected step would close the turn as `blocked` behind the
  // user's back and leave the queued work unfinished.
  ctx.on('agent/pre-step', async (payload, next) => {
    const state = stateFor(payload?.agent);
    if (state !== undefined) advanceStep(state, payload);
    return next();
  });

  // Discovery gate: a hidden task tool is denied by policy (not by lookup), so
  // the model sees a real tool result that names the missing discovery step.
  ctx.on('tools/pre-execute', (exec, next) => {
    const state = exec?.agent ? states.get(exec.agent) : undefined;
    if (state === undefined) return next();
    if (exposureModeOf(state.config) !== 'search') return next();
    const name = typeof exec.name === 'string' ? exec.name : '';
    if (name === PLAN_TOOL || name === TOOL_SEARCH) return next();
    if (!globalToolNames(state.agent.ctx.tools).includes(name)) return next();
    if (state.exposure.discovered.has(name)) return next();
    state.exposure.rejectedCalls += 1;
    return Promise.resolve({ kind: 'deny', reason: `${name} is not discovered yet; call ${TOOL_SEARCH} first` });
  });

  // Termination: the admitted tool batch concludes the turn, so `turn/end`
  // reports `completed` and the queue drains instead of wedging. `concludeTurn`
  // must be called before the body resolves — the success result reads the flag.
  ctx.on('tools/execute', async (exec, next) => {
    const state = exec?.agent ? states.get(exec.agent) : undefined;
    if (state === undefined || state.concludePending !== true) return next();
    state.concludePending = false;
    if (typeof exec.concludeTurn === 'function') exec.concludeTurn();
    const result = await next();
    // A failed call cannot conclude a turn; keep the pending stop for the next
    // admitted call instead of silently losing the budget termination.
    if (result?.isError === true) state.concludePending = true;
    return result;
  });
}

/** Effective exposure mode, with `enabled: false` reported as `off`. */
function exposureModeOf(config) {
  const exposure = config.components.toolExposure;
  return exposure.enabled ? exposure.mode : 'off';
}

/** Per-Agent mechanism state. Nothing here is shared between Agents. */
function createAgentState(agent, config) {
  if (!agent || typeof agent !== 'object' || !agent.ctx) throw new TypeError('installAgentMechanisms needs a real Agent');
  if (!agent.session || typeof agent.session.append !== 'function') {
    throw new TypeError('installAgentMechanisms needs a session-backed Agent');
  }
  const state = {
    agent,
    config: normalizeConfig(config),
    startedAt: Date.now(),
    steps: 0,
    stopReason: null,
    compactions: 0,
    shadowedEvents: 0,
    plan: createPlanState(),
    planUpdates: 0,
    exposure: createExposureState(),
    concludePending: false,
    releaseExposure: undefined,
    lastCompaction: null,
    lastToolError: null,
  };
  applyExposureRestriction(state);
  return state;
}

/**
 * Install the per-Agent mechanisms on one real Agent. The Entry's own mount
 * path uses the same factory, so the exported helper is the identical
 * mechanism set rather than a parallel implementation.
 */
export function installAgentMechanisms(agent, config, states = new WeakMap()) {
  const state = createAgentState(agent, config);
  states.set(agent, state);
  return state;
}

/** The paper's execution trace for one Agent. */
function describeState(state) {
  const cfg = state.config;
  const threshold = Math.floor(effectiveInputBudget(cfg) * cfg.compactAt);
  return {
    steps: state.steps,
    stopReason: state.stopReason,
    plan: {
      steps: state.plan.steps.map((step) => ({ title: step.title, status: step.status })),
      updatedAt: state.plan.updatedAt,
    },
    planUpdates: state.planUpdates,
    context: {
      compactions: state.compactions,
      shadowedEvents: state.shadowedEvents,
      inputBudget: cfg.inputBudget,
      effectiveInputBudget: effectiveInputBudget(cfg),
      threshold,
      compactAt: cfg.compactAt,
      keepRecent: cfg.keepRecent,
      lastCompaction: state.lastCompaction,
    },
    exposure: {
      enabled: cfg.components.toolExposure.enabled,
      mode: exposureModeOf(cfg),
      discovered: [...state.exposure.discovered],
      rejectedCalls: state.exposure.rejectedCalls,
      discoveryCalls: state.exposure.discoveryCalls,
    },
    config: cfg,
    lastToolError: state.lastToolError,
  };
}

/**
 * Advance one real step boundary: count the step, compact the surface when the
 * declared budget is crossed, and arm the termination of this turn.
 */
function advanceStep(state, payload) {
  const step = Number.isInteger(payload?.step) && payload.step > 0 ? payload.step : state.steps + 1;
  state.steps = step;
  state.concludePending = false;
  const verdict = budgetDecision({ step, elapsedMs: Date.now() - state.startedAt }, state.config);
  if (verdict.stop) {
    state.stopReason = verdict.reason;
    state.concludePending = true;
  }
  if (state.config.components.contextManagement !== true) return;
  try {
    const compaction = compactSurface(state.agent.session, state);
    if (compaction !== null) {
      state.compactions += 1;
      state.shadowedEvents += compaction.shadowed;
      state.lastCompaction = compaction;
    }
  } catch (error) {
    state.lastToolError = messageOf(error);
  }
}

/**
 * Replace the shadowed part of the real session surface with one summary
 * message. The replacement is logged through the Session API, cites every
 * shadowed event, keeps the leading system node untouched and leaves the most
 * recent `keepRecent` nodes in place.
 */
function compactSurface(session, state) {
  const cfg = state.config;
  const threshold = Math.floor(effectiveInputBudget(cfg) * cfg.compactAt);
  if (estimateHistoryTokens(session.deriveMessages()) < threshold) return null;
  const nodes = [...session.surface.nodes];
  let first = 0;
  while (first < nodes.length && session.eventAt(nodes[first])?.type === 'system/message') first += 1;
  const keep = Math.max(1, cfg.keepRecent);
  let end = nodes.length - keep;
  if (end <= first) return null;
  // Keep the tail aligned on a message boundary: a kept tool/result would
  // otherwise lose the assistant call it answers.
  while (end < nodes.length && session.eventAt(nodes[end])?.type === 'tool/result') end += 1;
  if (end <= first) return null;
  const removed = nodes.slice(first, end);
  const entries = [];
  for (const seq of removed) {
    const event = session.eventAt(seq);
    if (!event) continue;
    const text = textOfEvent(event);
    // Never compact an existing summary into a second summary.
    if (text.includes(COMPACTION_SUMMARY_PREFIX)) return null;
    entries.push({ role: eventRole(event), text });
  }
  const summary = buildCompactionSummary(entries);
  if (summary === null) return null;
  session.append('user/message', {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: summary }],
    source: { kind: 'user' },
  }, {
    surfaceOp: { op: 'replace', startSeq: removed[0], endSeq: removed[removed.length - 1] },
    sourceEventSeqs: removed,
  });
  return {
    startSeq: removed[0],
    endSeq: removed[removed.length - 1],
    shadowed: removed.length,
  };
}

/** Role label of one surface event for the compaction summary. */
function eventRole(event) {
  const type = typeof event?.type === 'string' ? event.type : '';
  if (type === 'tool/result') return 'tool';
  if (type.startsWith('assistant')) return 'assistant';
  if (type === 'system/message') return 'system';
  if (type.startsWith('user')) return 'user';
  return 'context';
}

/** Apply or lift the scoped restriction that hides undiscovered tools. */
function applyExposureRestriction(state) {
  const tools = state.agent?.ctx?.tools;
  if (!tools || typeof tools.restrict !== 'function') return;
  if (typeof state.releaseExposure === 'function') {
    try {
      state.releaseExposure();
    } catch (error) {
      state.lastToolError = messageOf(error);
    }
    state.releaseExposure = undefined;
  }
  if (exposureModeOf(state.config) !== 'search') return;
  const allowed = new Set([PLAN_TOOL, TOOL_SEARCH, ...state.exposure.discovered]);
  const deny = globalToolNames(tools).filter((name) => !allowed.has(name) && name !== RUN_CODE_TOOL);
  if (deny.length === 0) return;
  try {
    // A scoped restriction is the only mechanism that removes a global tool
    // from this Agent's resolved step tool set.
    state.releaseExposure = tools.restrict({ deny });
  } catch (error) {
    state.lastToolError = messageOf(error);
  }
}

/** Current global capability names, before any scoped restriction. */
function globalToolNames(tools) {
  if (!tools || typeof tools.definitions !== 'function') return [];
  const names = [];
  for (const definition of tools.definitions()) {
    if (definition && typeof definition.name === 'string' && !names.includes(definition.name)) {
      names.push(definition.name);
    }
  }
  return names;
}

/** The discovery domain: real tools minus the two orchestration tools. */
function searchableTools(tools) {
  if (!tools || typeof tools.definitions !== 'function') return [];
  const domain = [];
  for (const definition of tools.definitions()) {
    if (!definition || typeof definition.name !== 'string') continue;
    if (definition.name === PLAN_TOOL || definition.name === TOOL_SEARCH) continue;
    if (domain.some((tool) => tool.name === definition.name)) continue;
    domain.push({
      name: definition.name,
      description: typeof definition.description === 'string' ? definition.description : '',
    });
  }
  return domain;
}

/** Register the planning tool; every update is scoped by `exec.agent`. */
function planToolDefinition(stateFor) {
  return {
    name: PLAN_TOOL,
    description: 'Create or replace the current working plan. Pass every step with its current status; the update replaces the previous plan.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        steps: {
          type: 'array',
          description: 'The complete plan; earlier steps are replaced, not appended.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              title: { type: 'string', description: 'Short imperative description of one step.' },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done', 'blocked'],
                description: 'Current state of the step.',
              },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['steps'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string' },
                status: { type: 'string' },
              },
              required: ['title', 'status'],
            },
          },
        },
        required: ['steps'],
      },
      render: (_args, value) => [{ type: 'text', text: renderPlan(value) ?? 'The plan is empty.' }],
    },
    execute: async (args, exec) => {
      const state = stateFor(exec?.agent);
      if (state === undefined) throw new TypeError(`${PLAN_TOOL} is unavailable outside a managed Agent turn`);
      if (!state.config.components.planning) throw new TypeError(`${PLAN_TOOL} is disabled for this Agent`);
      // Validate before mutating: a rejected update must leave the accepted
      // plan in place instead of half-applying it.
      const next = applyPlanUpdate(state.plan, args);
      state.plan = next;
      state.planUpdates += 1;
      return { steps: next.steps };
    },
  };
}

/** Register the discovery tool; a grant is always scoped to the calling Agent. */
function searchToolDefinition(stateFor) {
  return {
    name: TOOL_SEARCH,
    description: 'Search the available tools by name or description. Call this before using a newly discovered tool.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Words to match against tool names and descriptions.' },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tools: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
              },
              required: ['name', 'description'],
            },
          },
        },
        required: ['tools'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.tools.length === 0
          ? 'No matching tools. Try a broader query.'
          : value.tools.map((tool) => `${tool.name}: ${tool.description}`).join('\n'),
      }],
    },
    execute: async (args, exec) => {
      const state = stateFor(exec?.agent);
      if (state === undefined) throw new TypeError(`${TOOL_SEARCH} is unavailable outside a managed Agent turn`);
      if (exposureModeOf(state.config) !== 'search') throw new TypeError(`${TOOL_SEARCH} is disabled for this Agent`);
      const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
      if (query.length === 0) throw new TypeError(`${TOOL_SEARCH}.query must be a non-empty string`);
      // Discovery enumerates the unrestricted global set: the Agent's own view
      // is exactly what is missing the hidden tool.
      const domain = searchableTools(state.agent.ctx.tools);
      const matches = domain
        .filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(query))
        .slice(0, 12);
      for (const tool of matches) recordDiscovery(tool.name, domain, state.exposure);
      applyExposureRestriction(state);
      return { tools: matches };
    },
  };
}

/** Render the textual payload of a surface event for the compaction summary. */
function textOfEvent(event) {
  const data = event && event.data;
  if (!data) return '';
  const message = data.message ?? data;
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ');
}

/** History-token estimate that includes structured content blocks. */
export function estimateHistoryTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((total, message) => total + estimateTokens(JSON.stringify(message ?? '')), 0);
}

/** Message text for an arbitrary thrown value. */
function messageOf(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
}