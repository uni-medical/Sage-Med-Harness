// LOCKED: false
export const name = 'medguards-det-conflict-route';
export const inject = ['tools', 'agents', 'sessionQuery'];

function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value !== 1 / 0 && value !== -1 / 0;
}

function ensureDetectionInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('detection route input must be an object');
  }
  const { x, d1, r1, c1, d2, r2, c2 } = input;
  if (typeof x !== 'string') throw new Error('x must be a string');
  for (const [label, value] of [['d1', d1], ['d2', d2]]) {
    if (value !== 0 && value !== 1) throw new Error(label + ' must be 0 or 1');
  }
  for (const [label, value] of [['r1', r1], ['r2', r2]]) {
    if (typeof value !== 'string') throw new Error(label + ' must be a string reasoning trace');
  }
  for (const [label, value] of [['c1', c1], ['c2', c2]]) {
    if (!isFiniteNumber(value) || value < 0 || value > 1) {
      throw new Error(label + ' must be a finite number in [0, 1]');
    }
  }
  return { x, d1, r1, c1, d2, r2, c2 };
}

function readDecisionField(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('arbitration reply must be a JSON object');
  }
  const d = obj.d;
  if (d !== 0 && d !== 1) throw new Error('arbitration reply field d must be 0 or 1');
  return d;
}

export function planDetectionRoute(input, options = {}) {
  const data = ensureDetectionInput(input);
  const gateOption = options?.gate;
  if (gateOption !== undefined && typeof gateOption !== 'boolean') {
    throw new Error('gate option must be a boolean');
  }
  const gate = gateOption === undefined ? true : gateOption;
  if (data.d1 === data.d2) {
    return { action: 'agree', d: data.d1, arbsRequest: null };
  }
  if (!gate) {
    return { action: 'gate-off', d: null, arbsRequest: null };
  }
  return {
    action: 'arbitrate',
    d: null,
    arbsRequest: {
      x: data.x,
      candidates: [
        { d: data.d1, r: data.r1, c: data.c1 },
        { d: data.d2, r: data.r2, c: data.c2 }
      ]
    }
  };
}

export function resolveArbitrationReply(reply) {
  if (reply && typeof reply === 'object' && !Array.isArray(reply)) {
    return readDecisionField(reply);
  }
  if (typeof reply !== 'string') {
    throw new Error('arbitration reply must be a string or object');
  }
  let text = reply.trim();
  if (!text) throw new Error('arbitration reply is empty');
  const fenceStart = text.indexOf('```');
  if (fenceStart >= 0) {
    const afterFence = text.indexOf(String.fromCharCode(10), fenceStart + 3);
    const fenceEnd = text.lastIndexOf('```');
    if (afterFence >= 0 && fenceEnd > afterFence) {
      text = text.slice(afterFence + 1, fenceEnd).trim();
    }
  }
  const candidates = [];
  if (text.startsWith('{') && text.endsWith('}')) candidates.push(text);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  const matched = text.match(/[{][^{}]*d[ ]*:[ ]*[01][^{}]*[}]/g);
  if (matched && matched.length > 0) candidates.push(matched[matched.length - 1]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      return readDecisionField(parsed);
    } catch (err) {}
  }
  throw new Error('arbitration reply must contain JSON with field d set to 0 or 1');
}

export async function routeDetection(input, options = {}) {
  const plan = planDetectionRoute(input, { gate: options?.gate });
  if (plan.action === 'agree') {
    return { status: 'agreed', d: plan.d, arbsCalled: false, reason: null };
  }
  if (plan.action === 'gate-off') {
    return { status: 'unresolved', d: null, arbsCalled: false, reason: 'gate-disabled' };
  }
  if (typeof options?.invokeArbitration !== 'function') {
    return { status: 'unresolved', d: null, arbsCalled: false, reason: 'missing-arbitration-provider' };
  }
  let reply;
  try {
    reply = await options.invokeArbitration(plan.arbsRequest);
  } catch (err) {
    return {
      status: 'unresolved',
      d: null,
      arbsCalled: true,
      reason: 'arbitration-failed: ' + (err?.message ?? String(err))
    };
  }
  try {
    const d = resolveArbitrationReply(reply);
    return { status: 'resolved-by-arbitration', d, arbsCalled: true, reason: null };
  } catch (err) {
    return {
      status: 'unresolved',
      d: null,
      arbsCalled: true,
      reason: 'arbitration-reply-invalid: ' + (err?.message ?? String(err))
    };
  }
}

