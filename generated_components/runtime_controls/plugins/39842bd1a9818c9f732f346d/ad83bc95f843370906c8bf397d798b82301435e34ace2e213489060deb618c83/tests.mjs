// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, gateToolName, resolveReview, gateStep } from './index.mjs';

function reviewArgs(reviewId, extra) {
  const base = {
    operation: 'review',
    reviewId: reviewId,
    answerForm: 'yes_no',
    review: { bev: 0, sev: 'host review rationale' },
    grounding: { status: 'ok' },
    evidenceChain: [{ evidenceId: 'ev-' + reviewId, scope: 'regional', status: 'ok' }]
  };
  if (extra === undefined) return base;
  return { ...base, ...extra };
}

test('positive', () => {
  const reviewId = 'positive-cycle';
  const startChain = [{ evidenceId: 'ev-1', scope: 'regional', status: 'ok' }];
  const first = gateStep(null, {
    operation: 'review',
    reviewId: reviewId,
    answerForm: 'description',
    review: { bev: 0, sev: 'host decision before gate' },
    grounding: { status: 'ok' },
    evidenceChain: startChain
  });
  assert.equal(first.result.cev.bev, 1);
  assert.equal(first.result.action, 'crosscheck');
  assert.equal(first.result.forcedBy.length, 1);
  assert.equal(first.result.forcedBy[0], 'description');
  assert.equal(first.result.cev.sev, 'host decision before gate');
  assert.equal(first.result.evidenceChain.length, 1);
  assert.equal(first.state.phase, 'crosscheck_requested');
  assert.equal(startChain.length, 1);
  const ecross = { kind: 'whole_image_crosscheck', evidenceId: 'ev-cross-1', synthetic: true };
  const second = gateStep(first.state, { operation: 'crosscheck', reviewId: reviewId, ecross: ecross });
  assert.equal(second.result.action, 'fusion');
  assert.equal(second.result.ecrossAppended, true);
  assert.equal(second.result.evidenceChain.length, 2);
  assert.equal(second.result.evidenceChain[1].evidenceId, 'ev-cross-1');
  assert.equal(second.result.fusion.route, 'multi-step');
  assert.equal(second.result.fusion.evidenceChain.length, 2);
  assert.equal(second.result.fusion.crosscheckRecorded, true);
  assert.equal(second.state.phase, 'fusion_ready');
  const third = gateStep(second.state, { operation: 'crosscheck', reviewId: reviewId, ecross: ecross });
  assert.equal(third.result.ecrossAppended, false);
  assert.equal(third.result.evidenceChain.length, 2);
  assert.equal(third.state.evidenceChain.length, 2);
  const reentry = gateStep(third.state, { operation: 'review_reentry', reviewId: reviewId });
  assert.equal(reentry.result.action, 'fusion');
  assert.equal(reentry.result.reviewBlocked, true);
  assert.equal(reentry.result.evidenceChain.length, 2);
  const reinvoke = gateStep(third.state, {
    operation: 'review',
    reviewId: reviewId,
    answerForm: 'description',
    review: { bev: 0, sev: 'second review attempt' },
    grounding: { status: 'ok' },
    evidenceChain: startChain
  });
  assert.equal(reinvoke.result.action, 'fusion');
  assert.equal(reinvoke.result.reviewBlocked, true);
  assert.equal(reinvoke.state.evidenceChain.length, 2);
  assert.equal(reinvoke.result.cev.sev, 'host decision before gate');
});

test('negative', () => {
  const reviewId = 'negative-cycle';
  const chain = [{ evidenceId: 'ev-neg-1', scope: 'regional', status: 'ok' }];
  const reviewed = gateStep(null, {
    operation: 'review',
    reviewId: reviewId,
    answerForm: 'yes_no',
    review: { bev: 0, sev: 'sufficient and consistent' },
    grounding: { status: 'ok' },
    evidenceChain: chain
  });
  assert.equal(reviewed.result.cev.bev, 0);
  assert.equal(reviewed.result.action, 'fusion');
  assert.equal(reviewed.result.crosscheckRequest, null);
  assert.equal(reviewed.result.forcedBy.length, 0);
  assert.equal(reviewed.result.evidenceChain.length, 1);
  assert.ok(reviewed.result.fusion);
  assert.equal(reviewed.result.fusion.route, 'multi-step');
  assert.equal(reviewed.result.fusion.evidenceChain.length, 1);
  const unrequested = gateStep(reviewed.state, {
    operation: 'crosscheck',
    reviewId: reviewId,
    ecross: { kind: 'whole_image_crosscheck', evidenceId: 'ev-should-not-append' }
  });
  assert.equal(unrequested.result.ecrossAppended, false);
  assert.equal(unrequested.result.action, 'fusion');
  assert.equal(unrequested.result.evidenceChain.length, 1);
  assert.ok(unrequested.result.fusion);
  const reentry = gateStep(unrequested.state, { operation: 'review_reentry', reviewId: reviewId });
  assert.equal(reentry.result.action, 'review_allowed');
  assert.equal(reentry.result.reviewBlocked, false);
  assert.equal(reentry.state.evidenceChain.length, 1);
});

