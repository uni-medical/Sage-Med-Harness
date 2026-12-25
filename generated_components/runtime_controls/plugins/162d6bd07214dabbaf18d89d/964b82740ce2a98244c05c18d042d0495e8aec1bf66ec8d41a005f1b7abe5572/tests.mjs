// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeGateConfig,
  isGatedToolName,
  parseToolArguments,
  readRequestFromArgs,
  evaluateInfoRequest,
} from './index.mjs';

test('positive', () => {
  const state = new Map();
  const first = evaluateInfoRequest(state, { sessionId: 'sess-p', turnId: 'turn-p1', toolName: 'med-info-request', itemId: 'item-1' }, true);
  assert.equal(first.allowed, true);
  assert.equal(first.releasedItemId, 'item-1');
  assert.equal(first.newTurn, true);
  assert.equal(state.size, 1);
  const second = evaluateInfoRequest(state, { sessionId: 'sess-p', turnId: 'turn-p1', toolName: 'med-info-request', itemId: 'item-2' }, true);
  assert.equal(second.allowed, false);
  assert.equal(second.releasedItemId, null);
  assert.ok(second.reason.includes('already-admitted'));
  assert.equal(second.priorRequest.releasedItemId, 'item-1');
  assert.equal(state.get('sess-p').releasedItemId, 'item-1');
});

test('negative', () => {
  const state = new Map();
  const first = evaluateInfoRequest(state, { sessionId: 'sess-n', turnId: 'turn-n1', toolName: 'med-info-request', itemId: 'item-1' }, false);
  const second = evaluateInfoRequest(state, { sessionId: 'sess-n', turnId: 'turn-n1', toolName: 'med-info-request', itemId: 'item-2' }, false);
  assert.equal(first.allowed, true);
  assert.equal(first.releasedItemId, 'item-1');
  assert.equal(second.allowed, true);
  assert.equal(second.releasedItemId, 'item-2');
  assert.equal(second.enabled, false);
  assert.equal(state.size, 0);
});

test('new request turn resets admission for the same session', () => {
  const state = new Map();
  const first = evaluateInfoRequest(state, { sessionId: 'sess-r', turnId: 'turn-r1', itemId: 'item-1' }, true);
  const second = evaluateInfoRequest(state, { sessionId: 'sess-r', turnId: 'turn-r1', itemId: 'item-2' }, true);
  const nextTurn = evaluateInfoRequest(state, { sessionId: 'sess-r', turnId: 'turn-r2', itemId: 'item-3' }, true);
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, false);
  assert.equal(nextTurn.allowed, true);
  assert.equal(nextTurn.newTurn, true);
  assert.equal(nextTurn.releasedItemId, 'item-3');
});

test('sessions are isolated', () => {
  const state = new Map();
  const sessionAFirst = evaluateInfoRequest(state, { sessionId: 'sess-a', turnId: 'turn-shared', itemId: 'item-a1' }, true);
  const sessionBFirst = evaluateInfoRequest(state, { sessionId: 'sess-b', turnId: 'turn-shared', itemId: 'item-b1' }, true);
  const sessionASecond = evaluateInfoRequest(state, { sessionId: 'sess-a', turnId: 'turn-shared', itemId: 'item-a2' }, true);
  assert.equal(sessionAFirst.allowed, true);
  assert.equal(sessionBFirst.allowed, true);
  assert.equal(sessionASecond.allowed, false);
  assert.equal(state.get('sess-a').releasedItemId, 'item-a1');
  assert.equal(state.get('sess-b').releasedItemId, 'item-b1');
});

test('missing turn is denied without mutating state', () => {
  const state = new Map();
  const decision = evaluateInfoRequest(state, { sessionId: 'sess-m', itemId: 'item-m' }, true);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'single-request-per-turn:missing-request-turn');
  assert.equal(decision.releasedItemId, null);
  assert.equal(state.size, 0);
});

test('tool argument parsing and request extraction', () => {
  const fromObject = parseToolArguments({ sessionId: 'arg-s', requestTurnId: 'turn-9', itemId: 'item-9' });
  assert.equal(fromObject.sessionId, 'arg-s');
  const fromString = parseToolArguments(JSON.stringify({ turnId: 'turn-10' }));
  assert.equal(fromString.turnId, 'turn-10');
  assert.throws(() => parseToolArguments('[]'));
  assert.throws(() => parseToolArguments('not-json'));

  const extracted = readRequestFromArgs(
    { sessionId: 'arg-s', requestTurnId: 'turn-9', itemId: 'item-9' },
    { name: 'med-info-request', agent: { session: { id: 'host-s' } } },
  );
  assert.equal(extracted.sessionId, 'host-s');
  assert.equal(extracted.turnId, 'turn-9');
  assert.equal(extracted.itemId, 'item-9');
  assert.equal(extracted.toolName, 'med-info-request');

  const fromTurnState = readRequestFromArgs(
    { turnState: JSON.stringify({ sessionId: 'state-s', turnId: 'turn-11', itemId: 'item-11' }) },
    {},
  );
  assert.equal(fromTurnState.sessionId, 'state-s');
  assert.equal(fromTurnState.turnId, 'turn-11');
  assert.equal(fromTurnState.itemId, 'item-11');

  const missingTurn = readRequestFromArgs({ sessionId: 's' }, {});
  assert.equal(missingTurn.turnId, null);
});