export function buildArbitrationPrompt(request) {
  const x = request?.x;
  const candidates = request?.candidates;
  if (typeof x !== 'string' || !Array.isArray(candidates) || candidates.length !== 2) {
    throw new Error('arbitration request malformed');
  }
  return 'You are the detection arbitration agent (AgentDet3). Resolve the conflict using only the supplied original input, both candidates, their reasoning traces, and confidence scores. Return only one JSON object with field d equal to 0 or 1. ORIGINAL_X: ' + JSON.stringify({ x }) + ' CANDIDATES: ' + JSON.stringify(candidates);
}

function extractTextFromContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      const text = extractTextFromContent(item);
      if (text) parts.push(text);
    }
    return parts.join(String.fromCharCode(10));
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (value.content !== undefined) return extractTextFromContent(value.content);
    if (typeof value.value === 'string') return value.value;
  }
  return '';
}

export function extractAssitantTextFromSession(snapshot) {
  if (typeof snapshot === 'string') return snapshot;
  const texts = [];
  const visit = (node, depth, inAssistant) => {
    if (!node || depth > 24) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1, inAssistant);
      return;
    }
    if (typeof node !== 'object') return;
    const role = typeof node.role === 'string' ? node.role : '';
    const type = typeof node.type === 'string' ? node.type : '';
    const kind = typeof node.kind === 'string' ? node.kind : '';
    const assistantNode = /assist/i.test(role) || /assist/i.test(type) || /assist/i.test(kind);
    const assistantContext = inAssistant || assistantNode;
    if (assistantContext) {
      for (const field of [node.content, node.text, node.message, node.value]) {
        const text = extractTextFromContent(field);
        if (text && text.trim().length > 0) texts.push(text);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'role' || key === 'type' || key === 'kind') continue;
      if (key === 'content' || key === 'text' || key === 'value' || key === 'arguments') continue;
      const child = node[key];
      if (typeof child === 'string') {
        if (assistantContext && (key === 'data' || key === 'message' || key === 'delta' || key === 'reply' || key === 'response' || key === 'output' || key === 'result')) {
          if (child.trim().length > 0) texts.push(child);
        }
        continue;
      }
      visit(child, depth + 1, assistantContext);
    }
  };
  visit(snapshot, 0, false);
  return texts.length > 0 ? texts[texts.length - 1] : null;
}

