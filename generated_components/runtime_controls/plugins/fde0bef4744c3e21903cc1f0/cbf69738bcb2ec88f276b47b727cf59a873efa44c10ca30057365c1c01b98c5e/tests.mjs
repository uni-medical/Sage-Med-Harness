// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideRoundControl, validateReport } from './index.mjs';

test('positive', () => {
  const next = decideRoundControl({
    round: 14,
    maxRounds: 15,
    consesus: false,
    votes: [{ optionId: 'A', count: 2 }, { optionId: 'B', count: 1 }]
  });
  assert.deepEqual(next, { action: 'next-round', round: 14, nextRound: 15 });

  const majority = decideRoundControl({
    round: 15,
    maxRounds: 15,
    consesus: false,
    votes: [{ optionId: 'A', count: 2 }, { optionId: 'B', count: 3 }, { optionId: 'C', count: 1 }]
  });
  assert.deepEqual(majority, {
    action: 'majority',
    round: 15,
    optionId: 'B',
    counts: [{ optionId: 'A', count: 2 }, { optionId: 'B', count: 3 }, { optionId: 'C', count: 1 }]
  });

  const tie = decideRoundControl({
    round: 15,
    maxRounds: 15,
    consesus: false,
    votes: [{ optionId: 'A', count: 2 }, { optionId: 'B', count: 2 }]
  });
  assert.deepEqual(tie, {
    action: 'reflector-request',
    round: 15,
    tiedOptions: ['A', 'B'],
    counts: [{ optionId: 'A', count: 2 }, { optionId: 'B', count: 2 }]
  });
});

test('negative', () => {
  const stopped = decideRoundControl({
    round: 15,
    maxRounds: 15,
    consesus: true,
    votes: [{ optionId: 'A', count: 1 }, { optionId: 'B', count: 1 }]
  });
  assert.deepEqual(stopped, { action: 'stop-consensus', round: 15 });
  assert.equal('nextRound' in stopped, false);

  const tie = decideRoundControl({
    round: 15,
    maxRounds: 15,
    consesus: false,
    votes: [{ optionId: 'A', count: 2 }, { optionId: 'B', count: 2 }]
  });
  assert.equal(tie.action, 'reflector-request');
  assert.equal('optionId' in tie, false);
});

test('round limit boundaries', () => {
  const atLimit = decideRoundControl({
    round: 15,
    maxRounds: 15,
    consesus: false,
    votes: [{ optionId: 'X', count: 3 }, { optionId: 'Y', count: 1 }]
  });
  assert.equal(atLimit.action, 'majority');
  assert.equal(atLimit.optionId, 'X');

  const belowLimit = decideRoundControl({
    round: 14,
    maxRounds: 15,
    consesus: false,
    votes: [{ optionId: 'X', count: 3 }, { optionId: 'Y', count: 3 }]
  });
  assert.equal(belowLimit.action, 'next-round');
  assert.equal(belowLimit.nextRound, 15);

  const consensusAtLimit = decideRoundControl({
    round: 15,
    maxRounds: 15,
    consesus: true,
    votes: [{ optionId: 'X', count: 3 }, { optionId: 'Y', count: 3 }]
  });
  assert.equal(consensusAtLimit.action, 'stop-consensus');
});

test('input validation', () => {
  assert.throws(() => validateReport({
    round: 0,
    consesus: false,
    votes: [{ optionId: 'A', count: 1 }]
  }));
  assert.throws(() => validateReport({
    round: 16,
    consesus: false,
    votes: [{ optionId: 'A', count: 1 }]
  }, 15));
  assert.throws(() => validateReport({
    round: 2,
    consesus: 'false',
    votes: [{ optionId: 'A', count: 1 }]
  }));
  assert.throws(() => validateReport({
    round: 2,
    consesus: false,
    votes: []
  }));
  assert.throws(() => validateReport({
    round: 2,
    consesus: false,
    votes: [{ optionId: 'A', count: -1 }]
  }));
  assert.throws(() => validateReport({
    round: 2,
    consesus: false,
    votes: [{ optionId: 'A', count: 1 }, { optionId: 'A', count: 2 }]
  }));
  assert.throws(() => decideRoundControl({
    round: 15,
    maxRounds: 15,
    consesus: false,
    votes: [{ optionId: 'A', count: 0 }, { optionId: 'B', count: 0 }]
  }));
});

export async function runtimeCheck(ctx, assert) {
  const reportTool = 'round-limit-consensus-control.report';
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((def) => def && def.name === reportTool), 'round control report tool must be registered');

  const sessionId = 'round-limit-consensus-control-runtime-' + globalThis.crypto.randomUUID();
  const seen = [];
  const listener = ctx.on('round-limit-consensus-control/reflector-request', (payload) => {
    seen.push(payload);
  }, { global: true });
  let created;
  try {
    created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'runtime agent must be created');
    const agent = created.agent;
    const callId = 'round-limit-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      agent,
      calls: [{
        type: 'tool-call',
        id: callId,
        name: reportTool,
        arguments: JSON.stringify({
          round: 15,
          consesus: false,
          votes: [{ optionId: 'alpha', count: 2 }, { optionId: 'beta', count: 2 }]
        })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results must exist');
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit, 'report tool call result must exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.accepted, true, 'fresh session report must be accepted');
    assert.equal(item.value.round, 15);

    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Round-limit control runtime probe. No clinical content.' }]
    });
    await agent.whenIdle();

    const request = seen.find((payload) => payload && payload.sessionId === sessionId);
    assert.ok(request, 'tie at round 15 must emit a Reflector request event');
    assert.equal(request.round, 15);
    assert.equal(request.tiedOptions.length, 2);
    assert.equal(request.tiedOptions[0], 'alpha');
    assert.equal(request.tiedOptions[1], 'beta');
    assert.equal('optionId' in request, false, 'tie must not choose an option');
  } finally {
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
    if (typeof listener === 'function') {
      listener();
    } else if (listener && typeof listener.dispose === 'function') {
      listener.dispose();
    }
  }
}