// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGateState,
  registerRuleset,
  submitReview,
  evaluateGate,
  getReviewState,
  DEFAULT_SESSION_KEY,
  GATE_REASON_PREFIX,
  SERVICE_NAME,
} from './index.mjs';

test('positive', () => {
  const state = createGateState();
  const initial = { criteria: [{ field: 'phase', op: 'eq', value: '2' }] };
  const registered = registerRuleset(state, DEFAULT_SESSION_KEY, initial, {
    rulesetId: 'rs-positive',
    executionTools: ['rule-exec'],
  });
  assert.equal(registered.version, 0);
  assert.equal(registered.status, 'pending-review');
  assert.equal(registered.reviewed, false);

  const denied = evaluateGate(state, DEFAULT_SESSION_KEY, 'rule-exec', true);
  assert.equal(denied.allow, false);
  assert.ok(denied.reason.startsWith(GATE_REASON_PREFIX));
  const presented = JSON.parse(denied.reason.slice(GATE_REASON_PREFIX.length));
  assert.deepEqual(presented, {
    rulesetId: 'rs-positive',
    version: 0,
    status: 'pending-review',
    ruleset: initial,
  });
  let current = getReviewState(state, DEFAULT_SESSION_KEY);
  assert.equal(current.version, 0);
  assert.equal(current.presentCount, 1);
  assert.deepEqual(current.lastPresented, presented);

  const revised = { criteria: [
    { field: 'phase', op: 'eq', value: '2' },
    { field: 'enrollment', op: 'gte', value: 100 },
  ] };
  const reviewed = submitReview(state, DEFAULT_SESSION_KEY, { ruleset: revised });
  assert.equal(reviewed.version, 1);
  assert.equal(reviewed.status, 'reviewed');
  assert.deepEqual(reviewed.ruleset, revised);

  const allowed = evaluateGate(state, DEFAULT_SESSION_KEY, 'rule-exec', true);
  assert.equal(allowed.allow, true);
  assert.equal(allowed.reason, undefined);
  current = getReviewState(state, DEFAULT_SESSION_KEY);
  assert.equal(current.presentCount, 1);
  assert.deepEqual(current.ruleset, revised);
});

test('negative', () => {
  const state = createGateState();
  const initial = { criteria: [{ field: 'phase', op: 'eq', value: '3' }] };
  registerRuleset(state, DEFAULT_SESSION_KEY, initial, { rulesetId: 'rs-negative' });
  const before = getReviewState(state, DEFAULT_SESSION_KEY);
  const allowed = evaluateGate(state, DEFAULT_SESSION_KEY, 'rule-exec', false);
  assert.equal(allowed.allow, true);
  const after = getReviewState(state, DEFAULT_SESSION_KEY);
  assert.equal(after.version, 0);
  assert.equal(after.status, 'pending-review');
  assert.equal(after.presentCount, 0);
  assert.equal(after.lastPresented, null);
  assert.equal(after.version, before.version);
  assert.deepEqual(after.ruleset, initial);
});

test('reviewed ruleset is not gated again', () => {
  const state = createGateState();
  registerRuleset(state, DEFAULT_SESSION_KEY, { criteria: ['initial'] }, { rulesetId: 'rs-reviewed' });
  submitReview(state, DEFAULT_SESSION_KEY, { ruleset: { criteria: ['reviewed'] } });
  const allowed = evaluateGate(state, DEFAULT_SESSION_KEY, 'rule-exec', true);
  assert.equal(allowed.allow, true);
  const current = getReviewState(state, DEFAULT_SESSION_KEY);
  assert.equal(current.version, 1);
  assert.equal(current.presentCount, 0);
  assert.deepEqual(current.ruleset, { criteria: ['reviewed'] });
});

test('executionTools narrows the gated execution path', () => {
  const state = createGateState();
  registerRuleset(state, DEFAULT_SESSION_KEY, { criteria: ['initial'] }, {
    rulesetId: 'rs-scoped',
    executionTools: ['rule-exec'],
  });
  const other = evaluateGate(state, DEFAULT_SESSION_KEY, 'other-tool', true);
  assert.equal(other.allow, true);
  assert.equal(getReviewState(state, DEFAULT_SESSION_KEY).presentCount, 0);
  const target = evaluateGate(state, DEFAULT_SESSION_KEY, 'rule-exec', true);
  assert.equal(target.allow, false);
  assert.equal(getReviewState(state, DEFAULT_SESSION_KEY).presentCount, 1);
});

test('ruleset snapshots are detached from caller objects', () => {
  const state = createGateState();
  const input = { criteria: ['initial'] };
  registerRuleset(state, DEFAULT_SESSION_KEY, input, { rulesetId: 'rs-clone' });
  input.criteria.push('mutated');
  const current = getReviewState(state, DEFAULT_SESSION_KEY);
  assert.deepEqual(current.ruleset, { criteria: ['initial'] });
});

