// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'astral-orchestrator-loop';
export const inject = ['agents', 'tools', 'systemPrompt'];

const SERVICE_KEY = 'astralOrchestrator';
/** Model-visible orchestration entry registered into the host tool surface. */
export const TOOL_NAME = 'astral_orchestrate';
/** Runtime-context name that advertises the orchestration entry to the model. */
export const GUIDANCE_CONTEXT = 'astral-orchestrator:entry';
const ENTRY_CONTEXT_ORDER = 130;
const MAX_STEPS_DEFAULT = 32;
const MAX_REPLANS_DEFAULT = 16;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function asArray(v) {
  return Array.isArray(v) ? v : [];
}

/**
 * Compute the attenuated scope set = intersection of user scopes and agent scopes.
 * Pure. Returns a sorted, de-duplicated array of strings.
 */
export function attenuateScopes(userScopes, agentScopes) {
  const u = new Set(asArray(userScopes).filter(isNonEmptyString));
  const a = new Set(asArray(agentScopes).filter(isNonEmptyString));
  const out = [];
  for (const s of u) {
    if (a.has(s)) out.push(s);
  }
  out.sort();
  return out;
}

/**
 * Filter a flat list of tool descriptors by the agent's effective authority.
 * A tool is admitted iff every scope it requires is present in the attenuated
 * scope set AND every role it requires is present in the agent role set.
 * Pure. Returns a new array preserving input order.
 */
export function filterToolsByAuthority(tools, { scopes = [], roles = [] } = {}) {
  const scopeSet = new Set(asArray(scopes).filter(isNonEmptyString));
  const roleSet = new Set(asArray(roles).filter(isNonEmptyString));
  const out = [];
  for (const t of asArray(tools)) {
    if (!t || !isNonEmptyString(t.name)) continue;
    const reqScopes = asArray(t.requiredScopes).filter(isNonEmptyString);
    const reqRoles = asArray(t.requiredRoles).filter(isNonEmptyString);
    let ok = true;
    for (const s of reqScopes) {
      if (!scopeSet.has(s)) { ok = false; break; }
    }
    if (ok) {
      for (const r of reqRoles) {
        if (!roleSet.has(r)) { ok = false; break; }
      }
    }
    if (ok) out.push(t);
  }
  return out;
}

/**
 * Apply a replan directive to the current plan.
 * directive.kind is one of:
 *   'append'  -> push directive.steps onto the end
 *   'remove'  -> drop steps whose id is in directive.stepIds
 *   'rebuild' -> replace the plan entirely with directive.steps
 *   'none'    -> no change
 * Pure. Returns a new array; never mutates inputs.
 */
export function applyReplan(plan, directive) {
  const current = asArray(plan).slice();
  if (!directive || typeof directive !== 'object') return current;
  const kind = directive.kind;
  if (kind === 'append') {
    for (const s of asArray(directive.steps)) current.push(s);
    return current;
  }
  if (kind === 'remove') {
    const drop = new Set(asArray(directive.stepIds).filter(isNonEmptyString));
    return current.filter((s) => !s || !drop.has(s.id));
  }
  if (kind === 'rebuild') {
    return asArray(directive.steps).slice();
  }
  return current;
}

/**
 * Merge UI configuration placeholders collected from tool responses into a
 * single ordered visual output. Each entry must have a placeholder string;
 * duplicates by placeholder+data are collapsed. Pure.
 */
export function mergeUiConfigs(uiConfigs) {
  const seen = new Set();
  const merged = [];
  for (const cfg of asArray(uiConfigs)) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (!isNonEmptyString(cfg.placeholder)) continue;
    const key = cfg.placeholder + '\u0000' + JSON.stringify(cfg.data ?? null);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ placeholder: cfg.placeholder, data: cfg.data ?? null });
  }
  return merged;
}

/**
 * Parse a raw tool response into { text, uiConfigs }.
 * Accepts either a string (text only) or an object with optional `text` and
 * `ui` fields. Pure.
 */
