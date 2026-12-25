// LOCKED: false
export const name = 'agent-tool-dispatch';
export const inject = ['tools', 'sessionQuery', 'agents'];

const DEFAULT_EXCLUDED = ['agent_tool_dispatch', 'agent_tool_dispatch_control'];
const DEFAULT_MAX_AUTO_TURNS = 4;

export function normalizePurpose(value) {
  if (typeof value !== 'string') throw new TypeError('purpose must be a string');
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function parseArguments(value) {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    const decoded = JSON.parse(value);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new TypeError('arguments JSON must encode an object');
    return { ...decoded };
  }
  if (typeof value === 'object' && !Array.isArray(value)) return { ...value };
  throw new TypeError('arguments must be an object or a JSON string encoding one');
}

export function metadataFromDefinitions(definitions) {
  if (!Array.isArray(definitions)) throw new TypeError('tool definitions must be an array');
  const out = [];
  for (const def of definitions) {
    if (!def || typeof def !== 'object' || typeof def.name !== 'string' || !def.name) continue;
    let purpose = null;
    if (typeof def.purpose === 'string') purpose = def.purpose;
    else if (def.metadata && typeof def.metadata.purpose === 'string') purpose = def.metadata.purpose;
    else if (typeof def.description === 'string') purpose = def.description;
    if (purpose === null) continue;
    out.push({ name: def.name, purpose, parameters: def.parameters ?? null });
  }
  return out;
}

function purposeMatches(goal, purpose) {
  if (!purpose) return false;
  if (purpose === goal) return true;
  if (purpose.length >= 3 && goal.includes(purpose)) return true;
  if (goal.length >= 3 && purpose.includes(goal)) return true;
  return false;
}

export function planDispatch(step, definitions, options = {}) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) throw new TypeError('step must be an object');
  if (typeof step.goal !== 'string') throw new TypeError('step.goal must be a string');
  const goal = normalizePurpose(step.goal);
  if (!goal) throw new Error('step.goal must not be empty');
  const switchOn = options?.switchOn === undefined ? true : options.switchOn;
  if (typeof switchOn !== 'boolean') throw new TypeError('switchOn must be a boolean');
  if (!switchOn) return { enabled: false, goal, matched: [], reason: 'disabled' };
  const extra = options?.excludeNames ?? [];
  if (!Array.isArray(extra)) throw new TypeError('excludeNames must be an array');
  const excluded = new Set([...DEFAULT_EXCLUDED, ...extra]);
  const metadata = metadataFromDefinitions(definitions);
  const matched = metadata.filter((tool) => !excluded.has(tool.name) && purposeMatches(goal, normalizePurpose(tool.purpose)));
  return { enabled: true, goal, matched, reason: matched.length ? 'matched' : 'no_match' };
}

function textFrom(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      const text = textFrom(item);
      if (text) parts.push(text);
    }
    return parts.join('\n');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return textFrom(value.content);
    if (value.message) return textFrom(value.message);
  }
  return '';
}

function userTextFromEvent(raw) {
  const event = raw && typeof raw === 'object' && raw.event && typeof raw.event === 'object' ? raw.event : raw;
  if (!event || typeof event !== 'object') return '';
  const type = event.type ?? event.kind ?? event.data?.type ?? event.payload?.type;
  const role = event.role ?? event.message?.role ?? event.data?.role ?? event.data?.message?.role ?? event.payload?.role ?? event.payload?.message?.role;
  if (type !== 'user/message' && role !== 'user') return '';
  const candidates = [
    event.content,
    event.data?.content,
    event.payload?.content,
    event.text,
    event.data?.text,
    event.payload?.text,
    event.message?.content,
    event.data?.message?.content,
    event.payload?.message?.content,
    event.parts,
    event.data?.parts,
    event.message,
    event.data?.message,
    event.payload?.message,
    event.data,
    event.payload,
  ];
  for (const candidate of candidates) {
    const text = textFrom(candidate);
    if (text) return text;
  }
  return '';
}

