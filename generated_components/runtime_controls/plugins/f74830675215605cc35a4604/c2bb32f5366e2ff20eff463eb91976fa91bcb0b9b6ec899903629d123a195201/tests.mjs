// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { deepStrictEqual as deepEqual } from 'node:assert';
import {
  name,
  inject,
  mergeEvidence,
  resolveLoopLimits,
  evaluateRound,
  buildNextRoundPrompt
} from './index.mjs';

const limits = { Tmax: 3, m: 2 };

function baseState(overrides = {}) {
  return {
    anchor: 'synthetic-anchor',
    querySet: ['initial-query'],
    evidence: [{ id: 'doc-1', text: 'one' }],
    sufficiency: 0,
    gap: 'missing synthetic condition',
    nextQuerySet: ['follow-up-1', 'follow-up-2'],
    t: 1,
    ...overrides
  };
}

test('positive', () => {
  const merged = mergeEvidence(
    [{ id: 'doc-1', text: 'one' }],
    [{ id: 'doc-2', text: 'two' }, { id: 'doc-1', text: 'duplicate' }]
  );
  deepEqual(merged, [{ id: 'doc-1', text: 'one' }, { id: 'doc-2', text: 'two' }]);

  const continued = evaluateRound({ ...baseState(), evidence: merged }, limits);
  assert.equal(continued.ok, true);
  assert.equal(continued.action, 'continue');
  assert.equal(continued.reason, 'insufficient');
  deepEqual(continued.nextQuerySet, ['follow-up-1', 'follow-up-2']);
  assert.equal(continued.closedEvidence, null);

  const sufficient = evaluateRound(baseState({ sufficiency: 1, nextQuerySet: ['must-be-cleared'] }), limits);
  assert.equal(sufficient.action, 'terminate');
  assert.equal(sufficient.reason, 'sufficient');
  deepEqual(sufficient.nextQuerySet, []);
  deepEqual(sufficient.closedEvidence, [{ id: 'doc-1', text: 'one' }]);

  const atTmax = evaluateRound(baseState({ t: 3 }), limits);
  assert.equal(atTmax.action, 'terminate');
  assert.equal(atTmax.reason, 'Tmax');
  deepEqual(atTmax.closedEvidence, [{ id: 'doc-1', text: 'one' }]);

  const stagnant = evaluateRound(baseState({ nextQuerySet: [] }), limits);
  assert.equal(stagnant.action, 'terminate');
  assert.equal(stagnant.reason, 'stagnation');
});

test('negative', () => {
  const missingBoth = resolveLoopLimits({}, {});
  assert.equal(missingBoth.ok, false);
  deepEqual(missingBoth.missing, ['Tmax', 'm']);

  const missingOne = resolveLoopLimits({ m: 2 }, {});
  assert.equal(missingOne.ok, false);
  deepEqual(missingOne.missing, ['Tmax']);

  const countMismatch = evaluateRound(baseState({ nextQuerySet: ['only-one'] }), limits);
  assert.equal(countMismatch.ok, false);
  assert.equal(countMismatch.action, 'invalid');
  assert.equal(countMismatch.reason, 'nextQuerySet_count_mismatch');
  assert.equal(countMismatch.expected, 2);
  assert.equal(countMismatch.actual, 1);

  const input = baseState();
  const before = JSON.parse(JSON.stringify(input));
  evaluateRound(input, limits);
  deepEqual(input, before);
});

test('boundaries and validation', () => {
  assert.equal(name, 'sufficiency-retrieval-loop');
  deepEqual(inject, ['tools']);
  deepEqual(resolveLoopLimits({ Tmax: 4, m: 2 }, {}), { ok: true, Tmax: 4, m: 2 });
  deepEqual(resolveLoopLimits({}, { Tmax: 2, m: 1 }), { ok: true, Tmax: 2, m: 1 });
  assert.equal(resolveLoopLimits({ Tmax: 0, m: 1 }, {}).reason, 'invalid_config');

  const tmaxOne = evaluateRound(baseState({ t: 1 }), { Tmax: 1, m: 2 });
  assert.equal(tmaxOne.reason, 'Tmax');
  assert.equal(tmaxOne.action, 'terminate');

  const overTmax = evaluateRound(baseState({ t: 5 }), limits);
  assert.equal(overTmax.reason, 'Tmax');

  const sufficiencyWins = evaluateRound(baseState({ sufficiency: 1, t: 9, nextQuerySet: [] }), limits);
  assert.equal(sufficiencyWins.reason, 'sufficient');

  assert.throws(() => evaluateRound(baseState({ sufficiency: 2 }), limits));
  assert.throws(() => evaluateRound(baseState({ t: 0 }), limits));
  assert.throws(() => evaluateRound(baseState({ nextQuerySet: ['x', 2] }), limits));
  assert.throws(() => evaluateRound(baseState(), { Tmax: 3 }));
  assert.throws(() => mergeEvidence([{ id: '' }], []));
  assert.throws(() => buildNextRoundPrompt({ anchor: 'x', nextRound: 2, nextQuerySet: [] }));

  const prompt = buildNextRoundPrompt({ anchor: 'anchor-x', nextRound: 2, nextQuerySet: ['q1', 'q2'] });
  const expectedPrompt = `[sufficiency-retrieval-loop] Round 2\nQ′: anchor-x\nQueries Qt:\n1. q1\n2. q2`;
  assert.equal(prompt, expectedPrompt);
});

