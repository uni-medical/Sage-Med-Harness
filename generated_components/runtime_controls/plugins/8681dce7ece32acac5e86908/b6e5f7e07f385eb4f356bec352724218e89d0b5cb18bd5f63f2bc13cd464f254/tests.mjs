// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTrajectory,
  ingestEvent,
  formatTrajectory,
  extractSessionId,
  sessionIdFromAssembly,
  isTrajectoryEmpty
} from './index.mjs';

function collectText(value, visited = new Set(), depth = 0) {
  if (value === null || value === undefined || depth > 10) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return '';
  if (visited.has(value)) return '';
  visited.add(value);
  const parts = [];
  for (const key of Object.keys(value)) {
    if (key === 'tools') continue;
    const piece = collectText(value[key], visited, depth + 1);
    if (piece !== '') parts.push(piece);
  }
  return parts.join('\n');
}

test('positive', () => {
  let state = createTrajectory();
  state = ingestEvent(state, { type: 'user/message', data: { content: '患者主诉：胸痛两周' } });
  state = ingestEvent(state, { type: 'tool/call', data: { callId: 'c1', name: 'get_vitals', arguments: { section: 'vitals' } } });
  state = ingestEvent(state, { type: 'tool/result', data: { callId: 'c1', result: { hr: 88 } } });
  state = ingestEvent(state, { type: 'tool/call', data: { callId: 'c2', name: 'finish', arguments: {} } });
  state = ingestEvent(state, { type: 'tool/result', data: { callId: 'c2', result: '证据不足，继续查询' } });
  assert.equal(state.initial, '患者主诉：胸痛两周');
  assert.equal(state.steps.length, 2);
  assert.deepEqual(state.steps[0], {
    action: { name: 'get_vitals', arguments: { section: 'vitals' } },
    observation: { hr: 88 }
  });
  assert.deepEqual(state.steps[1], {
    action: { name: 'finish', arguments: {} },
    observation: '证据不足，继续查询'
  });
  const shown = formatTrajectory(state);
  assert.ok(shown.includes('患者主诉：胸痛两周'));
  assert.ok(shown.includes('动作 a_1: {"name":"get_vitals","arguments":{"section":"vitals"}}'));
  assert.ok(shown.includes('观察 r_1: {"hr":88}'));
  assert.ok(shown.includes('动作 a_2: {"name":"finish","arguments":{}}'));
  assert.ok(shown.includes('观察 r_2: 证据不足，继续查询'));
});

test('negative', () => {
  const baseline = createTrajectory();
  const afterTurn = ingestEvent(baseline, { type: 'turn/start', data: { turn: 1 } });
  assert.deepEqual(afterTurn, baseline);
  assert.equal(formatTrajectory(afterTurn), '');
  const afterBadCall = ingestEvent(baseline, { type: 'tool/call', data: { callId: 'c-empty' } });
  assert.deepEqual(afterBadCall, baseline);
  assert.equal(isTrajectoryEmpty(afterBadCall), true);
});

test('format matches x0 and action-observation pairs', () => {
  const state = {
    initial: 'x0',
    pending: [],
    steps: [{ action: { name: 'get_vitals', arguments: {} }, observation: 'ok' }]
  };
  const expected = '【evidxTrajectory 累计轨迹】\n初始输入 x0:\nx0\n轨迹步骤 1:\n动作 a_1: {"name":"get_vitals","arguments":{}}\n观察 r_1: ok';
  assert.equal(formatTrajectory(state), expected);
});

test('feedback observation without an action is appended', () => {
  const state = ingestEvent(createTrajectory(), {
    type: 'tool/result',
    data: { callId: 'fb-1', result: '继续取证' }
  });
  assert.equal(state.steps.length, 1);
  assert.equal(state.steps[0].action, null);
  assert.equal(state.steps[0].observation, '继续取证');
  assert.ok(formatTrajectory(state).includes('观察 r_1: 继续取证'));
});

test('pending action is paired by callId before append', () => {
  let state = ingestEvent(createTrajectory(), { type: 'tool/call', data: { callId: 'c9', name: 'get_guide' } });
  assert.equal(state.steps.length, 0);
  assert.equal(state.pending.length, 1);
  assert.equal(formatTrajectory(state), '');
  state = ingestEvent(state, { type: 'tool/result', data: { callId: 'c9', result: 'guideline' } });
  assert.equal(state.pending.length, 0);
  assert.deepEqual(state.steps[0], { action: 'get_guide', observation: 'guideline' });
});

test('session ids resolve for isolated states', () => {
  assert.equal(extractSessionId({ id: 's1' }, { type: 'tool/call' }), 's1');
  assert.equal(extractSessionId(undefined, { type: 'tool/call', sessionId: 's2' }), 's2');
  assert.equal(extractSessionId(undefined, { type: 'tool/call' }), '__default__');
  assert.equal(sessionIdFromAssembly({ session: { id: 's3' } }), 's3');
  assert.equal(sessionIdFromAssembly({}), '__default__');
});

test('initial input is captured once and malformed events do not throw', () => {
  let state = ingestEvent(null, { type: 'user/message', data: { content: 'first' } });
  assert.equal(state.initial, 'first');
  state = ingestEvent(state, { type: 'user/message', data: { content: 'second' } });
  assert.equal(state.initial, 'first');
  assert.deepEqual(ingestEvent(state, null), state);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('evidxTrajectoryMemory');
  assert.ok(service && typeof service.ingest === 'function', 'evidxTrajectoryMemory service is not provided');
  const uid = globalThis.crypto.randomUUID();
  const initial = 'RT_INITIAL_' + uid;
  const actionName = 'rt_tool_' + uid;
  const observation = 'RT_OBS_' + uid;
  const feedback = 'RT_FEEDBACK_' + uid;

  try {
    service.reset();
    const before = await ctx.systemPrompt.assemble({});
    const beforeText = collectText(before);
    assert.equal(beforeText.includes(initial), false, 'baseline prompt should not contain the trajectory');

    service.ingest(undefined, { type: 'user/message', data: { content: initial } });
    service.ingest(undefined, { type: 'tool/call', data: { callId: 'rt-call-' + uid, name: actionName, arguments: { probe: uid } } });
    service.ingest(undefined, { type: 'tool/result', data: { callId: 'rt-call-' + uid, result: { observation: observation } } });

    const assembled = await ctx.systemPrompt.assemble({});
    const text = collectText(assembled);
    assert.equal(text.includes(initial), true, 'assembled prompt should contain initial input');
    assert.equal(text.includes(actionName), true, 'assembled prompt should contain the recorded action');
    assert.equal(text.includes(observation), true, 'assembled prompt should contain the observation');
    assert.equal(text.includes('轨迹步骤 1:'), true, 'assembled prompt should contain one trajectory step');

    service.ingest(undefined, { type: 'tool/call', data: { callId: 'rt-fin-' + uid, name: 'finish', arguments: {} } });
    service.ingest(undefined, { type: 'tool/result', data: { callId: 'rt-fin-' + uid, result: feedback } });
    const feedbackAssembled = await ctx.systemPrompt.assemble({});
    assert.equal(collectText(feedbackAssembled).includes(feedback), true, 'feedback written to observation position should be reinjected');
  } finally {
    service.reset();
  }
}