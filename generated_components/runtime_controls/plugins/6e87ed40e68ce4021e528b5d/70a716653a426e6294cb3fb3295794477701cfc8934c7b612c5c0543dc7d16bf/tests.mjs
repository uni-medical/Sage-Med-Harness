// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  MISSNG_LABEL_CATEGORY,
  configToRule,
  decideAcceptance,
  parseReviewPayload,
  createReviewState,
  processReviewEvent,
  readGate
} from './index.mjs';

test('positive', () => {
  const result = decideAcceptance({
    rule: configToRule(true),
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'critic', decision: 'reject' }
  });
  assert.equal(result.decision, 'accept');
  assert.equal(result.autoAccepted, true);
  assert.equal(result.suppressRevisionRequest, true);
  assert.equal(result.revisionRequested, false);
});

test('negative', () => {
  const unconfigured = decideAcceptance({
    rule: configToRule(undefined),
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'critic', decision: 'reject' }
  });
  assert.equal(unconfigured.decision, 'reject');
  assert.equal(unconfigured.autoAccepted, false);
  assert.equal(unconfigured.suppressRevisionRequest, false);
  assert.equal(unconfigured.revisionRequested, true);

  const disabled = decideAcceptance({
    rule: configToRule(false),
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'critic', decision: 'reject' }
  });
  assert.equal(disabled.decision, 'reject');
  assert.equal(disabled.autoAccepted, false);
  assert.equal(disabled.suppressRevisionRequest, false);
  assert.equal(disabled.revisionRequested, true);
});

test('boundary category mismatch preserves Critic rejection', () => {
  const result = decideAcceptance({
    rule: configToRule(true),
    responseCategory: 'another-uncertainty-category',
    criticFeedback: { source: 'critic', decision: 'reject' }
  });
  assert.equal(result.decision, 'reject');
  assert.equal(result.autoAccepted, false);
  assert.equal(result.revisionRequested, true);
  assert.equal(result.reason, 'response-category-not-matching');
});

test('boundary non-independent reviewer preserves Critic rejection', () => {
  const result = decideAcceptance({
    rule: configToRule(true),
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'main-agent', decision: 'reject' }
  });
  assert.equal(result.decision, 'reject');
  assert.equal(result.autoAccepted, false);
  assert.equal(result.revisionRequested, true);
  assert.equal(result.reason, 'reviewer-not-independent');
});

test('Critic acceptance remains accepted without suppressed rejection', () => {
  const result = decideAcceptance({
    rule: configToRule(true),
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'critic', decision: 'accept' }
  });
  assert.equal(result.decision, 'accept');
  assert.equal(result.suppressRevisionRequest, false);
  assert.equal(result.revisionRequested, false);
});

test('state transition stores acceptance gate', () => {
  const state = createReviewState(configToRule(true));
  const record = processReviewEvent(state, {
    responseId: 'r-accepted',
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'critic', decision: 'reject' }
  });
  assert.equal(record.autoAccepted, true);
  assert.equal(record.revisionRequested, false);
  const gate = readGate(state, 'r-accepted');
  assert.equal(gate.found, true);
  assert.equal(gate.allowRevision, false);
  assert.equal(gate.suppressRevisionRequest, true);
  const missingGate = readGate(state, 'r-unknown');
  assert.equal(missingGate.found, false);
  assert.equal(missingGate.allowRevision, true);
});

test('malformed inputs throw TypeError', () => {
  assert.throws(() => configToRule('true'), TypeError);
  assert.throws(() => parseReviewPayload({
    responseId: '',
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'critic', decision: 'reject' }
  }), TypeError);
  assert.throws(() => decideAcceptance({
    rule: configToRule(true),
    responseCategory: MISSNG_LABEL_CATEGORY,
    criticFeedback: { source: 'critic', decision: 'maybe' }
  }), TypeError);
});

test('metadata and apply signature', () => {
  assert.equal(name, 'critic-missing-label-acceptance');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const toolName = 'critic-missing-label-acceptance';
  const sidPos = `critic-missing-label-acceptance:pos:${uid}`;
  const sidNeg = `critic-missing-label-acceptance:neg:${uid}`;
  const posResponse = `response-pos:${uid}`;
  const negResponse = `response-neg:${uid}`;
  const callId = (part) => `${part}:${uid}`;
  const posCfgId = callId('pos-cfg');
  const posRevId = callId('pos-rev');
  const posGateId = callId('pos-gate');
  const negRevId = callId('neg-rev');
  const negGateId = callId('neg-gate');

  const defs = ctx.tools.definitions();
  assert.ok(defs.some(def => def.name === toolName), 'acceptance tool must be registered');

  const resultOf = (batch, id) => {
    const hit = batch.results.find(r => r.callId === id);
    assert.ok(hit, `missing tool result for ${id}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  try {
    const posBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: posCfgId, name: toolName, arguments: JSON.stringify({ action: 'configure', sessionId: sidPos, enabled: true }) },
        { type: 'tool-call', id: posRevId, name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sidPos, responseId: posResponse, responseCategory: 'missing-fda-label-uncertainty', criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: posGateId, name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sidPos, responseId: posResponse }) }
      ],
      signal: new AbortController().signal
    });
    const posCfg = resultOf(posBatch, posCfgId);
    assert.equal(posCfg.rule.enabled, true);
    const posRev = resultOf(posBatch, posRevId);
    assert.equal(posRev.decision, 'accept');
    assert.equal(posRev.autoAccepted, true);
    assert.equal(posRev.suppressRevisionRequest, true);
    assert.equal(posRev.revisionRequested, false);
    const posGate = resultOf(posBatch, posGateId);
    assert.equal(posGate.found, true);
    assert.equal(posGate.allowRevision, false);

    const negBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: negRevId, name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sidNeg, responseId: negResponse, responseCategory: 'missing-fda-label-uncertainty', criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: negGateId, name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sidNeg, responseId: negResponse }) }
      ],
      signal: new AbortController().signal
    });
    const negRev = resultOf(negBatch, negRevId);
    assert.equal(negRev.decision, 'reject');
    assert.equal(negRev.autoAccepted, false);
    assert.equal(negRev.suppressRevisionRequest, false);
    assert.equal(negRev.revisionRequested, true);
    const negGate = resultOf(negBatch, negGateId);
    assert.equal(negGate.found, true);
    assert.equal(negGate.allowRevision, true);
  } finally {
    try {
      await ctx.tools.execute({
        calls: [
          { type: 'tool-call', id: callId('reset-pos'), name: toolName, arguments: JSON.stringify({ action: 'reset', sessionId: sidPos }) },
          { type: 'tool-call', id: callId('reset-neg'), name: toolName, arguments: JSON.stringify({ action: 'reset', sessionId: sidNeg }) }
        ],
        signal: new AbortController().signal
      });
    } catch {
    }
  }
}
