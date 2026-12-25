// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, resolveMaxSteps, parseMetrics, planRevisionEnd } from './index.mjs';

test('positive', () => {
  assert.equal(name, 'bounded-refinement-loop');
  const metrics1 = { auroc: 0.71, coverage: 0.42 };
  const checked = parseMetrics(metrics1);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.metrics, metrics1);
  const first = planRevisionEnd({ steps: 0, maxSteps: 2, metrics: checked.metrics });
  assert.equal(first.enabled, true);
  assert.equal(first.action, 'feedback');
  assert.equal(first.steps, 1);
  assert.equal(first.done, false);
  assert.deepEqual(first.metrics, metrics1);
  const metrics2 = { auroc: 0.84, coverage: 0.55 };
  const second = planRevisionEnd({ steps: first.steps, maxSteps: 2, metrics: metrics2 });
  assert.equal(second.action, 'stop');
  assert.equal(second.done, true);
  assert.equal(second.steps, 2);
  assert.deepEqual(second.finalMetrics, metrics2);
});

test('negative', () => {
  const metrics = { auroc: 0.71, coverage: 0.42 };
  const disabled = planRevisionEnd({ steps: 0, maxSteps: undefined, metrics });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.action, 'disabled');
  assert.equal(disabled.steps, 0);
  assert.equal(disabled.metrics, undefined);
  assert.equal(disabled.finalMetrics, undefined);
  const noFeedback = planRevisionEnd({ steps: 0, maxSteps: 2, metrics: { patient_1: 0.7 } });
  assert.equal(noFeedback.enabled, true);
  assert.equal(noFeedback.action, 'noop');
  assert.equal(noFeedback.steps, 0);
});

test('maxSteps runtime configuration boundary', () => {
  assert.equal(resolveMaxSteps(1), 1);
  assert.equal(resolveMaxSteps(3), 3);
  assert.equal(resolveMaxSteps(0), null);
  assert.equal(resolveMaxSteps(-2), null);
  assert.equal(resolveMaxSteps(1.5), null);
  assert.equal(resolveMaxSteps('2'), null);
  assert.equal(resolveMaxSteps(undefined), null);
  const stopAtOne = planRevisionEnd({ steps: 0, maxSteps: 1, metrics: { auroc: 0.6 } });
  assert.equal(stopAtOne.action, 'stop');
  assert.equal(stopAtOne.steps, 1);
  assert.equal(stopAtOne.done, true);
});

test('metrics boundary rejects non-aggregate and record-like inputs', () => {
  const badInputs = [
    undefined,
    null,
    [],
    ['auroc'],
    {},
    { auroc: '0.5' },
    { auroc: null },
    { auroc: NaN },
    { auroc: 1 / 0 },
    { nested: { auroc: 0.5 } },
    { patient_1: 0.5 },
    { recordId: 7 }
  ];
  for (const bad of badInputs) {
    assert.equal(parseMetrics(bad).ok, false);
  }
  const accepted = parseMetrics({ AUROC: 0.7, "Youden's J": 0.3, Jaccard: 0.1, Coverage: 0.5, utility: 1.2, u: 1.2 });
  assert.equal(accepted.ok, true);
});

test('invalid steps are rejected', () => {
  let threw = false;
  try {
    planRevisionEnd({ steps: -1, maxSteps: 2, metrics: { auroc: 0.5 } });
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true);
  threw = false;
  try {
    planRevisionEnd({ steps: 1.5, maxSteps: 2, metrics: { auroc: 0.5 } });
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true);
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const feedbackSid = `brl-${runId}-feedback`;
  const stopSid = `brl-${runId}-stop`;
  const disabledSid = `brl-${runId}-disabled`;

  async function callTool(toolName, toolArgs) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(toolArgs) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, `missing result for ${toolName}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  try {
    const confFeedback = await callTool('bounded-refinement-loop.configure', { sessionId: feedbackSid, maxSteps: 2 });
    assert.equal(confFeedback.ok, true);
    assert.equal(confFeedback.maxSteps, 2);
    const stored = await callTool('bounded-refinement-loop.metrics', { sessionId: feedbackSid, metrics: { auroc: 0.71, coverage: 0.42 } });
    assert.equal(stored.accepted, true);
    const feedbackStep = await callTool('bounded-refinement-loop.revision-end', { sessionId: feedbackSid });
    assert.equal(feedbackStep.ok, true);
    assert.equal(feedbackStep.action, 'feedback');
    assert.equal(feedbackStep.steps, 1);
    assert.equal(feedbackStep.done, false);
    assert.equal(feedbackStep.feedback.metrics.auroc, 0.71);
    assert.equal(feedbackStep.feedback.metrics.coverage, 0.42);

    const confStop = await callTool('bounded-refinement-loop.configure', { sessionId: stopSid, maxSteps: 1 });
    assert.equal(confStop.ok, true);
    const stopMetrics = await callTool('bounded-refinement-loop.metrics', { sessionId: stopSid, metrics: { auroc: 0.82 } });
    assert.equal(stopMetrics.accepted, true);
    const stopStep = await callTool('bounded-refinement-loop.revision-end', { sessionId: stopSid });
    assert.equal(stopStep.ok, true);
    assert.equal(stopStep.action, 'stop');
    assert.equal(stopStep.steps, 1);
    assert.equal(stopStep.done, true);
    assert.equal(stopStep.finalMetrics.auroc, 0.82);
    assert.equal(stopStep.feedback, undefined);

    const disabledMetrics = await callTool('bounded-refinement-loop.metrics', { sessionId: disabledSid, metrics: { auroc: 0.6, coverage: 0.3 } });
    assert.equal(disabledMetrics.accepted, false);
    const disabledStep = await callTool('bounded-refinement-loop.revision-end', { sessionId: disabledSid });
    assert.equal(disabledStep.ok, false);
    assert.equal(disabledStep.action, 'disabled');
  } finally {
    for (const sid of [feedbackSid, stopSid, disabledSid]) {
      try {
        await callTool('bounded-refinement-loop.clear', { sessionId: sid });
      } catch (error) {
      }
    }
  }
}