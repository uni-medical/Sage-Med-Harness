// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanState, replan, normalizePlan, parseJsonish } from './index.mjs';

const hasKey = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const makePlan = () => [
  { stepId: 's1', tool: 'collect-tool', args: { seed: 1 } },
  { stepId: 's2', tool: 'next-tool', args: { fixed: 'yes' } }
];

test('positive', () => {
  const initial = createPlanState(makePlan(), { scopeId: 'positive-scope' });
  const updated = replan(initial, {
    kind: 'tool-result',
    stepId: 's1',
    output: 'transfer-note',
    parameterName: 'priorNote',
    additionalSteps: [
      { stepId: 's3', tool: 'extra-tool-one', args: {} },
      { stepId: 's4', tool: 'extra-tool-two', args: {} }
    ]
  }, {}, {});
  assert.equal(updated.status, 'running');
  assert.equal(updated.completed.length, 1);
  assert.equal(updated.completed[0], 's1');
  assert.equal(updated.plan.length, 3);
  assert.equal(updated.plan[0].stepId, 's2');
  assert.equal(updated.plan[1].stepId, 's3');
  assert.equal(updated.plan[2].stepId, 's4');
  assert.equal(updated.nextCall.tool, 'next-tool');
  assert.equal(updated.nextCall.arguments.priorNote, 'transfer-note');
  assert.equal(updated.nextCall.arguments.fixed, 'yes');
  assert.equal(updated.pendingOutput, null);
});

test('negative', () => {
  const initial = createPlanState(makePlan(), { scopeId: 'negative-scope' });
  assert.equal(initial.status, 'running');
  assert.equal(initial.plan.length, 2);
  assert.equal(initial.completed.length, 0);
  assert.equal(initial.nextCall.tool, 'collect-tool');
  assert.equal(initial.userRequest, null);
  assert.equal(hasKey(initial.nextCall.arguments, 'priorNote'), false);
});

test('pauses when llm requests user information', () => {
  const initial = createPlanState(makePlan(), { scopeId: 'pause-scope' });
  const updated = replan(initial, {
    kind: 'tool-result',
    stepId: 's1',
    output: 'partial',
    parameterName: 'priorNote'
  }, { needUserInfo: true, question: '请补充下一个工具所需的参数' }, {});
  assert.equal(updated.status, 'paused');
  assert.equal(updated.nextCall, null);
  assert.equal(updated.userRequest.type, 'user-info-request');
  assert.equal(updated.userRequest.question, '请补充下一个工具所需的参数');
  assert.equal(updated.plan.length, 1);
  assert.equal(updated.plan[0].stepId, 's2');
  const stillPaused = replan(updated, {
    kind: 'tool-result',
    stepId: 's2',
    output: 'later',
    parameterName: 'laterNote'
  }, {}, {});
  assert.equal(stillPaused.status, 'paused');
  assert.equal(stillPaused.nextCall, null);
});

test('tool return without parameter metadata does not alter next call args', () => {
  const initial = createPlanState(makePlan(), { scopeId: 'no-param-scope' });
  const updated = replan(initial, {
    kind: 'tool-result',
    stepId: 's1',
    output: 'plain-note'
  }, {}, {});
  assert.equal(updated.status, 'running');
  assert.equal(updated.plan.length, 1);
  assert.equal(updated.nextCall.tool, 'next-tool');
  assert.equal(hasKey(updated.nextCall.arguments, 'priorNote'), false);
  assert.equal(updated.pendingOutput.value, 'plain-note');
});

test('rebuilt plan replaces remaining steps', () => {
  const initial = createPlanState(makePlan(), { scopeId: 'rebuild-scope' });
  const updated = replan(initial, {
    kind: 'tool-result',
    stepId: 's1',
    output: 'done'
  }, {
    rebuiltPlan: [{ stepId: 'r1', tool: 'rebuild-tool', args: { from: 'llm' } }]
  }, {});
  assert.equal(updated.plan.length, 1);
  assert.equal(updated.plan[0].stepId, 'r1');
  assert.equal(updated.nextCall.tool, 'rebuild-tool');
  assert.equal(updated.nextCall.arguments.from, 'llm');
  assert.equal(updated.completed.length, 1);
});

test('rebuilt flag without plan goes back to plan generation', () => {
  const initial = createPlanState(makePlan(), { scopeId: 'planning-scope' });
  const updated = replan(initial, {
    kind: 'tool-result',
    stepId: 's1',
    output: 'done'
  }, { rebuild: true }, {});
  assert.equal(updated.status, 'planning');
  assert.equal(updated.nextCall, null);
  assert.equal(updated.plan.length, 1);
});

test('planned steps exhaustion returns to plan generation', () => {
  const initial = createPlanState([{ stepId: 'only', tool: 'last-tool', args: {} }], { scopeId: 'empty-scope' });
  const updated = replan(initial, {
    kind: 'tool-result',
    stepId: 'only',
    output: 'done'
  }, {}, {});
  assert.equal(updated.status, 'planning');
  assert.equal(updated.nextCall, null);
  assert.equal(updated.plan.length, 0);
});