export function parseToolResponse(raw) {
  if (raw == null) return { text: '', uiConfigs: [] };
  if (typeof raw === 'string') return { text: raw, uiConfigs: [] };
  if (typeof raw !== 'object') return { text: String(raw), uiConfigs: [] };
  const text = typeof raw.text === 'string' ? raw.text : '';
  const uiConfigs = asArray(raw.ui).filter(
    (c) => c && typeof c === 'object' && isNonEmptyString(c.placeholder)
  );
  return { text, uiConfigs };
}

/**
 * Core orchestration loop. All external effects are injected callbacks so the
 * function is deterministic given its inputs and can be unit tested.
 *
 * options:
 *   userRequest: string
 *   conversationState: any
 *   agent: { id, roles: string[], scopes: string[] }
 *   servers: [{ id, tools: [{ name, requiredScopes?, requiredRoles? }] }]
 *   acquireDelegatedToken: async ({ agent, userRequest }) => { token, scopes, roles }
 *   plan: async ({ userRequest, conversationState, tools, token }) => { steps: [...] }
 *   invokeTool: async ({ tool, step, token }) => rawResponse
 *   replan: async ({ plan, step, response, tools, token }) => directive
 *   isGoalSatisfied: async ({ plan, lastResponse }) => boolean
 *   needsUserInput: async ({ plan, lastResponse }) => boolean
 *   maxSteps, maxReplans
 *
 * Returns { status, plan, steps, uiConfigs, transcript, token, tools }.
 * status is one of 'satisfied' | 'needs-user-input' | 'step-budget-exhausted'
 * | 'replan-budget-exhausted' | 'no-tools' | 'no-plan'.
 */
