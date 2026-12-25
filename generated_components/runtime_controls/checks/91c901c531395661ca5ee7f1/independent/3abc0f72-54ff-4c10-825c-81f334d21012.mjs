const SERVICE_NAME = 'interactionTurnBudgetCap';
const MARKER = 'interactionTurnBudgetCap';
const MAX_TURNS = 50;

function safeText(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

function denialText(item) {
  const parts = [];
  if (item && item.error !== undefined) {
    const err = item.error;
    parts.push(typeof err === 'string' ? err : (err && typeof err.message === 'string' ? err.message : safeText(err)));
  }
  if (item && item.value !== undefined) parts.push(safeText(item.value));
  if (item && typeof item.message === 'string') parts.push(item.message);
  return parts.join(' ');
}

function isPluginDenial(item) {
  return denialText(item).includes(MARKER);
}

function isExecutionToolName(name) {
  const n = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (n.length === 0) return false;
  if (/(sql|sqlite|python|(^|[_-])py([_-]|$))/.test(n)) return true;
  const hasVerb = /(^|[_-])(exec|execute|run|shell|bash|sh|cmd|command|terminal|repl|sandbox|code|script|eval)([_-]|$)/.test(n);
  if (hasVerb) return true;
  const readOnly = /(^|[_-])(read|write|edit|list|grep|glob|search|find|view|fetch|browser|web|stat|descri[ea-z]*|schema|metadata|http|curl|todo|memory|ask|info)([_-]|$)/.test(n);
  if (readOnly) return false;
  if (n.includes('query')) {
    if (n.includes('web') || n.includes('search')) return false;
    return true;
  }
  return false;
}

function executionRank(name) {
  const n = String(name).toLowerCase();
  if (n.includes('python')) return 0;
  if (n.includes('sql')) return 1;
  if (n.includes('bash') || n.includes('shell') || n.includes('command') || n.includes('sh')) return 2;
  if (n.includes('exec') || n.includes('run')) return 3;
  return 4;
}

function pickExecutionTool(definitions) {
  const usable = [];
  for (const def of definitions) {
    if (def && typeof def.name === 'string' && def.name.trim().length > 0 && isExecutionToolName(def.name)) {
      usable.push(def);
    }
  }
  usable.sort((a, b) => {
    const diff = executionRank(a.name) - executionRank(b.name);
    if (diff !== 0) return diff;
    const an = String(a.name).toLowerCase();
    const bn = String(b.name).toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
  return usable.length > 0 ? usable[0] : null;
}

function schemaOf(def) {
  if (!def || typeof def !== 'object') return {};
  const schema = def.parameters ?? def.inputSchema ?? def.parametersSchema;
  return schema && typeof schema === 'object' ? schema : {};
}

function sampleValue(key, property, toolName) {
  const prop = property && typeof property === 'object' ? property : {};
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum[0];
  const type = typeof prop.type === 'string' ? prop.type : '';
  const k = String(key).toLowerCase();
  if (type === 'boolean') return false;
  if (type === 'integer' || type === 'number') return 1;
  if (type === 'array') return [];
  if (type === 'object') return {};
  if (k.includes('query') || k.includes('sql') || k.includes('statement')) return 'SELECT 1';
  if (k.includes('code') || k.includes('python') || k.includes('script') || k.includes('source')) return 'pass';
  if (k.includes('command') || k.includes('cmd') || k.includes('shell') || k.includes('input')) return 'true';
  const n = String(toolName).toLowerCase();
  if (n.includes('python')) return 'pass';
  if (n.includes('sql')) return 'SELECT 1';
  return 'true';
}

function buildToolArgs(def, toolName) {
  const schema = schemaOf(def);
  const props = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = schema && Array.isArray(schema.required) ? schema.required : Object.keys(props);
  const args = {};
  for (const key of required) {
    if (typeof key === 'string') args[key] = sampleValue(key, props[key], toolName);
  }
  if (Object.keys(args).length === 0) {
    const n = String(toolName).toLowerCase();
    if (n.includes('python')) return { code: 'pass' };
    if (n.includes('sql')) return { query: 'SELECT 1' };
    return { command: 'true' };
  }
  return args;
}

async function executeToolCall(ctx, assert, toolName, args, callId) {
  let batch;
  try {
    batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    return { isError: true, error: { message } };
  }
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute returned no results array');
  const hit = batch.results.find((item) => item && item.callId === callId);
  assert.ok(hit, 'missing tool result for call ' + callId);
  return hit.result;
}

function decodeToolResult(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_) { return raw; }
  }
  return raw;
}

function findSessionFromResult(result) {
  const events = Array.isArray(result?.events) ? result.events : [];
  for (const event of events) {
    const candidates = [
      event?.sessionId,
      event?.session,
      event?.data?.sessionId,
      event?.data?.session,
      event?.data?.agent?.session
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) return candidate;
      if (candidate && typeof candidate === 'object') {
        const id = candidate.id ?? candidate.sessionId ?? candidate.header?.id ?? candidate.header?.sessionId;
        if (typeof id === 'string' && id.length > 0) return candidate;
      }
    }
  }
  return null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute is unavailable');
    assert.ok(typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions is unavailable');
    const service = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
    assert.ok(
      service && typeof service.startTurn === 'function' && typeof service.getState === 'function' && typeof service.release === 'function',
      'registered interactionTurnBudgetCap service is unavailable'
    );
    const rawDefinitions = await ctx.tools.definitions();
    const definitions = Array.isArray(rawDefinitions) ? rawDefinitions : [];
    const probeDef = pickExecutionTool(definitions);
    assert.ok(probeDef, 'no SQL/Python execution tool found in ctx.tools.definitions()');
    const probeName = probeDef.name;
    const probeArgs = buildToolArgs(probeDef, probeName);
    const baseId = 'itbc-' + globalThis.crypto.randomUUID();
    let sequence = 0;
    const nextCallId = () => baseId + '-' + (sequence += 1);
    let otherSession = null;
    try {
      service.release(null);

      const first = await executeToolCall(ctx, assert, probeName, probeArgs, nextCallId());
      assert.equal(first.isError, false, first.error?.message ?? 'first execution attempt should not error');
      assert.equal(isPluginDenial(first), false, 'first execution attempt of a fresh turn must be allowed');
      const stateAfterFirst = service.getState(null);
      assert.equal(stateAfterFirst.turns, 1);
      assert.equal(stateAfterFirst.attempted, true);
      assert.equal(stateAfterFirst.remaining, 49);
      assert.equal(stateAfterFirst.closed, false);
      assert.equal(stateAfterFirst.maxTurns, MAX_TURNS);

      const second = await executeToolCall(ctx, assert, probeName, probeArgs, nextCallId());
      assert.equal(isPluginDenial(second), true, 'second execution attempt in the same turn must be denied');
      const stateAfterSecond = service.getState(null);
      assert.equal(stateAfterSecond.turns, 1);
      assert.equal(stateAfterSecond.attempted, true);

      const nextTurn = service.startTurn(null);
      assert.equal(nextTurn.accepted, true, 'a new turn must be accepted under the 50-turn cap');
      assert.equal(nextTurn.turns, 1);
      assert.equal(nextTurn.attempted, false);

      const third = await executeToolCall(ctx, assert, probeName, probeArgs, nextCallId());
      assert.equal(third.isError, false, third.error?.message ?? 'first attempt of the next turn should not error');
      assert.equal(isPluginDenial(third), false, 'first attempt of the next turn must be allowed');
      const stateAfterThird = service.getState(null);
      assert.equal(stateAfterThird.turns, 2);
      assert.equal(stateAfterThird.attempted, true);

      for (let turn = 3; turn <= MAX_TURNS; turn += 1) {
        const started = service.startTurn(null);
        assert.equal(started.accepted, true, 'turn ' + turn + ' must start while under the cap');
        const attempt = await executeToolCall(ctx, assert, probeName, probeArgs, nextCallId());
        assert.equal(attempt.isError, false, attempt.error?.message ?? ('turn ' + turn + ' attempt should not error'));
        assert.equal(isPluginDenial(attempt), false, 'turn ' + turn + ' first attempt must be allowed');
        const state = service.getState(null);
        assert.equal(state.turns, turn, 'turn counter after turn ' + turn);
        assert.equal(state.attempted, true);
        assert.equal(state.remaining, MAX_TURNS - turn);
      }

      const closedTurn = service.startTurn(null);
      assert.equal(closedTurn.accepted, false, 'new turns must be rejected after 50 interaction turns');
      assert.equal(closedTurn.turns, MAX_TURNS);
      assert.equal(closedTurn.maxTurns, MAX_TURNS);
      assert.ok(typeof closedTurn.reason === 'string' && closedTurn.reason.includes(MARKER), 'rejected turn must carry the turn-budget marker');

      const cappedAttempt = await executeToolCall(ctx, assert, probeName, probeArgs, nextCallId());
      assert.equal(isPluginDenial(cappedAttempt), true, 'execution attempt after 50 turns must be denied');
      const cappedState = service.getState(null);
      assert.equal(cappedState.turns, MAX_TURNS);
      assert.equal(cappedState.attempted, true);
      assert.equal(cappedState.remaining, 0);
      assert.equal(cappedState.closed, true);
      assert.equal(cappedState.maxTurns, MAX_TURNS);

      otherSession = baseId + '-other';
      const otherStart = service.startTurn(otherSession);
      assert.equal(otherStart.accepted, true, 'another session must remain open while the default session is capped');
      const otherState = service.getState(otherSession);
      assert.equal(otherState.turns, 0);
      assert.equal(otherState.attempted, false);
      assert.equal(otherState.closed, false);
      assert.equal(service.getState(null).closed, true);
      service.release(otherSession);
      otherSession = null;

      service.release(null);
      const releasedState = service.getState(null);
      assert.equal(releasedState.turns, 0);
      assert.equal(releasedState.attempted, false);
      assert.equal(releasedState.closed, false);
    } finally {
      if (otherSession !== null) service.release(otherSession);
      service.release(null);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    assert.ok(typeof runTask === 'function', 'runTask is unavailable');
    assert.ok(ctx && ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions is unavailable');
    const service = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
    assert.ok(service && typeof service.getState === 'function', 'registered interactionTurnBudgetCap service is unavailable');
    const rawDefinitions = await ctx.tools.definitions();
    const definitions = Array.isArray(rawDefinitions) ? rawDefinitions : [];
    const probeDef = pickExecutionTool(definitions);
    assert.ok(probeDef, 'no SQL/Python execution tool found in ctx.tools.definitions()');
    const probeName = probeDef.name;
    const probeArgs = buildToolArgs(probeDef, probeName);
    let capturedSession = null;
    try {
      const result = await runTask({
        prompt: 'Use the provided execution tool once to run a harmless probe, then report completion.',
        responses: [
          { tool: probeName, arguments: probeArgs },
          'Probe finished.'
        ],
        before(agent) {
          if (capturedSession === null) capturedSession = agent?.session ?? null;
        },
        after(agent) {
          if (capturedSession === null) capturedSession = agent?.session ?? null;
        }
      });
      assert.ok(result && Array.isArray(result.requests), 'runTask result requests missing');
      assert.ok(Array.isArray(result.events), 'runTask result events missing');
      assert.ok(result.requests.length >= 2, 'expected a tool request followed by a completion confirmation');
      const call = result.events.find((event) => event && event.type === 'tool/call' && event.data && event.data.name === probeName);
      assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'missing tool/call event for ' + probeName);
      const toolResultEvent = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
      assert.ok(toolResultEvent, 'missing tool/result event for callId ' + call.data.callId);
      const message = toolResultEvent.data.message;
      assert.notEqual(message.isError, true, 'first execution attempt in a real turn must not error');
      const payload = decodeToolResult(message.content);
      assert.equal(safeText(payload).includes(MARKER), false, 'first execution attempt in a real turn must not be denied by the turn budget cap');
      if (capturedSession === null) capturedSession = findSessionFromResult(result);
      if (capturedSession !== null) {
        const state = service.getState(capturedSession);
        assert.equal(state.turns, 1, 'real turn first execution attempt must consume one interaction turn');
        assert.equal(state.closed, false, 'session must remain open after one real turn');
        assert.equal(state.maxTurns, MAX_TURNS, 'session max turn budget must be 50');
      }
    } finally {
      if (capturedSession !== null && service && typeof service.release === 'function') {
        try { service.release(capturedSession); } catch (_) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