export function latestUserTextFromSession(snapshot) {
  const queues = [];
  if (Array.isArray(snapshot)) queues.push(snapshot);
  else if (snapshot && typeof snapshot === 'object') {
    const keys = ['events', 'messages', 'items', 'entries', 'history', 'records', 'log', 'timeline', 'surface', 'conversation'];
    for (const key of keys) {
      if (Array.isArray(snapshot[key])) { queues.push(snapshot[key]); break; }
    }
    if (queues.length === 0) {
      for (const key of Object.keys(snapshot)) {
        const value = snapshot[key];
        if (Array.isArray(value) && value.some((item) => item && typeof item === 'object')) {
          queues.push(value);
          break;
        }
      }
    }
    if (queues.length === 0 && snapshot.session && typeof snapshot.session === 'object') {
      for (const key of keys) {
        if (Array.isArray(snapshot.session[key])) { queues.push(snapshot.session[key]); break; }
      }
    }
  }
  for (const items of queues) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const text = userTextFromEvent(items[index]);
      if (text) return text;
    }
  }
  return null;
}

export function latestUserTextFromMessages(messages) {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = userTextFromEvent(messages[index]);
    if (text) return text;
  }
  return null;
}

export function extractStepFromUserText(text) {
  if (typeof text !== 'string') return null;
  const body = text.trim();
  if (!body.startsWith('{')) return null;
  let decoded;
  try { decoded = JSON.parse(body); } catch (error) { return null; }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
  const source = decoded.step && typeof decoded.step === 'object' && !Array.isArray(decoded.step) && typeof decoded.step.goal === 'string' ? decoded.step : decoded;
  if (typeof source.goal !== 'string' || !source.goal.trim()) return null;
  let args;
  try { args = parseArguments(source.arguments ?? decoded.arguments); } catch (error) { return null; }
  return { goal: source.goal, arguments: args };
}

export function stepFromUserText(text) {
  if (typeof text !== 'string') return null;
  const body = text.trim();
  if (!body) return null;
  if (body.startsWith('{')) {
    const structured = extractStepFromUserText(body);
    if (structured) return structured;
    try {
      const decoded = JSON.parse(body);
      if (decoded && typeof decoded === 'object' && decoded.type === 'agent-tool-observation') return null;
    } catch (error) { }
  }
  return { goal: body, arguments: {} };
}

export function withObservation(decision,text) {
  if (decision?.kind !== 'enter' || !Array.isArray(decision.messages) || !text) return decision;
  // Publish a separate, attributed observation. Leave the user's message,
  // context sections and identifiers from other middleware intact.
  const message = {
    id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: name },
    content: [{ type: 'text', text }]
  };
  return { ...decision, messages: [...decision.messages, message] };
}

function turnKeyOf(payload) {
  const value = payload?.turn;
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') {
    if (typeof value.id === 'string' || typeof value.id === 'number') return 'turn:' + String(value.id);
    if (typeof value.index === 'number') return 'turn:' + String(value.index);
    try { return 'turn:' + JSON.stringify(value); } catch (error) { return null; }
  }
  return 'turn:' + String(value);
}

