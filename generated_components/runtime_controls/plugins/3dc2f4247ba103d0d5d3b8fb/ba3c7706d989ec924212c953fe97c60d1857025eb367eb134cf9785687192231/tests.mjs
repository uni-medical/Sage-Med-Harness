// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  statusServiceName,
  evaluateHardTarget,
  evaluatePreSimArgs,
  gatePreSimCall,
} from './index.mjs';

const CALL_TOOL = 'tumour-twin-forward-simulation';

function baseArgs(value, targetPct = -20, tolerancePct = 2, candidateId = 'candidate') {
  return {
    candidateId,
    controlledVariable: 'totalDose',
    candidatePlan: { totalDose: value },
    baselinePlan: { totalDose: 100 },
    hardTarget: { targetPct, tolerancePct },
  };
}

test('plugin metadata', () => {
  assert.equal(name, 'pre-sim-hard-target-gate');
  assert.equal(statusServiceName, 'preSimHardTargetGateStatus');
});

test('positive', () => {
  const decision = gatePreSimCall(CALL_TOOL, baseArgs(70, -20, 2, 'outside-target'), {});
  assert.equal(decision.intercepted, true, 'hard-target gate must intercept pre-sim call');
  assert.equal(decision.allowed, false, 'candidate outside hard target must be blocked');
  assert.ok(
    typeof decision.reason === 'string' && decision.reason.includes('硬性修改目标未满足'),
    'blocked candidate must carry hard-target reason: ' + String(decision.reason)
  );
});

test('negative', () => {
  const passed = gatePreSimCall(CALL_TOOL, baseArgs(78), {});
  assert.equal(passed.intercepted, true, 'candidate within target remains checked');
  assert.equal(passed.allowed, true, 'candidate at -22% must be allowed');
  assert.equal(passed.reason, null, 'allowed precheck should have no blocking reason');

  const untouched = gatePreSimCall('unrelated-tool', { query: 'synthetic' }, {});
  assert.equal(untouched.intercepted, false, 'unrelated tool call must not be gated');
  assert.equal(untouched.allowed, true, 'unrelated tool call remains allowed');
});

test('hard-target tolerance boundaries are inclusive', () => {
  assert.equal(evaluateHardTarget({ baselineValue: 100, candidateValue: 78, targetPct: -20, tolerancePct: 2 }).ok, true, '-22 is lower inclusive boundary');
  assert.equal(evaluateHardTarget({ baselineValue: 100, candidateValue: 82, targetPct: -20, tolerancePct: 2 }).ok, true, '-18 is upper inclusive boundary');
  assert.equal(evaluateHardTarget({ baselineValue: 100, candidateValue: 77.99, targetPct: -20, tolerancePct: 2 }).ok, false, '-22.01 must fail');
  assert.equal(evaluateHardTarget({ baselineValue: 100, candidateValue: 82.01, targetPct: -20, tolerancePct: 2 }).ok, false, '-17.99 must fail');
  assert.equal(evaluateHardTarget({ baselineValue: 100, candidateValue: 122, targetPct: 20, tolerancePct: 2 }).ok, true, '+22 is inclusive for intensification');
  assert.equal(evaluateHardTarget({ baselineValue: 100, candidateValue: 123, targetPct: 20, tolerancePct: 2 }).ok, false, '+23 must fail');
});

test('zero tolerance only accepts exact target', () => {
  assert.equal(evaluateHardTarget({ baselineValue: 200, candidateValue: 160, targetPct: -20, tolerancePct: 0 }).ok, true, 'exact -20% must pass');
  assert.equal(evaluateHardTarget({ baselineValue: 200, candidateValue: 161, targetPct: -20, tolerancePct: 0 }).ok, false, 'off-target must fail');
});

test('invalid hard-target inputs are rejected', () => {
  const zeroBase = evaluateHardTarget({ baselineValue: 0, candidateValue: 80, targetPct: -20, tolerancePct: 2 });
  assert.equal(zeroBase.ok, false);
  assert.ok(zeroBase.reason.includes('基线'), 'zero baseline reason expected');

  const stringCandidate = evaluateHardTarget({ baselineValue: 100, candidateValue: '80', targetPct: -20, tolerancePct: 2 });
  assert.equal(stringCandidate.ok, false);

  const nanTarget = evaluateHardTarget({ baselineValue: 100, candidateValue: 80, targetPct: NaN, tolerancePct: 2 });
  assert.equal(nanTarget.ok, false);

  const negativeTolerance = evaluateHardTarget({ baselineValue: 100, candidateValue: 80, targetPct: -20, tolerancePct: -1 });
  assert.equal(negativeTolerance.ok, false);
});

test('missing or malformed pre-sim payload is rejected', () => {
  const missingValue = gatePreSimCall(CALL_TOOL, {
    controlledVariable: 'totalDose',
    candidatePlan: { other: 80 },
    baselinePlan: { totalDose: 100 },
    hardTarget: { targetPct: -20, tolerancePct: 2 },
  }, {});
  assert.equal(missingValue.intercepted, true);
  assert.equal(missingValue.allowed, false);
  assert.ok(missingValue.reason.includes('受控变量'), 'missing controlled variable value reason expected');

  const namedButEmpty = gatePreSimCall(CALL_TOOL, {}, { simToolNames: [CALL_TOOL] });
  assert.equal(namedButEmpty.intercepted, true);
  assert.equal(namedButEmpty.allowed, false);
});

