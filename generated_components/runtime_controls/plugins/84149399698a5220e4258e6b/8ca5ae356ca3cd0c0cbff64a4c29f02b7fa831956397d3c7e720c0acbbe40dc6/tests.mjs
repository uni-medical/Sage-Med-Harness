// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createReviewState,
  normalizeReviewInput,
  normalizeVerdict,
  beginReview,
  finalizeReview,
  reviewGate
} from './index.mjs';

const BASE_PAIR = { evidence: '合成推理链：影像所见与答案A对应。', answer: 'A' };

test('positive', () => {
  const input = normalizeReviewInput({
    pair: BASE_PAIR,
    reviewEnabled: true,
    draft: 'B',
    verdict: { consistent: false, reason: '合成复核判定推理链与答案不一致' }
  });
  const step = beginReview(createReviewState(), input, null);
  assert.equal(step.effect.type, 'corrected');
  assert.equal(step.result.status, 'corrected');
  assert.equal(step.result.allowed, true);
  assert.equal(step.result.reviewedPair.evidence, BASE_PAIR.evidence);
  assert.equal(step.result.reviewedPair.answer, 'B');
  assert.equal(step.result.version, 1);
  assert.equal(step.result.reviewTrace.length, 1);
  assert.equal(step.result.reviewTrace[0].phase, 'corrected');
  assert.equal(step.result.reviewTrace[0].consistent, false);
});

test('negative', () => {
  const input = normalizeReviewInput({
    pair: BASE_PAIR,
    reviewEnabled: false,
    draft: 'B',
    verdict: { consistent: false, reason: '合成复核判定推理链与答案不一致' }
  });
  const step = beginReview(createReviewState(), input, null);
  assert.equal(step.effect.type, 'pass-through');
  assert.equal(step.result.status, 'pass-through-disabled');
  assert.equal(step.result.allowed, true);
  assert.equal(step.result.reviewedPair.evidence, BASE_PAIR.evidence);
  assert.equal(step.result.reviewedPair.answer, BASE_PAIR.answer);
  assert.equal(step.result.reviewedPair.answer, 'A');
  assert.equal(step.result.version, 1);
  assert.equal(step.result.reviewTrace.length, 1);
  assert.equal(step.result.reviewTrace[0].phase, 'pass-through-disabled');
  assert.equal(step.result.reviewTrace[0].consistent, null);
});

test('review enabled without verdict reports missing config and closes gate', () => {
  const input = normalizeReviewInput({ pair: BASE_PAIR, reviewEnabled: true });
  const step = beginReview(createReviewState(), input, null);
  assert.equal(step.result.status, 'missing-verdict');
  assert.equal(step.result.allowed, false);
  assert.equal(step.result.reviewedPair, null);
  assert.equal(step.result.missing.indexOf('reviewTool') !== -1, true);
  assert.equal(reviewGate(step.next).allowed, false);
});

test('review tool is requested then unresolved inconsistency keeps gate closed', () => {
  const input = normalizeReviewInput({ pair: BASE_PAIR, reviewEnabled: true });
  const pending = beginReview(createReviewState(), input, 'syntheticReviewer');
  assert.equal(pending.effect.type, 'call-review-tool');
  assert.equal(pending.effect.toolName, 'syntheticReviewer');
  assert.equal(pending.result.status, 'pending-review');
  assert.equal(pending.result.allowed, false);
  assert.equal(pending.next.pending, true);
  const after = finalizeReview(pending.next, input, { consistent: false });
  assert.equal(after.result.status, 'pending-correction');
  assert.equal(after.result.allowed, false);
  assert.equal(after.result.reviewedPair, null);
  assert.equal(reviewGate(after.next).pending, true);
  assert.equal(reviewGate(after.next).allowed, false);
});

test('consistent verdict keeps expert pair and opens gate', () => {
  const input = normalizeReviewInput({ pair: BASE_PAIR, reviewEnabled: true, verdict: { consistent: true } });
  const step = beginReview(createReviewState(), input, null);
  assert.equal(step.result.status, 'consistent');
  assert.equal(step.result.reviewedPair.answer, 'A');
  assert.equal(step.result.reviewedPair.evidence, BASE_PAIR.evidence);
  assert.equal(step.result.allowed, true);
});

test('invalid inputs are rejected and serialized pair is accepted', () => {
  assert.throws(() => normalizeReviewInput({ pair: BASE_PAIR, reviewEnabled: 'yes' }));
  assert.throws(() => normalizeReviewInput({ pair: { evidence: '链', answer: ' ' }, reviewEnabled: true }));
  assert.throws(() => normalizeReviewInput({ pair: BASE_PAIR, reviewEnabled: true, draft: '' }));
  assert.throws(() => normalizeVerdict({ consistent: 'no' }));
  assert.equal(normalizeReviewInput({ pair: JSON.stringify(BASE_PAIR), reviewEnabled: false }).pair.answer, 'A');
});

export async function runtimeCheck(ctx, assert) {
  const defs = await ctx.tools.definitions(undefined);
  assert.ok(Array.isArray(defs), 'tools.definitions 应返回数组');
  assert.ok(defs.some(def => def && def.name === 'medReviewAnswerControl'), '主工具未注册');
  assert.ok(defs.some(def => def && def.name === 'medReviewGate'), '门控工具未注册');

  async function invoke(name, input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const uid = globalThis.crypto.randomUUID();
  const basePair = { evidence: '合成证据链-' + uid + ': 推理指向A', answer: '原始答案-' + uid };

  const disabled = await invoke('medReviewAnswerControl', {
    pair: basePair,
    reviewEnabled: false,
    draft: '停用不应采用的修订-' + uid,
    verdict: { consistent: false, reason: '合成复核：不一致' }
  });
  assert.equal(disabled.status, 'pass-through-disabled');
  assert.equal(disabled.allowed, true);
  assert.equal(disabled.reviewedPair.answer, basePair.answer);
  assert.equal(disabled.reviewedPair.evidence, basePair.evidence);
  const disabledGate = await invoke('medReviewGate', {});
  assert.equal(disabledGate.allowed, true);
  assert.equal(disabledGate.reviewedPair.answer, basePair.answer);
  const versionBefore = disabled.version;

  const enabled = await invoke('medReviewAnswerControl', {
    pair: basePair,
    reviewEnabled: true,
    draft: '协调器修正答案-' + uid,
    verdict: { consistent: false, reason: '合成复核：不一致' }
  });
  assert.equal(enabled.status, 'corrected');
  assert.equal(enabled.allowed, true);
  assert.equal(enabled.reviewedPair.evidence, basePair.evidence);
  assert.equal(enabled.reviewedPair.answer, '协调器修正答案-' + uid);
  assert.equal(enabled.version > versionBefore, true);
  const enabledGate = await invoke('medReviewGate', {});
  assert.equal(enabledGate.allowed, true);
  assert.equal(enabledGate.reviewedPair.answer, enabled.reviewedPair.answer);

  const pending = await invoke('medReviewAnswerControl', {
    pair: basePair,
    reviewEnabled: true,
    verdict: { consistent: false, reason: '合成复核：不一致且未提供修正' }
  });
  assert.equal(pending.status, 'pending-correction');
  assert.equal(pending.allowed, false);
  assert.equal(pending.reviewedPair, null);
  const blockedGate = await invoke('medReviewGate', {});
  assert.equal(blockedGate.allowed, false);
  assert.equal(blockedGate.reviewedPair, null);
  assert.equal(blockedGate.pending, true);

  await invoke('medReviewAnswerControl', { pair: basePair, reviewEnabled: false });
}