export function apply(ctx, config = {}) {
  let switchOn = typeof config?.switchOn === 'boolean' ? config.switchOn : true;
  const extraExcluded = Array.isArray(config?.excludeToolNames) ? config.excludeToolNames.filter((item) => typeof item === 'string' && item.length > 0) : [];
  const maxRaw = config?.maxAutoTurns;
  const maxAutoTurns = typeof maxRaw === 'number' && maxRaw === Math.floor(maxRaw) && maxRaw >= 0 ? maxRaw : DEFAULT_MAX_AUTO_TURNS;
  const agentsBySession = new Map();
  const autoTurnsBySession = new Map();
  const lastAutoKeyBySession = new Map();
  const lastUserTextBySession = new Map();

  function sessionIdOf(value) {
    if (!value) return null;
    if (typeof value === 'string') return value;
    if (typeof value.id === 'string' && value.id) return value.id;
    if (typeof value.sessionId === 'string' && value.sessionId) return value.sessionId;
    if (typeof value.session?.id === 'string' && value.session.id) return value.session.id;
    return null;
  }

  function rememberAgent(agent) {
    if (!agent || typeof agent !== 'object') return;
    const ids = new Set();
    const id = sessionIdOf(agent);
    if (id) ids.add(id);
    const sessionId = agent.session?.id ?? agent.sessionId;
    if (typeof sessionId === 'string' && sessionId) ids.add(sessionId);
    for (const key of ids) agentsBySession.set(key, agent);
  }

  function forgetSession(sessionId) {
    agentsBySession.delete(sessionId);
    autoTurnsBySession.delete(sessionId);
    lastAutoKeyBySession.delete(sessionId);
    lastUserTextBySession.delete(sessionId);
  }

  async function runDispatch(step, runtime) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new TypeError('step must be an object');
    if (typeof step.goal !== 'string') throw new TypeError('step.goal must be a string');
    const goal = normalizePurpose(step.goal);
    if (!goal) throw new Error('step.goal must not be empty');
    const callArguments = parseArguments(step.arguments);
    const dispatchId = globalThis.crypto.randomUUID();
    if (!switchOn) return { dispatchId, enabled: false, goal, matched: [], calls: [], observations: [], reason: 'disabled' };
    const definitions = ctx.tools.definitions(runtime?.agent);
    const plan = planDispatch({ goal }, definitions, { switchOn, excludeNames: extraExcluded });
    if (plan.matched.length === 0) return { dispatchId, enabled: true, goal, matched: [], calls: [], observations: [], reason: 'no_match' };
    const signal = runtime?.signal;
    if (!signal) throw new Error('signal is required to execute selected tools');
    const calls = plan.matched.map((tool) => ({
      type: 'tool-call',
      id: globalThis.crypto.randomUUID(),
      name: tool.name,
      arguments: JSON.stringify(callArguments),
    }));
    const matched = plan.matched.map((tool) => ({ name: tool.name, purpose: tool.purpose, parameters: tool.parameters }));
    try {
      const batch = await ctx.tools.execute({ calls, signal, ...(runtime?.agent ? { agent: runtime.agent } : {}) });
      const rawResults = Array.isArray(batch?.results) ? batch.results : [];
      const observations = calls.map((call, index) => {
        const hit = rawResults.find((entry) => entry?.callId === call.id) ?? rawResults[index] ?? null;
        return { type: 'agent-tool-observation', callId: call.id, toolName: call.name, toolArguments: callArguments, result: hit ? hit.result : null, found: Boolean(hit) };
      });
      return { dispatchId, enabled: true, goal, matched, calls, observations, reason: plan.reason };
    } catch (error) {
      return { dispatchId, enabled: true, goal, matched, calls, observations: [], reason: plan.reason, executeError: String(error?.message ?? error) };
    }
  }

  async function resolveCurrentUserText(sessionId, payload) {
    const fromMessages = latestUserTextFromMessages(payload?.messages);
    if (fromMessages) {
      lastUserTextBySession.set(sessionId, fromMessages);
      return fromMessages;
    }
    const cached = lastUserTextBySession.get(sessionId);
    if (typeof cached === 'string' && cached.trim()) return cached;
    try {
      const snapshot = await ctx.sessionQuery.readSession(sessionId);
      const text = latestUserTextFromSession(snapshot);
      if (text) {
        lastUserTextBySession.set(sessionId, text);
        return text;
      }
    } catch (error) { }
    return null;
  }

  async function handlePreStep(payload, next) {
    const decision = await next();
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages) || payload?.signal?.aborted) return decision;
    try {
      if (switchOn && maxAutoTurns > 0) {
        const agent = payload?.agent;
        const sessionId = sessionIdOf(agent);
        if (sessionId) {
          const turnKey = turnKeyOf(payload);
          if (!turnKey || lastAutoKeyBySession.get(sessionId) !== turnKey) {
            const used = autoTurnsBySession.get(sessionId) ?? 0;
            if (used < maxAutoTurns) {
              const text = await resolveCurrentUserText(sessionId, payload);
              const step = stepFromUserText(text);
              if (step) {
                const signature = JSON.stringify(step);
                const dedupeKey = turnKey ?? ('sig:' + signature);
                if (lastAutoKeyBySession.get(sessionId) !== dedupeKey) {
                  const result = await runDispatch(step, { agent, signal: payload?.signal ?? new AbortController().signal });
                  if (result.enabled && result.calls.length > 0) {
                    lastAutoKeyBySession.set(sessionId, dedupeKey);
                    autoTurnsBySession.set(sessionId, used + 1);
                    const observationText = JSON.stringify({
                      type: 'agent-tool-observation',
                      dispatchId: result.dispatchId,
                      observations: result.observations,
                      ...(result.executeError ? { executeError: result.executeError } : {}),
                    });
                    return withObservation(decision, observationText);
                  }
                }
              }
            }
          }
        }
      }
    } catch {
      // An unavailable optional dispatcher cannot replace the host decision.
    }
    return decision;
  }

  const renderOutput = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
  ctx.tools.register({
    name: 'agent_tool_dispatch',
    description: 'Selects and executes host tools whose purpose metadata matches the current task step, using the step arguments, and returns call records with observable results.',
    parameters: {
      type: 'object',
      properties: {
        step: {
          type: 'object',
          properties: {
            goal: { type: 'string', description: 'Purpose or goal of the current agent action step.' },
            arguments: { anyOf: [{ type: 'object' }, { type: 'string' }], description: 'Arguments passed to every matched tool, as an object or a JSON-encoded object.' },
          },
          required: ['goal'],
        },
      },
      required: ['step'],
    },
    output: { schema: {}, render: renderOutput },
    execute: async (args, exec) => {
      const step = args?.step;
      if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error('step must be an object');
      if (exec?.agent) rememberAgent(exec.agent);
      return await runDispatch(step, { agent: exec?.agent, signal: exec?.signal });
    },
  });
  ctx.tools.register({
    name: 'agent_tool_dispatch_control',
    description: 'Reads or changes the enable switch for the agent tool dispatcher.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['enable', 'disable', 'status'] } }, required: ['action'] },
    output: { schema: {}, render: renderOutput },
    execute: async (args) => {
      const action = args?.action;
      if (action !== 'enable' && action !== 'disable' && action !== 'status') throw new Error('action must be enable, disable, or status');
      const before = switchOn;
      if (action === 'enable') switchOn = true;
      if (action === 'disable') switchOn = false;
      return { switchOn, changed: before !== switchOn, action };
    },
  });

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? payload;
    rememberAgent(agent);
    if (agent && typeof agent === 'object' && typeof payload?.session?.id === 'string') agentsBySession.set(payload.session.id, agent);
  }, { global: true });

  ctx.on('agent/pre-step', handlePreStep, { global: true });

  ctx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const eventType = event?.type ?? event?.data?.type ?? event?.payload?.type;
    if (eventType === 'turn/start') {
      lastAutoKeyBySession.delete(sessionId);
      return;
    }
    if (eventType === 'session/end') {
      forgetSession(sessionId);
      return;
    }
    const userText = userTextFromEvent(event);
    if (userText) {
      const trimmed = userText.trim();
      let observation = false;
      if (trimmed.startsWith('{')) {
        try {
          const decoded = JSON.parse(trimmed);
          if (decoded && typeof decoded === 'object' && decoded.type === 'agent-tool-observation') observation = true;
        } catch (error) { }
      }
      if (!observation) {
        lastUserTextBySession.set(sessionId, userText);
        autoTurnsBySession.delete(sessionId);
        lastAutoKeyBySession.delete(sessionId);
      }
    }
  }, { global: true });

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent ?? payload;
    const id = sessionIdOf(agent);
    if (!id) return;
    if (agentsBySession.get(id) === agent || !agentsBySession.has(id)) forgetSession(id);
  }, { global: true });

  ctx.effect(() => () => {
    agentsBySession.clear();
    autoTurnsBySession.clear();
    lastAutoKeyBySession.clear();
    lastUserTextBySession.clear();
  });

  return;
}