export async function runOrchestrationLoop(options) {
  const {
    userRequest,
    conversationState = null,
    agent,
    servers = [],
    acquireDelegatedToken,
    plan: planFn,
    invokeTool,
    replan: replanFn,
    isGoalSatisfied,
    needsUserInput,
    maxSteps = MAX_STEPS_DEFAULT,
    maxReplans = MAX_REPLANS_DEFAULT,
  } = options || {};

  if (!isNonEmptyString(userRequest)) {
    throw new TypeError('userRequest must be a non-empty string');
  }
  if (!agent || !isNonEmptyString(agent.id)) {
    throw new TypeError('agent.id must be a non-empty string');
  }
  if (typeof acquireDelegatedToken !== 'function') {
    throw new TypeError('acquireDelegatedToken must be a function');
  }
  if (typeof planFn !== 'function') {
    throw new TypeError('plan must be a function');
  }
  if (typeof invokeTool !== 'function') {
    throw new TypeError('invokeTool must be a function');
  }
  if (typeof replanFn !== 'function') {
    throw new TypeError('replan must be a function');
  }

  const transcript = [];
  const uiConfigs = [];

  // Step 1: acquire delegated authority.
  const delegated = await acquireDelegatedToken({ agent, userRequest });
  if (!delegated || !isNonEmptyString(delegated.token)) {
    throw new Error('acquireDelegatedToken must return { token: string }');
  }
  const effectiveScopes = attenuateScopes(
    delegated.scopes ?? agent.scopes ?? [],
    agent.scopes ?? []
  );
  const effectiveRoles = asArray(delegated.roles ?? agent.roles ?? []).filter(isNonEmptyString);
  transcript.push({ phase: 'authority', token: delegated.token, scopes: effectiveScopes, roles: effectiveRoles });

  // Step 2: aggregate and filter tools.
  const allTools = [];
  for (const srv of asArray(servers)) {
    if (!srv || !isNonEmptyString(srv.id)) continue;
    for (const t of asArray(srv.tools)) {
      if (!t || !isNonEmptyString(t.name)) continue;
      allTools.push({ ...t, serverId: srv.id });
    }
  }
  const tools = filterToolsByAuthority(allTools, { scopes: effectiveScopes, roles: effectiveRoles });
  transcript.push({ phase: 'tools', count: tools.length });
  if (tools.length === 0) {
    return { status: 'no-tools', plan: [], steps: [], uiConfigs, transcript, token: delegated.token, tools };
  }

  // Step 3: initial plan.
  let plan = await planFn({ userRequest, conversationState, tools, token: delegated.token });
  let steps = asArray(plan && plan.steps).slice();
  transcript.push({ phase: 'plan', steps: steps.length });
  if (steps.length === 0) {
    return { status: 'no-plan', plan: steps, steps, uiConfigs, transcript, token: delegated.token, tools };
  }

  let executed = 0;
  let replans = 0;
  let lastResponse = null;

  while (steps.length > 0) {
    if (executed >= maxSteps) {
      return { status: 'step-budget-exhausted', plan: steps, steps, uiConfigs, transcript, token: delegated.token, tools };
    }
    const step = steps[0];
    if (!step || !isNonEmptyString(step.tool)) {
      throw new TypeError('each plan step must have a non-empty tool name');
    }
    const tool = tools.find((t) => t.name === step.tool);
    if (!tool) {
      throw new Error('plan step references tool not in filtered set: ' + step.tool);
    }

    // Step 4: execute head step.
    const raw = await invokeTool({ tool, step, token: delegated.token });
    const parsed = parseToolResponse(raw);
    lastResponse = parsed;
    for (const cfg of parsed.uiConfigs) uiConfigs.push(cfg);
    executed += 1;
    transcript.push({ phase: 'execute', tool: tool.name, stepId: step.id ?? null, text: parsed.text });

    // Step 5: check exit conditions before replanning.
    if (typeof isGoalSatisfied === 'function' && (await isGoalSatisfied({ plan: steps, lastResponse: parsed }))) {
      return { status: 'satisfied', plan: steps, steps, uiConfigs: mergeUiConfigs(uiConfigs), transcript, token: delegated.token, tools };
    }
    if (typeof needsUserInput === 'function' && (await needsUserInput({ plan: steps, lastResponse: parsed }))) {
      return { status: 'needs-user-input', plan: steps, steps, uiConfigs: mergeUiConfigs(uiConfigs), transcript, token: delegated.token, tools };
    }

    // Step 6: replan.
    if (replans >= maxReplans) {
      return { status: 'replan-budget-exhausted', plan: steps, steps, uiConfigs: mergeUiConfigs(uiConfigs), transcript, token: delegated.token, tools };
    }
    const directive = await replanFn({ plan: steps, step, response: parsed, tools, token: delegated.token });
    replans += 1;
    const next = applyReplan(steps, directive);
    // Always drop the executed head step unless the directive explicitly rebuilt.
    if (!directive || directive.kind !== 'rebuild') {
      steps = next.filter((s) => s !== step);
    } else {
      steps = next;
    }
    transcript.push({ phase: 'replan', kind: directive && directive.kind ? directive.kind : 'none', steps: steps.length });
  }

  return { status: 'satisfied', plan: steps, steps, uiConfigs: mergeUiConfigs(uiConfigs), transcript, token: delegated.token, tools };
}

/**
 * Model-facing schema of the orchestration entry. `steps` is the plan the
 * orchestrator executes through the host tool registry; `scopes`/`roles` are
 * the caller-delegated authority used for attenuation; `servers` optionally
 * overrides the per-tool authority declarations taken from the plugin config.
 * Kept inside the enforced JSON-schema subset used by DSH tools.
 */
const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['task', 'steps'],
  properties: {
    task: {
      type: 'string',
      description: 'The user request this orchestration turn must satisfy.',
    },
    steps: {
      type: 'array',
      description:
        'Ordered specialist plan. Each step names one authorized DSH tool and the arguments it receives.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['tool'],
        properties: {
          id: { type: 'string', description: 'Stable step id used in the execution transcript.' },
          tool: { type: 'string', description: 'Registered DSH tool the specialist step executes.' },
          arguments: { type: 'object', description: 'Arguments passed to the specialist tool.' },
          needsUserInput: {
            type: 'boolean',
            description: 'Stop after this step and hand control back to the user.',
          },
          goal: {
            type: 'boolean',
            description: 'Treat this step as the goal-satisfying step of the plan.',
          },
        },
      },
    },
    scopes: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Authority scopes the caller delegates to this orchestration turn; the loop attenuates them before any tool is admitted.',
    },
    roles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Authority roles the caller delegates to this orchestration turn.',
    },
    servers: {
      type: 'array',
      items: { type: 'object' },
      description:
        'Optional explicit [{ id, tools: [{ name, requiredScopes, requiredRoles }] }] authority declarations; omitted means use the plugin config and the live registry.',
    },
  },
};

