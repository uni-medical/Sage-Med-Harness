// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateTaskEligibility } from './index.mjs';

function task(taskId, patients, classes) {
  return { taskId, patients, classes };
}

test('positive', () => {
  const low = evaluateTaskEligibility(task('pos-low', 39, ['A', 'B']));
  assert.equal(low.skip, true);
  assert.equal(low.reason, 'patients_below_40');
  const single = evaluateTaskEligibility(task('pos-single', 150, ['only']));
  assert.equal(single.skip, true);
  assert.equal(single.reason, 'single_class');
});

test('negative', () => {
  const ok = evaluateTaskEligibility(task('neg-ok', 40, ['A', 'B']));
  assert.equal(ok.skip, false);
  assert.equal(ok.reason, null);
  const larger = evaluateTaskEligibility(task('neg-larger', 250, ['X', 'Y', 'Z']));
  assert.equal(larger.skip, false);
  assert.equal(larger.reason, null);
});

test('boundaries', () => {
  assert.equal(evaluateTaskEligibility(task('p40', 40, ['A', 'B'])).skip, false);
  assert.equal(evaluateTaskEligibility(task('p39', 39, ['A', 'B'])).skip, true);
  assert.equal(evaluateTaskEligibility(task('p40-single', 40, ['only'])).skip, true);
  assert.equal(evaluateTaskEligibility(task('p39-single', 39, ['only'])).reason, 'patients_below_40+single_class');
  assert.equal(evaluateTaskEligibility(task('dupes', 50, ['A', 'A'])).reason, 'single_class');
  assert.equal(evaluateTaskEligibility(task('zero', 0, ['A', 'B'])).skip, true);
  assert.equal(evaluateTaskEligibility(task('num-class', 50, [1, 2])).skip, false);
});

test('invalid-metadata', () => {
  assert.throws(() => evaluateTaskEligibility(null));
  assert.throws(() => evaluateTaskEligibility({ patients: 10, classes: ['A', 'B'] }));
  assert.throws(() => evaluateTaskEligibility(task('bad-n', 10.5, ['A', 'B'])));
  assert.throws(() => evaluateTaskEligibility(task('neg-n', -1, ['A', 'B'])));
  assert.throws(() => evaluateTaskEligibility(task('empty', 10, [])));
  assert.throws(() => evaluateTaskEligibility(task('bad-class', 10, ['A', ' '])));
  assert.throws(() => evaluateTaskEligibility(task('not-array', 10, 'A')));
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect.get('medTaskEligibilityGate');
  assert.ok(gate && typeof gate.configure === 'function' && typeof gate.getDecision === 'function', 'gate service must be available');
  const prior = gate.getState();
  const rid = globalThis.crypto.randomUUID();
  const probeName = 'med-gate-probe-' + rid;
  let executed = 0;
  const disposeProbe = ctx.tools.register({
    name: probeName,
    description: 'Runtime probe for med task eligibility skip gate.',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string' },
        medTaskEligibility: { type: 'object' }
      },
      required: ['tag']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executed = executed + 1;
      return { executed: true, tag: args.tag };
    }
  });
  const releaseProbe = () => {
    if (typeof disposeProbe === 'function') {
      disposeProbe();
      return;
    }
    if (disposeProbe && typeof disposeProbe.dispose === 'function') {
      disposeProbe.dispose();
    }
  };
  async function call(id, args) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: probeName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(entry => entry.callId === id);
    assert.ok(hit, 'tool call result must exist for ' + id);
    return hit.result;
  }
  try {
    gate.configure({ enabled: true, targetToolNames: [probeName] });

    const allowTaskId = 'rc-allow-' + rid;
    let before = executed;
    const allowItem = await call('allow-' + rid, { tag: 'allow', medTaskEligibility: task(allowTaskId, 40, ['A', 'B']) });
    assert.equal(allowItem.isError, false, allowItem.error?.message ?? 'allowed call must succeed');
    assert.equal(executed, before + 1, 'allowed call must execute the target tool');
    assert.equal(allowItem.value.executed, true);
    const allowDecision = gate.getDecision(allowTaskId);
    assert.ok(allowDecision, 'allowed decision must be recorded');
    assert.equal(allowDecision.skip, false);
    assert.equal(allowDecision.reason, null);

    const lowTaskId = 'rc-low-' + rid;
    before = executed;
    const lowItem = await call('low-' + rid, { tag: 'low', medTaskEligibility: task(lowTaskId, 39, ['A', 'B']) });
    assert.equal(executed, before, 'skipped low call must not run target tool');
    const lowDecision = gate.getDecision(lowTaskId);
    assert.ok(lowDecision, 'skipped decision must be recorded');
    assert.equal(lowDecision.skip, true);
    assert.equal(lowDecision.reason, 'patients_below_40');
    const lowVisible = lowItem.isError === true || String(lowItem.error?.message ?? '').includes('medTaskEligibilityGate') || JSON.stringify(lowItem.value ?? null).includes('medTaskEligibilityGate');
    assert.ok(lowVisible, 'low call must be intercepted or carry gate refusal');

    const singleTaskId = 'rc-single-' + rid;
    before = executed;
    const singleItem = await call('single-' + rid, { tag: 'single', medTaskEligibility: task(singleTaskId, 200, ['only']) });
    assert.equal(executed, before, 'skipped single-class call must not run target tool');
    const singleDecision = gate.getDecision(singleTaskId);
    assert.ok(singleDecision, 'single-class decision must be recorded');
    assert.equal(singleDecision.skip, true);
    assert.equal(singleDecision.reason, 'single_class');
    const singleVisible = singleItem.isError === true || String(singleItem.error?.message ?? '').includes('medTaskEligibilityGate') || JSON.stringify(singleItem.value ?? null).includes('medTaskEligibilityGate');
    assert.ok(singleVisible, 'single-class call must be intercepted or carry gate refusal');

    gate.configure({ enabled: false });
    const offTaskId = 'rc-off-' + rid;
    before = executed;
    const offItem = await call('off-' + rid, { tag: 'off', medTaskEligibility: task(offTaskId, 10, ['only']) });
    assert.equal(offItem.isError, false, offItem.error?.message ?? 'disabled gate must allow');
    assert.equal(executed, before + 1, 'disabled gate must pass through to target tool');
    assert.equal(offItem.value.executed, true);
  } finally {
    try {
      gate.configure(prior);
    } catch (_ignored) {}
    releaseProbe();
  }
}