test('grounding failure forces crosscheck while dependency skip is preserved separately', () => {
  const failed = gateStep(null, reviewArgs('g-failed', {
    review: { bev: 0, sev: 'insufficient' },
    grounding: { status: 'failed' }
  }));
  assert.equal(failed.result.cev.bev, 1);
  assert.equal(failed.result.action, 'crosscheck');
  assert.equal(failed.result.forcedBy.length, 1);
  assert.equal(failed.result.forcedBy[0], 'grounding_failed');
  assert.equal(failed.result.groundingStatus, 'failed');
  const skipped = gateStep(null, reviewArgs('g-skipped', {
    review: { bev: 0, sev: 'existing decision' },
    grounding: { status: 'skipped', reason: 'dependency' }
  }));
  assert.equal(skipped.result.cev.bev, 0);
  assert.equal(skipped.result.action, 'fusion');
  assert.equal(skipped.result.forcedBy.length, 0);
  assert.equal(skipped.result.groundingStatus, 'skipped');
  const both = gateStep(null, reviewArgs('g-both', {
    answerForm: 'description',
    review: { bev: 0, sev: 'x' },
    grounding: { status: 'failed' }
  }));
  assert.equal(both.result.forcedBy.length, 2);
  assert.equal(both.result.forcedBy[0], 'description');
  assert.equal(both.result.forcedBy[1], 'grounding_failed');
  assert.equal(both.result.action, 'crosscheck');
});

test('yes_no preserves review decision and rationale without inventing thresholds', () => {
  const yes = gateStep(null, reviewArgs('y-1', { review: { bev: 1, sev: 'consistent across scales' } }));
  assert.equal(yes.result.cev.bev, 1);
  assert.equal(yes.result.cev.sev, 'consistent across scales');
  assert.equal(yes.result.forcedBy.length, 0);
  assert.equal(yes.result.action, 'crosscheck');
  const no = gateStep(null, reviewArgs('y-0', { review: { bev: 0, sev: 'not sufficient' } }));
  assert.equal(no.result.cev.bev, 0);
  assert.equal(no.result.cev.sev, 'not sufficient');
  assert.equal(no.result.action, 'fusion');
});

test('resolveReview applies only the original forcing conditions', () => {
  const desc = resolveReview({
    answerForm: 'description',
    review: { bev: 0, sev: 'r' },
    grounding: { status: 'ok' }
  });
  assert.equal(desc.cev.bev, 1);
  assert.equal(desc.forcedBy.length, 1);
  assert.equal(desc.forcedBy[0], 'description');
  const yes = resolveReview({
    answerForm: 'yes_no',
    review: { bev: 0, sev: 'r' },
    grounding: { status: 'skipped' }
  });
  assert.equal(yes.cev.bev, 0);
  assert.equal(yes.forcedBy.length, 0);
  assert.equal(yes.groundingStatus, 'skipped');
});

test('serialized review arguments are parsed explicitly', () => {
  const step = gateStep(null, {
    operation: 'review',
    reviewId: 'json-1',
    answerForm: 'yes_no',
    review: JSON.stringify({ bev: 0, sev: 'serialized' }),
    grounding: JSON.stringify({ status: 'failed' }),
    evidenceChain: JSON.stringify([{ evidenceId: 'ev-serialized' }])
  });
  assert.equal(step.result.cev.bev, 1);
  assert.equal(step.result.cev.sev, 'serialized');
  assert.equal(step.result.action, 'crosscheck');
  assert.equal(step.result.evidenceChain.length, 1);
});

test('invalid inputs and unrequested operations are rejected', () => {
  assert.throws(() => resolveReview({ answerForm: 'other', review: { bev: 0, sev: 'x' }, grounding: { status: 'ok' } }));
  assert.throws(() => resolveReview({ answerForm: 'yes_no', review: { bev: 2, sev: 'x' }, grounding: { status: 'ok' } }));
  assert.throws(() => resolveReview({ answerForm: 'yes_no', review: { bev: 0 }, grounding: { status: 'ok' } }));
  assert.throws(() => resolveReview({ answerForm: 'yes_no', review: { bev: 0, sev: 'x' }, grounding: { status: 'unknown' } }));
  assert.throws(() => gateStep(null, {
    operation: 'review', reviewId: 'bad-chain', answerForm: 'yes_no',
    review: { bev: 0, sev: 'x' }, grounding: { status: 'ok' }, evidenceChain: 'not json'
  }));
  assert.throws(() => gateStep(null, { operation: 'crosscheck', reviewId: 'no-review', ecross: [1, 2] }));
  assert.throws(() => gateStep(null, { operation: 'review_reentry', reviewId: '' }));
  assert.throws(() => gateStep({
    reviewId: 'one', phase: 'fusion_ready', answerForm: 'yes_no',
    cev: { bev: 0, sev: 'x' }, forcedBy: [], groundingStatus: 'ok',
    evidenceChain: [], ecross: null, ecrossAppended: false
  }, { operation: 'review_reentry', reviewId: 'two' }));
  const before = gateStep(null, { operation: 'crosscheck', reviewId: 'no-review', ecross: { id: 'x' } });
  assert.equal(before.result.ok, false);
  assert.equal(before.result.action, 'none');
  assert.equal(before.result.evidenceChain.length, 0);
});