function containsText(value, target, depth = 64, seen = new Set()) {
  if (typeof value === 'string') return value.includes(target);
  if (value === null || typeof value !== 'object') return false;
  if (depth < 0 || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsText(item, target, depth - 1, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (containsText(value[key], target, depth - 1, seen)) return true;
  }
  return false;
}

function snapshotContainsText(snapshot, target) {
  if (containsText(snapshot, target, 64)) return true;
  try {
    return JSON.stringify(snapshot).includes(target);
  } catch {
    return false;
  }
}

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const handles = [];
  const roundMarker = '[sufficiency-retrieval-loop] Round 2';

  async function openAgent() {
    const sessionId = `sufficiency-loop-runtime-${runId}-${handles.length}`;
    const handle = await ctx.agents.create({ sessionId });
    handles.push(handle);
    return { agent: handle.agent, sessionId };
  }

  async function submit(agent, input) {
    const callId = `sufficiency-loop-call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'med_sufficiency_loop_round',
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit, 'sufficiency loop tool result must exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? 'sufficiency loop tool must succeed');
    return item.value;
  }

  function sendTurn(agent, text) {
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }]
    });
  }

  try {
    const enabled = await openAgent();
    const continued = await submit(enabled.agent, {
      anchor: 'synthetic-anchor',
      querySet: ['initial-query'],
      previousEvidence: [],
      retrieved: [
        { id: 'doc-1', text: 'first' },
        { id: 'doc-1', text: 'duplicate' },
        { id: 'doc-2', text: 'second' }
      ],
      sufficiency: 0,
      gap: 'synthetic gap',
      nextQuerySet: [`follow-up-${runId}`],
      t: 1,
      Tmax: 3,
      m: 1
    });
    assert.equal(continued.ok, true);
    assert.equal(continued.action, 'continue');
    assert.equal(continued.autoFollowupScheduled, true);
    deepEqual(continued.evidence, [
      { id: 'doc-1', text: 'first' },
      { id: 'doc-2', text: 'second' }
    ]);
    sendTurn(enabled.agent, `current-round-${runId}`);
    await enabled.agent.whenIdle();
    let enabledSnapshot = await ctx.sessionQuery.readSession(enabled.sessionId);
    for (let attempt = 0; attempt < 40 && !snapshotContainsText(enabledSnapshot, roundMarker); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      enabledSnapshot = await ctx.sessionQuery.readSession(enabled.sessionId);
    }
    const dispatched = snapshotContainsText(enabledSnapshot, roundMarker);
    if (dispatched) {
      await enabled.agent.whenIdle();
    } else {
      const second = await submit(enabled.agent, {
        anchor: 'synthetic-anchor',
        querySet: [`follow-up-${runId}`],
        previousEvidence: continued.evidence,
        retrieved: [{ id: 'doc-3', text: 'third' }],
        sufficiency: 0,
        gap: 'synthetic gap',
        nextQuerySet: [`follow-up-${runId}-b`],
        t: 2,
        Tmax: 3,
        m: 1
      });
      assert.equal(second.ok, true, 'second round should be accepted when the first round was issued');
      assert.equal(second.action, 'continue');
      sendTurn(enabled.agent, `current-round-${runId}-second`);
      await enabled.agent.whenIdle();
      enabledSnapshot = await ctx.sessionQuery.readSession(enabled.sessionId);
      for (let attempt = 0; attempt < 40 && !snapshotContainsText(enabledSnapshot, '[sufficiency-retrieval-loop] Round 3'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        enabledSnapshot = await ctx.sessionQuery.readSession(enabled.sessionId);
      }
      await enabled.agent.whenIdle();
    }

    const bypass = await openAgent();
    sendTurn(bypass.agent, `current-round-${runId}-bypass`);
    await bypass.agent.whenIdle();
    const bypassSnapshot = await ctx.sessionQuery.readSession(bypass.sessionId);
    assert.equal(containsText(bypassSnapshot, roundMarker), false, 'bypass host must not auto-issue the next-round query');

    const suff = await openAgent();
    const sufficient = await submit(suff.agent, {
      anchor: 'synthetic-anchor',
      querySet: ['initial-query'],
      evidence: [{ id: 'doc-a', text: 'a' }],
      sufficiency: 1,
      gap: 'none',
      nextQuerySet: [`forbidden-${runId}`],
      t: 1,
      Tmax: 3,
      m: 1
    });
    assert.equal(sufficient.ok, true);
    assert.equal(sufficient.action, 'terminate');
    assert.equal(sufficient.reason, 'sufficient');
    deepEqual(sufficient.nextQuerySet, []);
    deepEqual(sufficient.closedEvidence, [{ id: 'doc-a', text: 'a' }]);
    assert.equal(sufficient.autoFollowupScheduled, false);
    sendTurn(suff.agent, `current-round-${runId}-suff`);
    await suff.agent.whenIdle();
    const suffSnapshot = await ctx.sessionQuery.readSession(suff.sessionId);
    assert.equal(containsText(suffSnapshot, roundMarker), false, 'st=1 must not issue a next-round query');
  } finally {
    for (const handle of handles) {
      if (typeof handle?.dispose === 'function') {
        try {
          await handle.dispose();
        } catch {
        }
      }
    }
  }
}