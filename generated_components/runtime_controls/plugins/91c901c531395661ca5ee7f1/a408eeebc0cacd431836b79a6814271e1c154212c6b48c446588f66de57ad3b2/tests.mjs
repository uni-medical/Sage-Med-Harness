// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  MAX_TURNS,
  SERVICE_NAME,
  evaluateExecutionAttempt,
  beginNewTurn,
  isExecutionTool
} from './index.mjs';

test('positive', () => {
  const first = evaluateExecutionAttempt({ turns: 0, attempted: false });
  assert.equal(first.allowed, true);
  assert.equal(first.code, 'allowed');
  assert.equal(first.reason, null);
  assert.deepEqual(first.state, { turns: 1, attempted: true });

  const second = evaluateExecutionAttempt(first.state);
  assert.equal(second.allowed, false);
  assert.equal(second.code, 'turn_attempt_used');
  assert.equal(second.reason.includes('interactionTurnBudgetCap'), true);
  assert.deepEqual(second.state, { turns: 1, attempted: true });

  let state = { turns: 0, attempted: false };
  for (let i = 0; i < MAX_TURNS; i += 1) {
    const turn = beginNewTurn(state);
    assert.equal(turn.accepted, true);
    state = turn.state;
    const attempt = evaluateExecutionAttempt(state);
    assert.equal(attempt.allowed, true);
    assert.deepEqual(attempt.state, { turns: i + 1, attempted: true });
    state = attempt.state;
  }
  assert.equal(state.turns, 50);
  const capped = evaluateExecutionAttempt(state);
  assert.equal(capped.allowed, false);
  assert.equal(capped.code, 'turn_budget_exhausted');
  const closed = beginNewTurn(state);
  assert.equal(closed.accepted, false);
  assert.equal(closed.code, 'turn_budget_exhausted');
  assert.deepEqual(closed.state, { turns: 50, attempted: true });
});

test('negative', () => {
  const initial = evaluateExecutionAttempt(null);
  assert.equal(initial.allowed, true);
  assert.equal(initial.reason, null);
  assert.deepEqual(initial.state, { turns: 1, attempted: true });

  const underCap = evaluateExecutionAttempt({ turns: 49, attempted: false });
  assert.equal(underCap.allowed, true);
  assert.deepEqual(underCap.state, { turns: 50, attempted: true });

  assert.equal(isExecutionTool('read_file', { path: 'note.txt' }, undefined), false);
  assert.equal(isExecutionTool('grep', { pattern: 'SELECT 1' }, undefined), false);
  assert.equal(isExecutionTool('web_search', { query: 'python tutorial' }, undefined), false);
});

test('turn-boundary-reset', () => {
  const afterAttempt = { turns: 3, attempted: true };
  const same = evaluateExecutionAttempt(afterAttempt);
  assert.equal(same.allowed, false);
  const next = beginNewTurn(afterAttempt);
  assert.equal(next.accepted, true);
  assert.deepEqual(next.state, { turns: 3, attempted: false });
  const allowed = evaluateExecutionAttempt(next.state);
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.state, { turns: 4, attempted: true });
});

test('cap-is-fixed-at-50', () => {
  assert.equal(MAX_TURNS, 50);
  const at49 = evaluateExecutionAttempt({ turns: 49, attempted: false });
  assert.equal(at49.allowed, true);
  assert.deepEqual(at49.state, { turns: 50, attempted: true });
  const at50 = evaluateExecutionAttempt({ turns: 50, attempted: false });
  assert.equal(at50.allowed, false);
  assert.equal(at50.code, 'turn_budget_exhausted');
  assert.deepEqual(at50.state, { turns: 50, attempted: false });
});

test('invalid-state-fails-closed', () => {
  const bad = evaluateExecutionAttempt({ turns: -1, attempted: false });
  assert.equal(bad.allowed, false);
  assert.equal(bad.code, 'invalid_state');
  const badTurn = beginNewTurn({ turns: 'x', attempted: false });
  assert.equal(badTurn.accepted, false);
});

test('execution-tool-classification', () => {
  assert.equal(isExecutionTool('python', { code: 'print(1)' }, undefined), true);
  assert.equal(isExecutionTool('execute_sql', { query: 'SELECT 1' }, undefined), true);
  assert.equal(isExecutionTool('bash', { command: 'true' }, undefined), true);
  assert.equal(isExecutionTool('custom_runner', {}, ['custom_runner']), true);
  assert.equal(isExecutionTool('custom_runner', {}, ['other']), false);
});