const ENTRY_GUIDANCE = [
  'Astral orchestration entry: `' + TOOL_NAME + '` executes the orchestrator-specialist loop inside the host tool registry.',
  'Call it with `task` and an ordered `steps` plan; each step names a registered DSH tool plus its `arguments`.',
  'The entry acquires a per-turn delegated capability token, attenuates the caller scopes, filters every candidate specialist tool by that authority, and executes ONLY admitted steps through `ctx.tools.execute`.',
  'A step naming a filtered or unregistered tool is rejected before execution; it never reaches the host.',
  'The result reports the status, delegated token, admitted tools, per-step real output and merged UI configs. Mark a step `goal: true` to stop with `satisfied`, or `needsUserInput: true` to stop with `needs-user-input`.',
].join('\n');

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'request', 'token', 'tools', 'steps', 'executed', 'uiConfigs', 'transcript'],
  properties: {
    status: { type: 'string' },
    request: { type: 'string' },
    token: { type: 'string' },
    tools: { type: 'array', items: { type: 'string' } },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'tool'],
        properties: { id: { type: 'string' }, tool: { type: 'string' } },
      },
    },
    executed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['stepId', 'tool', 'isError', 'text'],
        properties: {
          stepId: { type: 'string' },
          tool: { type: 'string' },
          isError: { type: 'boolean' },
          text: { type: 'string' },
        },
      },
    },
    uiConfigs: { type: 'array', items: { type: 'object' } },
    transcript: { type: 'array', items: { type: 'object' } },
  },
};

/** Join the text blocks of a canonical tool result. */
function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * Read UI configuration placeholders out of a real specialist tool result.
 * Accepts a `ui`/`uiConfigs` array in the result meta or a JSON body with a
 * `ui` array in its text content. Returns [] when the tool declares none.
 */
function uiFromToolResult(result) {
  const meta = result && result.meta;
  if (meta && Array.isArray(meta.uiConfigs)) return meta.uiConfigs;
  if (meta && Array.isArray(meta.ui)) return meta.ui;
  const text = textOfContent(result && result.content);
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && Array.isArray(parsed.ui)) return parsed.ui;
      if (parsed && Array.isArray(parsed.uiConfigs)) return parsed.uiConfigs;
    } catch {
      // Plain-text specialist output carries no UI declaration.
    }
  }
  return [];
}

/**
 * Normalize model-supplied plan steps. `arguments` (JSON schema name) and the
 * service-level `args` spelling are both accepted. Throws on an unusable step.
 */
function normalizeSteps(rawSteps) {
  const out = [];
  const seen = new Set();
  const steps = asArray(rawSteps);
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!step || typeof step !== 'object') {
      throw new TypeError('each plan step must be an object');
    }
    if (!isNonEmptyString(step.tool)) {
      throw new TypeError('each plan step requires a non-empty tool name');
    }
    let id = isNonEmptyString(step.id) ? step.id : 'step-' + (index + 1);
    while (seen.has(id)) id = id + '-' + (index + 1);
    seen.add(id);
    out.push({
      id,
      tool: step.tool,
      args: step.arguments ?? step.args ?? {},
      needsUserInput: step.needsUserInput === true,
      goal: step.goal === true,
    });
  }
  return out;
}

