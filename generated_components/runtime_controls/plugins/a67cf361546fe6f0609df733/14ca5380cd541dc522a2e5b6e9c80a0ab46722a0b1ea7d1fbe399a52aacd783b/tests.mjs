// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReview, completeReFormat, gateDecision, processReview } from './index.mjs';

test('positive', async () => {
  const states = [];
  const calls = [];
  let release = null;
  const formatGate = new Promise((resolve) => {
    release = resolve;
  });
  const candidate = 'formatted:v1:summary-ok';
  const pendingRun = processReview(null, {
    candidateOutput: candidate,
    reviewAction: 'MODIFIED',
    verificationMode: 'Advisory',
    verificationState: 'MODIFIED'
  }, {
    reFormat: (value) => {
      calls.push(value);
      return formatGate;
    },
    onState: (state) => {
      states.push(state);
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0], candidate);
  assert.equal(states.length, 1);
  assert.equal(states[0].status, 'reformat-required');
  assert.equal(states[0].finalOutput, null);
  const pendingGate = gateDecision(states[0], candidate);
  assert.equal(pendingGate.allowed, false);
  assert.equal(pendingGate.output, null);
  release({ ok: true, output: 'reformatted:v2:summary-ok' });
  const result = await pendingRun;
  assert.equal(result.ok, true);
  assert.equal(result.finalizationAllowed, true);
  assert.equal(result.reFormatted, true);
  assert.equal(result.actionTaken, 're-format');
  assert.equal(states.length, 2);
  assert.equal(states[1].status, 'ready');
  assert.equal(states[1].finalOutput, 'reformatted:v2:summary-ok');
  assert.equal(states[1].reFormatCount, 1);
  assert.equal(states[1].verificationMode, 'Advisory');
  assert.equal(states[1].reviewAction, 'MODIFIED');
  const finalGate = gateDecision(result.state, candidate);
  assert.equal(finalGate.allowed, true);
  assert.equal(finalGate.output, 'reformatted:v2:summary-ok');
  assert.equal(finalGate.reFormatted, true);
});

test('negative', async () => {
  const states = [];
  const calls = [];
  const candidate = 'formatted:v1:summary-ok';
  const result = await processReview(null, {
    candidateOutput: candidate,
    reviewAction: 'UNMODIFIED',
    verificationMode: 'Advisory',
    verificationState: 'NOCHANGE'
  }, {
    reFormat: (value) => {
      calls.push(value);
      return { ok: true, output: 'must-not-be-used' };
    },
    onState: (state) => {
      states.push(state);
    }
  });
  assert.equal(calls.length, 0);
  assert.equal(result.ok, true);
  assert.equal(result.finalizationAllowed, true);
  assert.equal(result.reFormatted, false);
  assert.equal(result.actionTaken, 'pass-through');
  assert.equal(result.state.status, 'confirmed');
  assert.equal(result.state.finalOutput, candidate);
  assert.equal(result.state.reFormatCount, 0);
  assert.equal(states.length, 1);
  assert.equal(states[0].status, 'confirmed');
  const gate = gateDecision(result.state, candidate);
  assert.equal(gate.allowed, true);
  assert.equal(gate.output, candidate);
  assert.equal(gate.reFormatted, false);
});

test('boundary', async () => {
  const noCapability = await processReview(null, {
    candidateOutput: 'candidate',
    reviewAction: 'MODIFIED',
    verificationMode: 'Mandatory'
  });
  assert.equal(noCapability.ok, true);
  assert.equal(noCapability.finalizationAllowed, false);
  assert.equal(noCapability.state.status, 'deferred');
  assert.equal(noCapability.state.finalOutput, null);
  assert.equal(noCapability.state.reFormatCount, 0);
  const blockedGate = gateDecision(noCapability.state, 'candidate');
  assert.equal(blockedGate.allowed, false);
  assert.equal(blockedGate.output, null);

  const failed = await processReview(null, {
    candidateOutput: 'candidate',
    reviewAction: 'MODIFIED',
    verificationMode: 'Auto'
  }, {
    reFormat: async () => ({ ok: false, reason: 'format-failed' })
  });
  assert.equal(failed.state.status, 'deferred');
  assert.equal(failed.state.reason, 'format-failed');
  assert.equal(failed.state.finalOutput, null);
  assert.equal(failed.finalizationAllowed, false);

  const selected = await processReview(null, {
    candidateOutput: 'original',
    modifiedOutput: 'edited',
    reviewAction: 'MODIFIED',
    verificationMode: 'Auto'
  }, {
    reFormat: async (value) => ({ ok: true, output: 'R:' + value })
  });
  assert.equal(selected.state.finalOutput, 'R:edited');

  const noReview = gateDecision(null, 'raw');
  assert.equal(noReview.allowed, true);
  assert.equal(noReview.output, 'raw');

  const completed = completeReFormat({
    status: 'reformat-required',
    reFormatCount: 0,
    candidateOutput: 'candidate',
    reviewAction: 'MODIFIED',
    verificationMode: 'Auto',
    verificationState: null
  }, { ok: false, reason: 'x' });
  assert.equal(completed.status, 'deferred');
  assert.equal(completed.finalOutput, null);
  assert.equal(completed.reFormatCount, 0);
});

test('input-validation', async () => {
  const missingAction = normalizeReview({ candidateOutput: 'x', verificationMode: 'Advisory' });
  assert.equal(missingAction.ok, false);
  assert.equal(missingAction.reason, 'missing-review-action');
  const badJson = normalizeReview('{bad');
  assert.equal(badJson.ok, false);
  assert.equal(badJson.reason, 'invalid-json');
  const fromJson = normalizeReview('{"candidateOutput":"x","reviewAction":"MODIFIED","verificationMode":"Auto"}');
  assert.equal(fromJson.ok, true);
  assert.equal(fromJson.review.reviewAction, 'MODIFIED');
  let stateUpdates = 0;
  let formatCalls = 0;
  const invalid = await processReview(null, {
    candidateOutput: 'x',
    verificationMode: 'Advisory'
  }, {
    reFormat: async () => {
      formatCalls += 1;
      return { ok: true, output: 'y' };
    },
    onState: () => {
      stateUpdates += 1;
    }
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'missing-review-action');
  assert.equal(stateUpdates, 0);
  assert.equal(formatCalls, 0);
});

export async function runtimeCheck(ctx, assert) {
  const callTool = async (toolName, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const scopePositive = 'runtime-pos-' + globalThis.crypto.randomUUID();
  const scopeNegative = 'runtime-neg-' + globalThis.crypto.randomUUID();
  const candidate = 'candidate-' + globalThis.crypto.randomUUID();

  const before = await callTool('medEvalFeedbackFinalize', {
    sessionId: scopePositive,
    candidateOutput: candidate
  });
  assert.equal(before.allowed, true);
  assert.equal(before.output, candidate);
  assert.equal(before.reFormatted, false);

  const positive = await callTool('medEvalFeedbackReview', {
    sessionId: scopePositive,
    candidateOutput: candidate,
    reviewAction: 'MODIFIED',
    verificationMode: 'Advisory',
    verificationState: 'MODIFIED'
  });
  assert.equal(positive.ok, true);
  assert.equal(positive.state.reviewAction, 'MODIFIED');
  assert.equal(positive.state.verificationMode, 'Advisory');
  const after = await callTool('medEvalFeedbackFinalize', {
    sessionId: scopePositive,
    candidateOutput: candidate
  });
  if (positive.state.status === 'ready') {
    assert.equal(positive.finalizationAllowed, true);
    assert.equal(positive.reFormatted, true);
    assert.equal(positive.state.reFormatCount, 1);
    assert.equal(after.allowed, true);
    assert.equal(after.reFormatted, true);
    assert.equal(after.output, positive.state.finalOutput);
    assert.ok(after.output !== null && after.output !== undefined);
  } else {
    assert.equal(positive.state.status, 'deferred');
    assert.equal(positive.finalizationAllowed, false);
    assert.equal(positive.reFormatted, false);
    assert.equal(positive.state.finalOutput, null);
    assert.equal(after.allowed, false);
    assert.equal(after.output, null);
    assert.equal(typeof after.reason, 'string');
  }
  assert.ok(after.allowed !== before.allowed || after.reFormatted === true || after.output !== candidate);

  const negative = await callTool('medEvalFeedbackReview', {
    sessionId: scopeNegative,
    candidateOutput: candidate,
    reviewAction: 'UNMODIFIED',
    verificationMode: 'Advisory',
    verificationState: 'NOCHANGE'
  });
  assert.equal(negative.ok, true);
  assert.equal(negative.actionTaken, 'pass-through');
  assert.equal(negative.finalizationAllowed, true);
  assert.equal(negative.reFormatted, false);
  assert.equal(negative.state.status, 'confirmed');
  assert.equal(negative.state.finalOutput, candidate);
  const negativeGate = await callTool('medEvalFeedbackFinalize', {
    sessionId: scopeNegative,
    candidateOutput: candidate
  });
  assert.equal(negativeGate.allowed, true);
  assert.equal(negativeGate.output, candidate);
  assert.equal(negativeGate.reFormatted, false);
}
