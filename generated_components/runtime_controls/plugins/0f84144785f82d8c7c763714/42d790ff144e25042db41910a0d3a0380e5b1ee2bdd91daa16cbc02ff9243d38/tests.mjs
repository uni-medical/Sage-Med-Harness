// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_NAME, resolveDisagreeOverride, extractAuditFields } from './index.mjs';

test('positive', () => {
  const y1 = { label: 'first-candidate' };
  const y2 = { label: 'second-candidate' };
  const reason = '第二候选作为分歧时的最终诊断';
  const bound = { x1: 10, y1: 20, x2: 30, y2: 40 };
  const out = resolveDisagreeOverride({ d: 'disagree', y1, y2, r: reason, b: bound });
  assert.equal(out.gap, undefined);
  assert.equal(out.finalDiagnosis, y2);
  assert.equal(out.reviewableEvidence.reason, reason);
  assert.equal(out.reviewableEvidence.boundingBox, bound);
});

test('negative', () => {
  const y1 = { label: 'first-candidate' };
  const y2 = { label: 'second-candidate' };
  const reason = '不应附带的分歧理由';
  const bound = { x1: 10, y1: 20, x2: 30, y2: 40 };
  const out = resolveDisagreeOverride({ d: 'agree', y1, y2, r: reason, b: bound });
  assert.equal(out.gap, undefined);
  assert.equal(out.finalDiagnosis, y1);
  assert.equal(out.reviewableEvidence, undefined);
});

test('disabled control keeps y1 for both decisions', () => {
  const y1 = { label: 'first-candidate' };
  const y2 = { label: 'second-candidate' };
  const reason = '停用时不应附带的理由';
  const bound = { x1: 1, y1: 2, x2: 3, y2: 4 };
  const agreed = resolveDisagreeOverride({ d: 'agree', y1, y2, r: reason, b: bound }, { disabled: true });
  assert.equal(agreed.finalDiagnosis, y1);
  assert.equal(agreed.reviewableEvidence, undefined);
  assert.equal(agreed.gap, undefined);
  const disagreed = resolveDisagreeOverride({ d: 'disagree', y1, y2, r: reason, b: bound }, { disabled: true });
  assert.equal(disagreed.finalDiagnosis, y1);
  assert.equal(disagreed.reviewableEvidence, undefined);
  assert.equal(disagreed.gap, undefined);
});

test('disagree without optional box omits boundingBox', () => {
  const y1 = { label: 'first-candidate' };
  const y2 = { label: 'second-candidate' };
  const reason = '第二候选作为最终诊断';
  const out = resolveDisagreeOverride({ d: 'disagree', y1, y2, r: reason });
  assert.equal(out.gap, undefined);
  assert.equal(out.finalDiagnosis, y2);
  assert.equal(out.reviewableEvidence.reason, reason);
  assert.equal(out.reviewableEvidence.boundingBox, undefined);
  assert.equal(Object.keys(out.reviewableEvidence).includes('boundingBox'), false);
});

test('missing fields and unknown d do not switch and report gap', () => {
  const y1 = { label: 'first-candidate' };
  const y2 = { label: 'second-candidate' };
  const bound = { x1: 1, y1: 2, x2: 3, y2: 4 };
  const noY2 = resolveDisagreeOverride({ d: 'disagree', y1, r: 'reason', b: bound });
  assert.equal(noY2.finalDiagnosis, y1);
  assert.equal(noY2.reviewableEvidence, undefined);
  assert.ok(typeof noY2.gap === 'string' && noY2.gap.length > 0);
  const noReason = resolveDisagreeOverride({ d: 'disagree', y1, y2, b: bound });
  assert.equal(noReason.finalDiagnosis, y1);
  assert.equal(noReason.reviewableEvidence, undefined);
  assert.ok(typeof noReason.gap === 'string' && noReason.gap.length > 0);
  const badReason = resolveDisagreeOverride({ d: 'disagree', y1, y2, r: 42, b: bound });
  assert.equal(badReason.finalDiagnosis, y1);
  assert.equal(badReason.reviewableEvidence, undefined);
  assert.ok(typeof badReason.gap === 'string' && badReason.gap.length > 0);
  const unknown = resolveDisagreeOverride({ d: 'other', y1, y2, r: 'reason', b: bound });
  assert.equal(unknown.finalDiagnosis, y1);
  assert.equal(unknown.reviewableEvidence, undefined);
  assert.ok(typeof unknown.gap === 'string' && unknown.gap.length > 0);
  const noDecision = resolveDisagreeOverride({ y1, y2, r: 'reason', b: bound });
  assert.equal(noDecision.finalDiagnosis, y1);
  assert.equal(noDecision.reviewableEvidence, undefined);
  assert.ok(typeof noDecision.gap === 'string' && noDecision.gap.length > 0);
  const agreeNoY1 = resolveDisagreeOverride({ d: 'agree' });
  assert.equal(agreeNoY1.finalDiagnosis, undefined);
  assert.ok(typeof agreeNoY1.gap === 'string' && agreeNoY1.gap.length > 0);
});