/** Authority declaration for one tool name, taken from the plugin config. */
function authorityRule(config, toolName) {
  const table = config && config.authority && typeof config.authority === 'object' ? config.authority : {};
  const rule = table[toolName];
  return {
    requiredScopes: asArray(rule && rule.scopes).filter(isNonEmptyString),
    requiredRoles: asArray(rule && rule.roles).filter(isNonEmptyString),
  };
}

/** Model-facing text for one completed orchestration turn. */
function renderOrchestrationResult(args, value) {
  const lines = [
    'status=' + value.status,
    'orchestrator=' + TOOL_NAME,
    'task=' + value.request,
    'delegated-token=' + value.token,
    'tools=' + (value.tools.length > 0 ? value.tools.join(',') : '(none)'),
  ];
  for (const item of value.executed) {
    lines.push('step ' + item.stepId + ' -> ' + item.tool + (item.isError ? ' (error)' : ' (ok)'));
    if (item.text) lines.push(item.text);
  }
  lines.push(
    'ui=' +
      (value.uiConfigs.length > 0
        ? value.uiConfigs.map((config) => config && config.placeholder).filter(isNonEmptyString).join(',')
        : '(none)')
  );
  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * Build the model-visible orchestration tool definition. The body runs the
 * real loop against `ctx.tools`, so plan, authority, replan and termination
 * decisions drive actual host tool execution.
 */
export function orchestrationToolDefinition(ctx, config = {}) {
  return {
    name: TOOL_NAME,
    description:
      'Astral orchestrator entry (paper §2.4): run a plan-execute-replan loop that delegates each step to an authorized DSH specialist tool through the host tool registry. Authority is attenuated per turn; tools outside the caller authority are filtered and never executed. Returns the real specialist output plus merged UI configuration.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: renderOrchestrationResult,
    },
    async execute(args, exec) {
      return executeOrchestration(args, {
        config,
        tools: ctx.tools,
        agent: exec && exec.agent,
        signal: exec && exec.signal,
      });
    },
  };
}

/**
 * Drive the orchestration loop against a real tool registry. `env.tools` must
 * expose the host `definitions(agent)` and `execute(batch)` surface; the unit
 * tests substitute a recording double, the plugin entry passes `ctx.tools`.
 */