test('plugin metadata, status readout and empty reentry', () => {
  assert.equal(name, 'vera-review-crosscheck-gate');
  assert.equal(inject.length, 1);
  assert.equal(inject[0], 'tools');
  assert.equal(gateToolName, 'vera_review_crosscheck_gate');
  const empty = gateStep(null, { operation: 'status', reviewId: 'status-empty' });
  assert.equal(empty.result.status, 'none');
  const reentry = gateStep(null, { operation: 'review_reentry', reviewId: 'empty-reentry' });
  assert.equal(reentry.result.action, 'review_allowed');
  assert.equal(reentry.result.reviewBlocked, false);
  const first = gateStep(null, reviewArgs('status-1', { review: { bev: 0, sev: 'kept' } }));
  const status = gateStep(first.state, { operation: 'status', reviewId: 'status-1' });
  assert.equal(status.result.status, 'fusion_ready');
  assert.equal(status.result.cev.bev, 0);
  assert.ok(status.result.fusion);
});

export async function runtimeCheck(ctx, assert) {
  const defs = await ctx.tools.definitions();
  assert.ok(defs.some((def) => def.name === gateToolName), 'gate tool is not registered');
  const uid = globalThis.crypto.randomUUID();

  async function callGate(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: gateToolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'gate tool batch has no results');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit && hit.result, 'gate tool result was not returned');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? 'gate tool failed');
    assert.ok(item.value !== undefined, 'gate tool returned no value');
    return item.value;
  }

  const positiveId = 'runtime-pos-' + uid;
  const first = await callGate({
    operation: 'review',
    reviewId: positiveId,
    answerForm: 'description',
    review: { bev: 0, sev: 'host rationale' },
    grounding: { status: 'ok' },
    evidenceChain: [{ evidenceId: 'ev-pos-' + uid, scope: 'regional', status: 'ok' }]
  });
  assert.equal(first.action, 'crosscheck', 'description must force crosscheck');
  assert.equal(first.cev.bev, 1, 'description must set bev=1');
  assert.equal(first.evidenceChain.length, 1);
  const ecross = { kind: 'whole_image_crosscheck', evidenceId: 'cross-' + uid, synthetic: true };
  const appended = await callGate({ operation: 'crosscheck', reviewId: positiveId, ecross: ecross });
  assert.equal(appended.action, 'fusion');
  assert.equal(appended.ecrossAppended, true);
  assert.equal(appended.evidenceChain.length, 2);
  assert.equal(appended.evidenceChain[1].evidenceId, ecross.evidenceId);
  assert.equal(appended.fusion.route, 'multi-step');
  const blocked = await callGate({ operation: 'review_reentry', reviewId: positiveId });
  assert.equal(blocked.action, 'fusion', 'second review must be redirected to fusion');
  assert.equal(blocked.reviewBlocked, true);
  assert.equal(blocked.evidenceChain.length, 2);

  const negativeId = 'runtime-neg-' + uid;
  const preserved = await callGate({
    operation: 'review',
    reviewId: negativeId,
    answerForm: 'yes_no',
    review: { bev: 0, sev: 'synthetic existing decision' },
    grounding: { status: 'ok' },
    evidenceChain: [{ evidenceId: 'ev-neg-' + uid }]
  });
  assert.equal(preserved.action, 'fusion');
  assert.equal(preserved.cev.bev, 0);
  assert.equal(preserved.crosscheckRequest, null);
  assert.equal(preserved.evidenceChain.length, 1);
  assert.ok(preserved.fusion, 'fusion trigger missing on untriggered path');
  const notAppended = await callGate({
    operation: 'crosscheck',
    reviewId: negativeId,
    ecross: { kind: 'whole_image_crosscheck', evidenceId: 'unrequested-' + uid }
  });
  assert.equal(notAppended.ecrossAppended, false);
  assert.equal(notAppended.evidenceChain.length, 1);
  assert.ok(notAppended.fusion, 'fusion must remain available');
  const normalReview = await callGate({ operation: 'review_reentry', reviewId: negativeId });
  assert.equal(normalReview.action, 'review_allowed');
  assert.equal(normalReview.reviewBlocked, false);
}