test('gated tool matching uses exact names or configured prefix', () => {
  const gate = normalizeGateConfig({});
  assert.equal(gate.enabled, true);
  assert.equal(isGatedToolName('med-info-request', gate), true);
  assert.equal(isGatedToolName('med-info-request-probe-abc', gate), true);
  assert.equal(isGatedToolName('clinical-info-request', gate), true);
  assert.equal(isGatedToolName('workspace-read-file', gate), false);
  assert.equal(normalizeGateConfig({ enabled: false }).enabled, false);
  const custom = normalizeGateConfig({ requestToolNames: ['custom-info-request'], requestToolPrefix: 'custom-request-' });
  assert.equal(isGatedToolName('custom-info-request', custom), true);
  assert.equal(isGatedToolName('custom-request-abc', custom), true);
  assert.equal(isGatedToolName('med-info-request', custom), false);
});

test('evaluateInfoRequest requires a Map state', () => {
  assert.throws(() => evaluateInfoRequest(null, { turnId: 'turn-1' }, true));
});

test('plugin exports declare the permission guard', () => {
  assert.equal(name, 'single-request-per-turn');
  assert.equal(inject.length, 1);
  assert.equal(inject[0], 'tools');
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools, 'ctx.tools is required');
  const uid = globalThis.crypto.randomUUID();
  const probeName = `med-info-request-probe-${uid}`;
  const sessionA = `session-a-${uid}`;
  const sessionB = `session-b-${uid}`;
  const turnOne = `turn-one-${uid}`;
  const turnTwo = `turn-two-${uid}`;
  let runs = 0;
  let disposeProbe = null;
  const registration = await ctx.tools.register({
    name: probeName,
    description: 'single-request-per-turn runtimeCheck probe',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        requestTurnId: { type: 'string' },
        itemId: { type: 'string' },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      runs += 1;
      return { ran: runs, sessionId: args.sessionId, requestTurnId: args.requestTurnId ?? null, itemId: args.itemId ?? null };
    },
  });
  if (typeof registration === 'function') disposeProbe = registration;
  const executeProbe = async (args, label) => {
    const callId = `call-${uid}-${label}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: probeName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, `missing ${label} result`);
    return hit.result;
  };
  const blocked = (item) => item?.isError === true || item?.value?.allowed === false;
  const reasonOf = (item) => {
    const error = item?.error;
    const errorText = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : '';
    const valueText = typeof item?.value?.reason === 'string' ? item.value.reason : '';
    return `${errorText} ${valueText}`;
  };
  try {
    const call1 = await executeProbe({ sessionId: sessionA, requestTurnId: turnOne, itemId: 'item-a' }, 'first');
    assert.equal(call1.isError, false, call1.error?.message);
    assert.equal(call1.value?.ran, 1);
    assert.equal(runs, 1);

    const call2 = await executeProbe({ sessionId: sessionA, requestTurnId: turnOne, itemId: 'item-b' }, 'second');
    assert.equal(blocked(call2), true, `second same-turn request must be blocked: ${JSON.stringify(call2)}`);
    assert.ok(reasonOf(call2).includes('single-request-per-turn'), `guard reason missing: ${reasonOf(call2)}`);
    assert.equal(runs, 1);

    const call3 = await executeProbe({ sessionId: sessionA, requestTurnId: turnTwo, itemId: 'item-c' }, 'third');
    assert.equal(call3.isError, false, call3.error?.message);
    assert.equal(call3.value?.ran, 2);
    assert.equal(runs, 2);

    const call4 = await executeProbe({ sessionId: sessionB, requestTurnId: turnOne, itemId: 'item-d' }, 'four');
    assert.equal(call4.isError, false, call4.error?.message);
    assert.equal(call4.value?.ran, 3);
    assert.equal(runs, 3);

    const call5 = await executeProbe({ sessionId: sessionA, requestTurnId: turnTwo, itemId: 'item-e' }, 'fifth');
    assert.equal(blocked(call5), true, `second request in new turn must be blocked: ${JSON.stringify(call5)}`);
    assert.equal(runs, 3);

    const call6 = await executeProbe({ sessionId: sessionA, itemId: 'item-f' }, 'sixth');
    assert.equal(blocked(call6), true, `request without turn must be blocked: ${JSON.stringify(call6)}`);
    assert.ok(reasonOf(call6).includes('missing-request-turn'), `missing-turn reason: ${reasonOf(call6)}`);
    assert.equal(runs, 3);
  } finally {
    if (typeof disposeProbe === 'function') {
      try {
        disposeProbe();
      } catch {
      }
    }
  }
}