export function apply(ctx, config = {}) {
  const configGate = config?.gate ?? true;
  if (typeof configGate !== 'boolean') throw new Error('config.gate must be a boolean');
  const maxTrackedRuns = config?.maxTrackedRuns ?? 256;
  if (typeof maxTrackedRuns !== 'number' || maxTrackedRuns < 1 || maxTrackedRuns % 1 !== 0) {
    throw new Error('config.maxTrackedRuns must be a positive integer');
  }

  const gatesByRun = new Map();
  const finalByRun = new Map();
  const pendingByRun = new Map();
  const pendingBySession = new Map();

  function trimMap(map, limit) {
    while (map.size > limit) {
      const first = map.keys().next();
      if (first.done) break;
      map.delete(first.value);
    }
  }

  function recordFinal(runKey, d) {
    finalByRun.delete(runKey);
    finalByRun.set(runKey, d);
    trimMap(finalByRun, maxTrackedRuns);
  }

  function runKeyFor(exec, runId) {
    const explicitRunId = typeof runId === 'string' && runId.length > 0 ? runId : null;
    const agentId = exec?.agent?.id ?? exec?.agent?.session?.id;
    if (typeof agentId === 'string' && agentId.length > 0) {
      return explicitRunId ? 'session:' + agentId + '|run:' + explicitRunId : 'session:' + agentId;
    }
    if (explicitRunId) return 'run:' + explicitRunId;
    return 'run:default';
  }

  function finalizePending(pending, decision, reason) {
    if (pending.done) return;
    pending.done = true;
    for (const [alias, value] of pendingBySession) {
      if (value === pending) pendingBySession.delete(alias);
    }
    if (pendingByRun.get(pending.runKey) === pending) pendingByRun.delete(pending.runKey);
    if (decision === 0 || decision === 1) {
      recordFinal(pending.runKey, decision);
    } else {
      recordFinal(pending.runKey, null);
    }
    try {
      const result = pending.dispose?.();
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch (err) {}
    if (decision === 0 || decision === 1) {
      pending.resolve({ d: decision });
    } else {
      pending.reject(new Error(reason || 'arbitration-unresolved'));
    }
  }

  async function readDecisionFromSession(sessionId) {
    const snapshot = await ctx.sessionQuery.readSession(sessionId);
    const text = extractAssitantTextFromSession(snapshot);
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('arbitration assistant reply missing');
    }
    return resolveArbitrationReply(text);
  }

  async function readDecisionWithRetry(sessionId) {
    try {
      return await readDecisionFromSession(sessionId);
    } catch (err) {
      await Promise.resolve();
      return await readDecisionFromSession(sessionId);
    }
  }

  function resolvePendingFromSession(pending, sessionId) {
    if (pending.done) return;
    Promise.resolve()
      .then(() => readDecisionWithRetry(sessionId))
      .then((decision) => finalizePending(pending, decision, null))
      .catch((err) => {
        if (pending.done) return;
        if (pending.turnEnded && pending.idleResolved) {
          finalizePending(pending, null, err?.message ?? String(err));
        }
      });
  }

  async function launchArbitrationAgent(runKey, request, exec) {
    const arbiterSessionId = globalThis.crypto.randomUUID();
    const parentAgent = exec?.agent;
    const parentCwd = parentAgent?.meta?.cwd;
    const parentOptions = parentAgent?.options;
    const createOptions = { sessionId: arbiterSessionId };
    if (typeof parentCwd === 'string' && parentCwd.length > 0) {
      createOptions.meta = { cwd: parentCwd };
    }
    if (parentOptions && typeof parentOptions === 'object' && !Array.isArray(parentOptions)) {
      createOptions.agentOptions = parentOptions;
    }
    const spawned = await ctx.agents.create(createOptions);
    const agent = spawned?.agent;
    if (!agent) {
      try {
        const result = spawned?.dispose?.();
        if (result && typeof result.then === 'function') result.catch(() => {});
      } catch (err) {}
      throw new Error('agent registry returned no arbitration agent');
    }
    const agentSessionId = typeof agent?.id === 'string' && agent.id.length > 0
      ? agent.id
      : (typeof agent?.session?.id === 'string' && agent.session.id.length > 0 ? agent.session.id : arbiterSessionId);
    let resolveOutcome;
    let rejectOutcome;
    const outcomePromise = new Promise((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });
    outcomePromise.catch(() => {});
    const pending = {
      runKey,
      request,
      arbiterSessionId,
      agentSessionId,
      dispose: () => spawned?.dispose?.(),
      done: false,
      turnEnded: false,
      idleResolved: false,
      resultPromise: outcomePromise,
      resolve: resolveOutcome,
      reject: rejectOutcome
    };
    const aliases = [arbiterSessionId, agentSessionId, agent?.id].filter(
      (value) => typeof value === 'string' && value.length > 0
    );
    for (const alias of new Set(aliases)) pendingBySession.set(alias, pending);
    pendingByRun.set(runKey, pending);
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: buildArbitrationPrompt(request) }]
      });
    } catch (err) {
      finalizePending(pending, null, err?.message ?? String(err));
      throw err;
    }
    Promise.resolve()
      .then(() => agent.whenIdle())
      .catch(() => {})
      .then(() => {
        pending.idleResolved = true;
        resolvePendingFromSession(pending, agentSessionId);
      });
    return outcomePromise;
  }

  const offSession = ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sid = session?.id ?? event?.sessionId;
    if (typeof sid !== 'string') return;
    const pending = pendingBySession.get(sid);
    if (!pending) return;
    pending.turnEnded = true;
    resolvePendingFromSession(pending, sid);
  }, { global: true });

  const renderText = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  ctx.tools.register({
    name: 'medguards-det-conflict-route',
    description: 'Route two produced detection candidates d1,d2 with reasoning traces r1,r2 and confidence scores c1,c2. Equal candidates pass directly; unequal candidates invoke one detection arbitration agent when the gate is enabled. Does not recompute base detection.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'string', description: 'Original input text for the same run' },
        d1: { type: 'integer', enum: [0, 1], description: 'First detection candidate' },
        r1: { type: 'string', description: 'First reasoning trace' },
        c1: { type: 'number', minimum: 0, maximum: 1, description: 'First confidence score' },
        d2: { type: 'integer', enum: [0, 1], description: 'Second detection candidate' },
        r2: { type: 'string', description: 'Second reasoning trace' },
        c2: { type: 'number', minimum: 0, maximum: 1, description: 'Second confidence score' },
        runId: { type: 'string', description: 'Optional isolated state key for calls without an agent session' }
      },
      required: ['x', 'd1', 'r1', 'c1', 'd2', 'r2', 'c2']
    },
    output: { schema: {}, render: renderText },
    execute: async (args, exec) => {
      const runKey = runKeyFor(exec, args.runId);
      const gate = gatesByRun.has(runKey) ? gatesByRun.get(runKey) : configGate;
      const invoker = (request) => {
        const existing = pendingByRun.get(runKey);
        if (existing) return existing.resultPromise;
        return launchArbitrationAgent(runKey, request, exec);
      };
      const result = await routeDetection(args, { gate, invokeArbitration: invoker });
      recordFinal(runKey, result.d);
      return result;
    }
  });

  ctx.tools.register({
    name: 'medguards-det-conflict-route-gate',
    description: 'Enable or disable the detection conflict arbitration gate for one run without affecting agreeing candidates.',
    parameters: {
      type: 'object',
      properties: {
        gate: { type: 'boolean', description: 'True enables conflict arbitration, false disables it' },
        runId: { type: 'string', description: 'Optional isolated state key for calls without an agent session' }
      },
      required: ['gate']
    },
    output: { schema: {}, render: renderText },
    execute: async (args, exec) => {
      if (typeof args.gate !== 'boolean') throw new Error('gate must be a boolean');
      const runKey = runKeyFor(exec, args.runId);
      gatesByRun.set(runKey, args.gate);
      trimMap(gatesByRun, maxTrackedRuns);
      return { gate: args.gate };
    }
  });

  ctx.effect(() => () => {
    try {
      if (typeof offSession === 'function') offSession();
    } catch (err) {}
    const seen = new Set();
    for (const pending of pendingBySession.values()) {
      if (seen.has(pending)) continue;
      seen.add(pending);
      pending.done = true;
      try {
        const result = pending.dispose?.();
        if (result && typeof result.then === 'function') result.catch(() => {});
      } catch (err) {}
      try {
        pending.reject(new Error('medguards-det-conflict-route unloaded'));
      } catch (err) {}
    }
    pendingBySession.clear();
    pendingByRun.clear();
    gatesByRun.clear();
    finalByRun.clear();
  });
}