test('serialized arguments and direct evaluator work', () => {
  const fromString = gatePreSimCall('some-tool', JSON.stringify(baseArgs(80)), {});
  assert.equal(fromString.intercepted, true);
  assert.equal(fromString.allowed, true);

  const directPass = evaluatePreSimArgs(baseArgs(78));
  assert.equal(directPass.allowed, true);

  const directFail = evaluatePreSimArgs(baseArgs(70));
  assert.equal(directFail.allowed, false);

  const namedOther = gatePreSimCall('some-tool', baseArgs(80), { simToolNames: ['other-tool'] });
  assert.equal(namedOther.intercepted, true, 'payload envelope still triggers gate when names differ');
  assert.equal(namedOther.allowed, true);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(statusServiceName);
  assert.ok(service && typeof service.getLastPrecheck === 'function', 'precheck status service must be provided');
  const uid = globalThis.crypto.randomUUID();
  const sinkName = 'med-gate-runtime-check-' + uid;
  let sinkCalls = 0;
  const registered = await ctx.tools.register({
    name: sinkName,
    description: 'Synthetic whole-observation forward-simulation sink for runtimeCheck.',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string' },
        controlledVariable: { type: 'string' },
        candidatePlan: { type: 'object' },
        baselinePlan: { type: 'object' },
        hardTarget: { type: 'object' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      sinkCalls += 1;
      return { simulated: true, sinkName, candidateId: args?.candidateId ?? null };
    },
  });

  try {
    const rejectedArgs = {
      candidateId: 'rejected-' + uid,
      controlledVariable: 'totalDose',
      candidatePlan: { totalDose: 70 },
      baselinePlan: { totalDose: 100 },
      hardTarget: { targetPct: -20, tolerancePct: 2 },
    };
    const rejectCallId = 'gate-reject-' + uid;
    const rejectedBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: rejectCallId, name: sinkName, arguments: JSON.stringify(rejectedArgs) },
      ],
      signal: new AbortController().signal,
    });
    const rejectHit = rejectedBatch.results.find((r) => r.callId === rejectCallId);
    assert.ok(rejectHit, 'blocked tool result missing');
    const rejectedItem = rejectHit.result;
    assert.equal(rejectedItem.isError, true, 'hard-target failure must block before tool execution');
    const rejectMessage = String(rejectedItem.error?.message ?? rejectedItem.error ?? '');
    assert.ok(rejectMessage.includes('硬性修改目标'), 'block reason should mention hard target: ' + rejectMessage);
    assert.equal(sinkCalls, 0, 'blocked candidate must not reach forward simulation tool');
    const rejectedStatus = service.getLastPrecheck();
    assert.ok(rejectedStatus, 'rejected precheck status not recorded');
    assert.equal(rejectedStatus.allowed, false, 'rejected status should be false');
    assert.equal(rejectedStatus.candidateId, rejectedArgs.candidateId);

    const allowedArgs = {
      candidateId: 'allowed-' + uid,
      controlledVariable: 'totalDose',
      candidatePlan: { totalDose: 78 },
      baselinePlan: { totalDose: 100 },
      hardTarget: { targetPct: -20, tolerancePct: 2 },
    };
    const allowCallId = 'gate-allow-' + uid;
    const allowedBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: allowCallId, name: sinkName, arguments: JSON.stringify(allowedArgs) },
      ],
      signal: new AbortController().signal,
    });
    const allowHit = allowedBatch.results.find((r) => r.callId === allowCallId);
    assert.ok(allowHit, 'allowed tool result missing');
    const allowedItem = allowHit.result;
    assert.equal(allowedItem.isError, false, allowedItem.error?.message);
    assert.equal(allowedItem.value?.simulated, true, 'allowed candidate must reach forward simulation tool');
    assert.equal(sinkCalls, 1, 'allowed candidate should execute sink once');
    const allowedStatus = service.getLastPrecheck();
    assert.ok(allowedStatus, 'allowed precheck status not recorded');
    assert.equal(allowedStatus.allowed, true, 'allowed status should be true');
    assert.equal(allowedStatus.candidateId, allowedArgs.candidateId);

    const plainCallId = 'gate-plain-' + uid;
    const plainBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: plainCallId, name: sinkName, arguments: JSON.stringify({}) },
      ],
      signal: new AbortController().signal,
    });
    const plainHit = plainBatch.results.find((r) => r.callId === plainCallId);
    assert.ok(plainHit, 'plain tool result missing');
    const plainItem = plainHit.result;
    assert.equal(plainItem.isError, false, plainItem.error?.message);
    assert.equal(plainItem.value?.simulated, true, 'ungated tool call must pass through');
    assert.equal(sinkCalls, 2, 'ungated tool call should execute sink');
  } finally {
    try {
      if (typeof registered === 'function') {
        registered();
      } else if (registered && typeof registered.dispose === 'function') {
        registered.dispose();
      }
    } catch (_error) {}
  }
}