test('event extraction feeds the same override rule', () => {
  const payload = {
    d: 'disagree',
    y1: { label: 'first-candidate' },
    y2: { label: 'second-candidate' },
    r: 'event-reason',
    b: { x1: 1, y1: 2, x2: 3, y2: 4 }
  };
  const staged = extractAuditFields([{ type: 'text', text: JSON.stringify(payload) }]);
  assert.ok(staged);
  assert.equal(staged.d, 'disagree');
  assert.equal(staged.y2.label, 'second-candidate');
  assert.equal(staged.r, 'event-reason');
  const final = resolveDisagreeOverride(staged);
  assert.equal(final.finalDiagnosis.label, 'second-candidate');
  assert.equal(final.reviewableEvidence.reason, 'event-reason');
  assert.equal(final.reviewableEvidence.boundingBox.x1, 1);
  assert.equal(extractAuditFields([{ type: 'text', text: JSON.stringify({ finalDiagnosis: { label: 'x' } }) }]), null);
  assert.equal(extractAuditFields('not-json'), null);
});

export async function runtimeCheck(ctx, assert) {
  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() 应返回数组');
  assert.ok(definitions.some((definition) => definition && definition.name === TOOL_NAME), '最终诊断覆盖工具未注册');

  const runTool = async (callId, input) => {
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const tag = globalThis.crypto.randomUUID();
  const y1 = { label: `y1-${tag}` };
  const y2 = { label: `y2-${tag}` };
  const reason = `reason-${tag}`;
  const bound = { x1: 11, y1: 22, x2: 33, y2: 44 };

  const positive = await runTool(`${tag}-positive`, { d: 'disagree', y1, y2, r: reason, b: bound });
  assert.equal(positive.finalDiagnosis.label, y2.label);
  assert.equal(positive.reviewableEvidence.reason, reason);
  assert.equal(positive.reviewableEvidence.boundingBox.x1, bound.x1);
  assert.equal(positive.reviewableEvidence.boundingBox.y2, bound.y2);

  const agreed = await runTool(`${tag}-agree`, { d: 'agree', y1, y2, r: reason, b: bound });
  assert.equal(agreed.finalDiagnosis.label, y1.label);
  assert.equal(agreed.reviewableEvidence, undefined);

  const noBox = await runTool(`${tag}-no-box`, { d: 'disagree', y1, y2, r: reason });
  assert.equal(noBox.finalDiagnosis.label, y2.label);
  assert.equal(noBox.reviewableEvidence.reason, reason);
  assert.equal(noBox.reviewableEvidence.boundingBox, undefined);
  assert.equal(Object.keys(noBox.reviewableEvidence).includes('boundingBox'), false);

  const unknown = await runTool(`${tag}-unknown`, { d: 'uncertain', y1, y2, r: reason, b: bound });
  assert.equal(unknown.finalDiagnosis.label, y1.label);
  assert.equal(unknown.reviewableEvidence, undefined);
  assert.ok(typeof unknown.gap === 'string' && unknown.gap.length > 0);
}
