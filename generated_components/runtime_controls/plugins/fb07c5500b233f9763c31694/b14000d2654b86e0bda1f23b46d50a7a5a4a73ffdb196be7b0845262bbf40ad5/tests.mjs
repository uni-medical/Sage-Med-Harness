// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseValidationResult,
  buildPreviousUserErrorsPrompt,
  evaluateValidationResult
} from './index.mjs';

const NL = String.fromCharCode(10);
const SUBMIT_TOOL = 'simulation-validator-rerun-submit';
const CTX_TOOL = 'simulation-validator-rerun-ctx';

test('positive', () => {
  const explanation = 'The simulated user asked for disallowed information before the agent mentioned it.';
  const first = evaluateValidationResult([], {
    verdict: 'user error',
    errorExplanation: explanation,
    taskResult: 'achieved'
  });
  assert.equal(first.invalid, true, 'user error must mark the trace invalid');
  assert.equal(first.rerunRequired, true, 'user error must require a rerun');
  assert.equal(first.evaluationAllowed, false, 'invalid trace must not enter rule evaluation');
  assert.deepEqual(first.updatedErrors, [explanation]);
  assert.equal(first.promptContext, ['Previous user mistakes:', `- ${explanation}`].join(NL));

  const secondExplanation = 'The simulated user ended the conversation without double-checking.';
  const second = evaluateValidationResult(first.updatedErrors, {
    verdict: 'user error',
    errorExplanation: secondExplanation
  });
  assert.equal(second.invalid, true);
  assert.equal(second.rerunRequired, true);
  assert.equal(second.evaluationAllowed, false);
  assert.deepEqual(second.updatedErrors, [explanation, secondExplanation]);
  assert.ok(second.promptContext.includes(explanation));
  assert.ok(second.promptContext.includes(secondExplanation));
  assert.equal(second.promptContext.split(NL)[0], 'Previous user mistakes:');
});

test('negative', () => {
  const prior = ['Earlier user mistake from a previous rerun'];
  const snapshot = prior.slice();
  const result = evaluateValidationResult(prior, {
    verdict: 'no error',
    taskResult: 'failed'
  });
  assert.equal(result.invalid, false, 'no error must not mark invalid');
  assert.equal(result.rerunRequired, false, 'no error must not trigger rerun');
  assert.equal(result.evaluationAllowed, true, 'no error allows rule evaluation');
  assert.deepEqual(result.updatedErrors, snapshot, 'existing error memory must be unchanged');
  assert.deepEqual(prior, snapshot, 'caller array must not be mutated');
  assert.equal(result.promptContext, '');
});

test('parseValidationResult accepts serialized JSON and rejects malformed input', () => {
  const parsed = parseValidationResult(JSON.stringify({ verdict: 'no error' }));
  assert.equal(parsed.verdict, 'no error');
  assert.equal(parsed.errorExplanation, '');
  assert.throws(() => parseValidationResult({ verdict: 'user error' }), Error, 'explanation required');
  assert.throws(() => parseValidationResult({ verdict: 'other', errorExplanation: 'x' }), Error, 'unknown verdict');
  assert.throws(() => parseValidationResult('not json'), Error, 'invalid JSON');
});

test('buildPreviousUserErrorsPrompt preserves order and handles empty input', () => {
  assert.equal(buildPreviousUserErrorsPrompt([]), '');
  assert.equal(
    buildPreviousUserErrorsPrompt(['first', 'second']),
    ['Previous user mistakes:', '- first', '- second'].join(NL)
  );
  assert.throws(() => buildPreviousUserErrorsPrompt('not-an-array'), Error, 'array required');
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();
  const sessionId = `simulation-validator-rerun-probe-${suffix}`;
  const explanation = `probe user error ${suffix}`;
  let disposer = null;
  try {
    const created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'ctx.agents.create must return an agent');
    disposer = typeof created.dispose === 'function' ? () => created.dispose() : null;

    const initialQueryId = `q0-${suffix}`;
    const initialBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: initialQueryId,
        name: CTX_TOOL,
        arguments: JSON.stringify({ sessionId })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const initialHit = initialBatch.results.find((entry) => entry.callId === initialQueryId);
    assert.ok(initialHit, 'initial context query result must exist');
    assert.equal(initialHit.result.isError, false, initialHit.result.error?.message);
    assert.deepEqual(initialHit.result.value.previousUserErrors, []);

    const submitId = `p-${suffix}`;
    const submitBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: submitId,
        name: SUBMIT_TOOL,
        arguments: JSON.stringify({
          sessionId,
          trace: `User: synthetic probe question ${suffix}`,
          validationResult: { verdict: 'user error', errorExplanation: explanation }
        })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const submitHit = submitBatch.results.find((entry) => entry.callId === submitId);
    assert.ok(submitHit, 'positive submit result must exist');
    const positive = submitHit.result;
    assert.equal(positive.isError, false, positive.error?.message);
    assert.equal(positive.value.invalid, true);
    assert.equal(positive.value.evaluationAllowed, false);
    assert.equal(positive.value.rerunTriggered, true, positive.value.rerunReason ?? '');
    assert.equal(typeof positive.value.followupId, 'string');
    assert.deepEqual(positive.value.updatedErrors, [explanation]);
    assert.equal(positive.value.promptContext, ['Previous user mistakes:', `- ${explanation}`].join(NL));

    const contextId = `c-${suffix}`;
    const contextBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: contextId,
        name: CTX_TOOL,
        arguments: JSON.stringify({ sessionId })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const contextHit = contextBatch.results.find((entry) => entry.callId === contextId);
    assert.ok(contextHit, 'context query result must exist');
    assert.equal(contextHit.result.isError, false, contextHit.result.error?.message);
    assert.deepEqual(contextHit.result.value.previousUserErrors, [explanation]);
    assert.equal(contextHit.result.value.verifierPromptContext, ['Previous user mistakes:', `- ${explanation}`].join(NL));
    assert.equal(contextHit.result.value.reflectionPromptContext, ['Previous user mistakes:', `- ${explanation}`].join(NL));

    const noErrorId = `n-${suffix}`;
    const noErrorBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: noErrorId,
        name: SUBMIT_TOOL,
        arguments: JSON.stringify({
          sessionId,
          trace: `User: synthetic probe question ${suffix}`,
          validationResult: { verdict: 'no error' }
        })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const noErrorHit = noErrorBatch.results.find((entry) => entry.callId === noErrorId);
    assert.ok(noErrorHit, 'negative submit result must exist');
    const negative = noErrorHit.result;
    assert.equal(negative.isError, false, negative.error?.message);
    assert.equal(negative.value.invalid, false);
    assert.equal(negative.value.rerunTriggered, false);
    assert.equal(negative.value.evaluationAllowed, true);
    assert.deepEqual(negative.value.updatedErrors, [explanation]);
    assert.equal(negative.value.promptContext, '');
  } finally {
    if (disposer) {
      try {
        await disposer();
      } catch (_err) {}
    }
  }
}