function textOf(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

function isPluginDeny(item) {
  const parts = [];
  if (item && item.error !== undefined) {
    const err = item.error;
    parts.push(typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : textOf(err));
  }
  if (item && item.value !== undefined) {
    parts.push(textOf(item.value));
  }
  if (item && typeof item.message === 'string') {
    parts.push(item.message);
  }
  return parts.join(' ').includes('interactionTurnBudgetCap');
}

async function executeOne(ctx, assert, name, args, callId) {
  let batch;
  try {
    batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    if (message.includes('interactionTurnBudgetCap')) {
      return { isError: true, error: { message: message } };
    }
    throw error;
  }
  const hit = batch && Array.isArray(batch.results)
    ? batch.results.find((r) => r.callId === callId)
    : undefined;
  assert.ok(hit, 'missing tool result for call ' + callId);
  return hit.result;
}

function toolRank(name) {
  const n = name.toLowerCase();
  if (n.includes('python')) return 0;
  if (n.includes('bash') || n.includes('shell') || n.includes('command')) return 1;
  if (n.includes('exec') || n.includes('run')) return 2;
  if (n.includes('sql') || n.includes('query')) return 3;
  return 4;
}

function pickProbeTool(defs) {
  const usable = defs.filter((def) => def && typeof def.name === 'string' && isExecutionTool(def.name, {}, undefined));
  usable.sort((a, b) => toolRank(a.name) - toolRank(b.name));
  return usable.length > 0 ? usable[0] : null;
}

function sampleValue(key, property, toolName) {
  const prop = property && typeof property === 'object' ? property : {};
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum[0];
  const type = typeof prop.type === 'string' ? prop.type : '';
  const k = String(key).toLowerCase();
  if (type === 'boolean') return false;
  if (type === 'integer' || type === 'number') return 0;
  if (type === 'array') return [];
  if (type === 'object') return {};
  if (k.includes('query') || k.includes('sql') || k.includes('statement')) return 'SELECT 1';
  if (k.includes('code') || k.includes('python') || k.includes('script') || k.includes('source')) return 'pass';
  if (k.includes('command') || k.includes('cmd') || k.includes('shell') || k.includes('input')) return 'true';
  if (toolName.toLowerCase().includes('python')) return 'pass';
  return 'true';
}

function buildProbeArgs(def, toolName) {
  const schema = def && (def.parameters || def.inputSchema || def.parametersSchema)
    ? (def.parameters || def.inputSchema || def.parametersSchema)
    : {};
  const props = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = schema && Array.isArray(schema.required) ? schema.required : Object.keys(props);
  const args = {};
  for (const key of required) {
    args[key] = sampleValue(key, props[key], toolName);
  }
  if (Object.keys(args).length === 0 && Object.keys(props).length === 0) {
    const n = toolName.toLowerCase();
    if (n.includes('python')) return { code: 'pass' };
    if (n.includes('sql') || n.includes('query')) return { query: 'SELECT 1' };
    return { command: 'true' };
  }
  return args;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'host ctx.tools.execute is unavailable');
  const service = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  assert.ok(service && typeof service.startTurn === 'function' && typeof service.getState === 'function', 'registered interactionTurnBudgetCap service is unavailable');
  const rawDefinitions = typeof ctx.tools.definitions === 'function' ? await ctx.tools.definitions() : [];
  const definitions = Array.isArray(rawDefinitions) ? rawDefinitions : [];
  const probeDef = pickProbeTool(definitions);
  assert.ok(probeDef, 'no SQL/Python execution tool found in ctx.tools.definitions()');
  const probeName = probeDef.name;
  const probeArgs = buildProbeArgs(probeDef, probeName);
  if (typeof service.release === 'function') service.release(null);
  try {
    const firstId = 'itbc-' + randomUUID();
    const first = await executeOne(ctx, assert, probeName, probeArgs, firstId);
    assert.equal(isPluginDeny(first), false, 'first attempt of a fresh turn must not be blocked by this plugin');
    const stateAfterFirst = service.getState(null);
    assert.equal(stateAfterFirst.turns, 1);
    assert.equal(stateAfterFirst.attempted, true);

    const secondId = 'itbc-' + randomUUID();
    const second = await executeOne(ctx, assert, probeName, probeArgs, secondId);
    assert.equal(isPluginDeny(second), true, 'second SQL/Python attempt in the same turn must be denied by this plugin');
    const stateAfterSecond = service.getState(null);
    assert.equal(stateAfterSecond.turns, 1);
    assert.equal(stateAfterSecond.attempted, true);

    const nextTurn = service.startTurn(null);
    assert.equal(nextTurn.accepted, true);
    const stateAtNextTurn = service.getState(null);
    assert.equal(stateAtNextTurn.turns, 1);
    assert.equal(stateAtNextTurn.attempted, false);

    const thirdId = 'itbc-' + randomUUID();
    const third = await executeOne(ctx, assert, probeName, probeArgs, thirdId);
    assert.equal(isPluginDeny(third), false, 'first attempt of the next turn must be allowed');
    const stateAfterThird = service.getState(null);
    assert.equal(stateAfterThird.turns, 2);
    assert.equal(stateAfterThird.attempted, true);
  } finally {
    if (typeof service.release === 'function') service.release(null);
  }
}