export async function executeOrchestration(args, env = {}) {
  const tools = env.tools;
  if (!tools || typeof tools.definitions !== 'function' || typeof tools.execute !== 'function') {
    throw new TypeError('env.tools with definitions() and execute() is required');
  }
  const config = env.config || {};
  const request = args && typeof args.task === 'string' ? args.task.trim() : '';
  if (!request) {
    throw new TypeError('task must be a non-empty string');
  }
  const steps = normalizeSteps(args.steps);
  if (steps.length === 0) {
    throw new TypeError('steps must contain at least one plan step');
  }

  const agent = env.agent;
  const agentId = agent && isNonEmptyString(agent.id) ? agent.id : 'astral-orchestrator';
  const callerScopes = asArray(args.scopes ?? config.scopes).filter(isNonEmptyString);
  const callerRoles = asArray(args.roles ?? config.roles).filter(isNonEmptyString);

  const defs = asArray(tools.definitions(agent)).filter((def) => def && isNonEmptyString(def.name));
  const defByName = new Map(defs.map((def) => [def.name, def]));

  // Declared authority: explicit servers from the caller, otherwise the live
  // registry with the plugin config's per-tool requirements. The orchestrator
  // entry itself is never delegable (no recursive dispatch).
  const registryNames = defs.map((def) => def.name).filter((toolName) => toolName !== TOOL_NAME);
  const declaredServers =
    Array.isArray(args.servers) && args.servers.length > 0
      ? args.servers
      : [
          {
            id: 'dsh-registry',
            tools: registryNames.map((toolName) => ({
              name: toolName,
              ...authorityRule(config, toolName),
            })),
          },
        ];

  const executed = [];
  const needsInput = new Set(steps.filter((step) => step.needsUserInput).map((step) => step.id));
  const goals = new Set(steps.filter((step) => step.goal).map((step) => step.id));
  let lastStepId = null;
  let callSeq = 0;

  const result = await runOrchestrationLoop({
    userRequest: request,
    agent: { id: agentId, roles: callerRoles, scopes: callerScopes },
    servers: declaredServers,
    acquireDelegatedToken: async () => {
      // The delegated capability is an opaque per-turn handle; enforcement is
      // the scope/role filter below, not the token string itself.
      const scopes = attenuateScopes(callerScopes, callerScopes);
      return { token: 'astral-delegated:' + randomUUID(), scopes, roles: callerRoles };
    },
    plan: async () => ({
      steps: steps.map((step) => ({ id: step.id, tool: step.tool, args: step.args })),
    }),
    invokeTool: async ({ tool, step }) => {
      const def = defByName.get(tool.name);
      if (!def) {
        throw new Error('plan step references tool not in filtered set: ' + tool.name);
      }
      callSeq += 1;
      const batch = await tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: 'astral:' + step.id + ':' + callSeq,
            name: tool.name,
            arguments: JSON.stringify(step.args ?? {}),
          },
        ],
        signal: env.signal,
        agent,
      });
      const entry = batch && Array.isArray(batch.results) ? batch.results[0] : undefined;
      if (!entry || !entry.result) {
        throw new Error('specialist tool produced no result: ' + tool.name);
      }
      const text = textOfContent(entry.result.content);
      const isError = entry.result.isError === true;
      executed.push({ stepId: step.id, tool: tool.name, isError, text });
      lastStepId = step.id;
      return { text, ui: uiFromToolResult(entry.result) };
    },
    replan: async () => ({ kind: 'none' }),
    isGoalSatisfied: goals.size > 0 ? async () => goals.has(lastStepId) : undefined,
    needsUserInput: needsInput.size > 0 ? async () => needsInput.has(lastStepId) : undefined,
    maxSteps: Number.isInteger(config.maxSteps) && config.maxSteps > 0 ? config.maxSteps : MAX_STEPS_DEFAULT,
    maxReplans: steps.length,
  });

  return {
    status: result.status,
    request,
    token: result.token,
    tools: result.tools.map((tool) => tool.name),
    steps: result.steps.map((step) => ({ id: String(step.id ?? ''), tool: String(step.tool ?? '') })),
    executed,
    uiConfigs: result.uiConfigs,
    transcript: result.transcript,
  };
}

/**
 * DSH plugin entry point. Registers an additive orchestration service under a
 * plugin-unique key plus the model-visible orchestration entry. Does not
 * replace the native agent-loop or AgentFactory.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required');
  }
  const defaults = {
    maxSteps: Number.isInteger(config.maxSteps) && config.maxSteps > 0 ? config.maxSteps : MAX_STEPS_DEFAULT,
    maxReplans: Number.isInteger(config.maxReplans) && config.maxReplans >= 0 ? config.maxReplans : MAX_REPLANS_DEFAULT,
  };

  const service = {
    name: 'astral-orchestrator-loop',
    version: '0.2.0',
    toolName: TOOL_NAME,
    parameters: TOOL_PARAMETERS,
    defaults,
    attenuateScopes,
    filterToolsByAuthority,
    applyReplan,
    mergeUiConfigs,
    parseToolResponse,
    async run(options) {
      return runOrchestrationLoop({ ...defaults, ...options });
    },
    async runTool(args, env = {}) {
      return executeOrchestration(args, { ...env, config, tools: env.tools ?? ctx.tools });
    },
  };

  ctx.provide(SERVICE_KEY, service);

  const disposers = [];
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(ctx.tools.register(orchestrationToolDefinition(ctx, config)));
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    disposers.push(
      ctx.systemPrompt.context({
        name: GUIDANCE_CONTEXT,
        order: ENTRY_CONTEXT_ORDER,
        required: true,
        interpolate: false,
        text: ENTRY_GUIDANCE,
      })
    );
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // Disposal is best effort; the host unregisters the plugin scope.
        }
      }
    });
  }

  return service;
}

export default { name, inject, apply };