test('invalid inputs are rejected', () => {
  const state = createGateState();
  assert.throws(() => submitReview(state, DEFAULT_SESSION_KEY, { ruleset: { a: 1 } }));
  assert.throws(() => registerRuleset(state, DEFAULT_SESSION_KEY, () => 1, { rulesetId: 'bad-1' }));
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => registerRuleset(state, DEFAULT_SESSION_KEY, cyclic, { rulesetId: 'bad-2' }));
  assert.throws(() => registerRuleset(state, DEFAULT_SESSION_KEY, { ok: true }, {
    rulesetId: 'bad-3',
    executionTools: [],
  }));
  registerRuleset(state, DEFAULT_SESSION_KEY, { ok: true }, { rulesetId: 'ok-1' });
  assert.throws(() => submitReview(state, DEFAULT_SESSION_KEY, { notRuleset: 1 }));
  assert.throws(() => submitReview(state, DEFAULT_SESSION_KEY, null));
  assert.equal(getReviewState(state, DEFAULT_SESSION_KEY).version, 0);
  submitReview(state, DEFAULT_SESSION_KEY, { ruleset: { ok: false } });
  assert.throws(() => submitReview(state, DEFAULT_SESSION_KEY, { ruleset: { ok: true } }));
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'preExecutionRuleReviewGate service must be provided by the mounted plugin');

  const uid = globalThis.crypto.randomUUID();
  const probeName = 'prr-probe-' + uid;
  const rulesetId = 'rs-' + uid;
  const executed = [];
  let probeDispose;

  try {
    probeDispose = ctx.tools.register({
      name: probeName,
      description: 'Synthetic rule execution probe used by pre-execution-rule-review runtimeCheck.',
      parameters: {
        type: 'object',
        properties: { tag: { type: 'string' } },
        required: ['tag'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        executed.push(args.tag);
        return {
          tag: args.tag,
          current: service.getCurrentRuleset(),
        };
      },
    });

    const initial = { rules: [{ field: 'disease', op: 'eq', value: 'gastric-cancer' }] };
    service.registerRuleset(initial, { rulesetId, executionTools: [probeName] });

    const firstCallId = 'call-' + globalThis.crypto.randomUUID();
    const firstBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: firstCallId,
        name: probeName,
        arguments: JSON.stringify({ tag: 'before-review' }),
      }],
      signal: new AbortController().signal,
    });
    const firstHit = firstBatch.results.find(r => r.callId === firstCallId);
    assert.ok(firstHit, 'blocked probe call must have a result entry');
    const firstItem = firstHit.result;
    assert.ok(firstItem, 'blocked probe call must have a result item');
    assert.equal(executed.length, 0, 'guarded probe tool must not execute before review');
    const firstDump = JSON.stringify(firstItem);
    assert.ok(firstItem.isError === true || firstDump.includes(GATE_REASON_PREFIX), 'blocked probe result must expose the gate reason');

    const pending = service.getCurrentRuleset();
    assert.ok(pending, 'pending ruleset state must exist');
    assert.equal(pending.status, 'pending-review');
    assert.equal(pending.version, 0);
    assert.equal(pending.presentCount, 1);
    assert.deepEqual(pending.lastPresented.ruleset, initial);

    const revised = { rules: [
      { field: 'disease', op: 'eq', value: 'gastric-cancer' },
      { field: 'enrollment', op: 'gte', value: 100 },
    ] };
    const reviewed = service.submitReview({ ruleset: revised });
    assert.equal(reviewed.status, 'reviewed');
    assert.equal(reviewed.version, 1);

    const secondCallId = 'call-' + globalThis.crypto.randomUUID();
    const secondBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: secondCallId,
        name: probeName,
        arguments: JSON.stringify({ tag: 'after-review' }),
      }],
      signal: new AbortController().signal,
    });
    const secondHit = secondBatch.results.find(r => r.callId === secondCallId);
    assert.ok(secondHit, 'reviewed probe call must have a result entry');
    const secondItem = secondHit.result;
    assert.ok(secondItem, 'reviewed probe call must have a result item');
    assert.equal(secondItem.isError, false, secondItem.error?.message);
    assert.equal(secondItem.value.tag, 'after-review');
    assert.equal(secondItem.value.current.version, 1);
    assert.equal(secondItem.value.current.status, 'reviewed');
    assert.deepEqual(secondItem.value.current.ruleset, revised);
    assert.deepEqual(executed, ['after-review']);

    const countBefore = service.getCurrentRuleset().presentCount;
    const thirdCallId = 'call-' + globalThis.crypto.randomUUID();
    const thirdBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: thirdCallId,
        name: probeName,
        arguments: JSON.stringify({ tag: 'reviewed-again' }),
      }],
      signal: new AbortController().signal,
    });
    const thirdHit = thirdBatch.results.find(r => r.callId === thirdCallId);
    assert.ok(thirdHit, 'completed-review probe call must have a result entry');
    const thirdItem = thirdHit.result;
    assert.ok(thirdItem, 'completed-review probe call must have a result item');
    assert.equal(thirdItem.isError, false, thirdItem.error?.message);
    assert.equal(service.getCurrentRuleset().presentCount, countBefore);
    assert.equal(service.getCurrentRuleset().version, 1);
    assert.deepEqual(executed, ['after-review', 'reviewed-again']);
  } finally {
    service.clear();
    if (typeof probeDispose === 'function') probeDispose();
  }
}