test('host exit signal clears next call', () => {
  const initial = createPlanState(makePlan(), { scopeId: 'exit-scope' });
  const updated = replan(initial, { kind: 'loop-exit' }, {}, {});
  assert.equal(updated.status, 'exited');
  assert.equal(updated.nextCall, null);
  assert.equal(updated.plan.length, 2);
});

test('plan normalization and invalid input boundaries', () => {
  const normalized = normalizePlan(['single-tool']);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].stepId, 'step-1');
  assert.equal(normalized[0].tool, 'single-tool');
  let planFailed = false;
  try {
    normalizePlan('not-an-array');
  } catch (error) {
    planFailed = true;
  }
  assert.equal(planFailed, true);
  let jsonFailed = false;
  try {
    parseJsonish('{bad-json', 'plan');
  } catch (error) {
    jsonFailed = true;
  }
  assert.equal(jsonFailed, true);
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();
  const scopeTool = 'orchestration-probe-tool-' + suffix;
  const scopeService = 'orchestration-probe-service-' + suffix;
  const scopeNeg = 'orchestration-probe-neg-' + suffix;
  const service = ctx.reflect.get('medOrchestration');
  assert.ok(service, 'medOrchestration service must be provided');
  try {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'med_orchestration_step',
        arguments: JSON.stringify({
          scopeId: scopeTool,
          executeNext: false,
          plan: [
            { stepId: 'p1', tool: 'probe-a', args: {} },
            { stepId: 'p2', tool: 'probe-b', args: { keep: 1 } }
          ],
          toolResult: {
            kind: 'tool-result',
            stepId: 'p1',
            output: 'probe-note',
            parameterName: 'priorOutput',
            additionalSteps: [{ stepId: 'p3', tool: 'probe-c', args: {} }]
          }
        })
      }],
      signal: new AbortController().signal
    });
    const results = Array.isArray(batch.results) ? batch.results : [];
    const hit = results.find((entry) => entry.callId === callId);
    assert.ok(hit && hit.result, 'tool batch must include the step call result');
    assert.equal(hit.result.isError, false, hit.result.error && hit.result.error.message ? hit.result.error.message : 'step tool must succeed');
    const value = hit.result.value;
    assert.equal(value.status, 'running');
    assert.equal(value.completed.length, 1);
    assert.equal(value.completed[0], 'p1');
    assert.equal(value.nextCall.tool, 'probe-b');
    assert.equal(value.nextCall.arguments.priorOutput, 'probe-note');
    assert.equal(value.nextCall.arguments.keep, 1);
    assert.equal(value.plan.length, 2);
    assert.equal(value.plan[1].stepId, 'p3');
    assert.equal(value.pendingOutput, null);
    assert.equal(value.trigger, null);

    const negCallId = globalThis.crypto.randomUUID();
    const negBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: negCallId,
        name: 'med_orchestration_step',
        arguments: JSON.stringify({
          scopeId: scopeNeg,
          executeNext: false,
          plan: [
            { stepId: 'n1', tool: 'probe-a', args: {} },
            { stepId: 'n2', tool: 'probe-b', args: { keep: 1 } }
          ],
          toolResult: { kind: 'tool-result', stepId: 'n1', output: 'probe-note' }
        })
      }],
      signal: new AbortController().signal
    });
    const negResults = Array.isArray(negBatch.results) ? negBatch.results : [];
    const negHit = negResults.find((entry) => entry.callId === negCallId);
    assert.ok(negHit && negHit.result, 'negative batch must include result');
    assert.equal(negHit.result.isError, false, negHit.result.error && negHit.result.error.message ? negHit.result.error.message : 'negative step tool must succeed');
    const negValue = negHit.result.value;
    assert.equal(negValue.status, 'running');
    assert.equal(negValue.nextCall.tool, 'probe-b');
    assert.equal(hasKey(negValue.nextCall.arguments, 'priorOutput'), false);
    assert.equal(negValue.plan.length, 1);

    service.registerPlan(scopeService, [
      { stepId: 's1', tool: 'probe-a', args: {} },
      { stepId: 's2', tool: 'probe-b', args: {} }
    ]);
    const paused = service.processStep(scopeService, {
      kind: 'tool-result',
      stepId: 's1',
      output: 'probe-part'
    }, { needUserInfo: true, question: '请补充一个通用参数' });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.nextCall, null);
    assert.equal(paused.userRequest.question, '请补充一个通用参数');
    const stillPaused = service.processStep(scopeService, {
      kind: 'tool-result',
      stepId: 's2',
      output: 'probe-later',
      parameterName: 'laterNote'
    }, {});
    assert.equal(stillPaused.status, 'paused');
    assert.equal(stillPaused.nextCall, null);
  } finally {
    if (service && typeof service.clear === 'function') {
      service.clear(scopeTool);
      service.clear(scopeService);
      service.clear(scopeNeg);
    }
  }
}
