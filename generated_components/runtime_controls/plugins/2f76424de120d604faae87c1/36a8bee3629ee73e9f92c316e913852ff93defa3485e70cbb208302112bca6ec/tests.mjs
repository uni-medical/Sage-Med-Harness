// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, decideNextStep, assembleEnrichedContext } from './index.mjs';

test('positive', () => {
  const base = { active: true, round: 1, maxRounds: 2, diagnosisResults: 'Synthetic conflict A/B' };
  const consensus = decideNextStep({ ...base, consensState: true, agreedDiagnosis: 'Synthetic consensus diagnosis' });
  assert.equal(consensus.action, 'stop-consensus');
  assert.equal(consensus.nextRoundTrigger, false);
  assert.equal(consensus.finalOutput, 'Synthetic consensus diagnosis');
  assert.equal(consensus.stopHandoffEvent, null);

  const need = decideNextStep({ ...base, consensState: false });
  assert.equal(need.action, 'need-diff-report');
  assert.equal(need.nextRoundTrigger, false);
  assert.equal(need.diffReportRequired, true);
  assert.equal(need.diffReportPayload, null);

  const next = decideNextStep({ ...base, consensState: false, diffReport: 'Synthetic objective difference' });
  assert.equal(next.action, 'next-round');
  assert.equal(next.nextRoundTrigger, true);
  assert.equal(next.diffReportPayload, 'Synthetic objective difference');
  assert.equal(next.stopHandoffEvent, null);

  const handoff = decideNextStep({ active: true, round: 2, maxRounds: 2, consensState: false, diagnosisResults: 'Synthetic final A/B' });
  assert.equal(handoff.action, 'handoff-human');
  assert.equal(handoff.nextRoundTrigger, false);
  assert.equal(handoff.stopHandoffEvent.isSystemFinalDiagnosis, false);
  assert.equal(handoff.stopHandoffEvent.finalOpinions, 'Synthetic final A/B');
});

test('negative', () => {
  const base = { active: false, round: 1, maxRounds: 2, diagnosisResults: 'Synthetic conflict A/B' };
  const consensus = decideNextStep({ ...base, consensState: true, agreedDiagnosis: 'Synthetic consensus diagnosis' });
  assert.equal(consensus.action, 'noop');
  assert.equal(consensus.nextRoundTrigger, false);
  assert.equal(consensus.finalOutput, null);
  assert.equal(consensus.stopHandoffEvent, null);

  const need = decideNextStep({ ...base, consensState: false });
  assert.equal(need.action, 'noop');
  assert.equal(need.diffReportRequired, false);
  assert.equal(need.diffReportPayload, null);

  const next = decideNextStep({ ...base, consensState: false, diffReport: 'Synthetic objective difference' });
  assert.equal(next.action, 'noop');
  assert.equal(next.nextRoundTrigger, false);
  assert.equal(next.diffReportPayload, null);

  const handoff = decideNextStep({ active: false, round: 2, maxRounds: 2, consensState: false, diagnosisResults: 'Synthetic final A/B' });
  assert.equal(handoff.action, 'noop');
  assert.equal(handoff.stopHandoffEvent, null);
  assert.equal(handoff.finalOutput, null);
});

test('invalid inputs are rejected', () => {
  const base = { active: true, consensState: false, round: 1, maxRounds: 2, diagnosisResults: 'Synthetic conflict A/B' };
  assert.throws(() => decideNextStep(null), /invalid:input/);
  assert.throws(() => decideNextStep({ ...base, active: 'yes' }), /invalid:active/);
  assert.throws(() => decideNextStep({ ...base, round: 0 }), /invalid:round/);
  assert.throws(() => decideNextStep({ ...base, maxRounds: 0 }), /invalid:maxRounds/);
  assert.throws(() => decideNextStep({ ...base, diagnosisResults: '   ' }), /invalid:diagnosisResults/);
  assert.throws(() => decideNextStep({ ...base, consensState: true }), /invalid:agreedDiagnosis/);
  assert.throws(() => decideNextStep({ ...base, diffReport: 7 }), /invalid:diffReport/);
});

test('enriched context carries all required sections', () => {
  const text = assembleEnrichedContext({
    round: 2,
    caseText: 'Synthetic case K',
    selfLearnedKnowledge: 'Synthetic knowledge K',
    conflictingResults: 'Anonymous opinion A; Anonymous opinion B',
    diffReport: 'Objective feature K differs'
  });
  assert.ok(text.includes('MACD discussion round 2.'));
  assert.ok(text.includes('Synthetic case K'));
  assert.ok(text.includes('Synthetic knowledge K'));
  assert.ok(text.includes('Anonymous opinion A; Anonymous opinion B'));
  assert.ok(text.includes('Objective feature K differs'));
});

test('plugin metadata', () => {
  assert.equal(name, 'macd-human-collab-orchestration');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'));
});

export async function runtimeCheck(ctx, assert) {
  const svc = await ctx.reflect.get('macdHumanCollabOrchestrator');
  assert.ok(svc, 'orchestration service must be registered');
  assert.equal(typeof svc.begin, 'function');
  assert.equal(typeof svc.advance, 'function');

  const suffix = globalThis.crypto.randomUUID();
  const sidHandoff = 'macd-collab-handoff-' + suffix;
  const sidConsensus = 'macd-collab-consensus-' + suffix;
  const got = { round: [], diff: [], handoff: [] };
  const disposers = [];
  const listen = (eventSuffix, bucket) => {
    const off = ctx.on('macdHumanCollabOrchestrator/' + eventSuffix, (payload) => { got[bucket].push(payload); }, { global: true });
    if (typeof off === 'function') disposers.push(off);
    else if (off && typeof off.dispose === 'function') disposers.push(() => off.dispose());
  };
  listen('round-request', 'round');
  listen('diff-report-request', 'diff');
  listen('handoff', 'handoff');
  try {
    let out = await svc.begin({
      sessionId: sidHandoff,
      caseText: 'Synthetic case: no real patient data.',
      selfLearnedKnowledge: 'Synthetic self-learned note: feature K.',
      maxRounds: 2
    });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.round, 1);
    assert.ok(got.round.some((payload) => payload && payload.sessionId === sidHandoff && payload.round === 1), 'round 1 request event');

    out = await svc.advance({
      sessionId: sidHandoff,
      round: 1,
      consensState: false,
      diagnosisResults: 'Synthetic opinion A; Synthetic opinion B'
    });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.action, 'need-diff-report');
    assert.equal(out.nextRoundTrigger, false);
    assert.equal(out.diffReportPayload, null);
    assert.ok(got.diff.some((payload) => payload && payload.sessionId === sidHandoff && payload.round === 1), 'diff report request event');

    out = await svc.advance({
      sessionId: sidHandoff,
      round: 1,
      diffReport: 'Synthetic objective difference report K.'
    });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.action, 'next-round');
    assert.equal(out.nextRoundTrigger, true);
    assert.equal(out.diffReportPayload, 'Synthetic objective difference report K.');
    assert.ok(typeof out.enrichedContext === 'string' && out.enrichedContext.includes('Synthetic objective difference report K.'), 'enriched context carries report');
    assert.ok(got.round.some((payload) => payload && payload.sessionId === sidHandoff && payload.round === 2 && typeof payload.enrichedContext === 'string' && payload.enrichedContext.includes('Synthetic objective difference report K.')), 'next-round event carries report');

    out = await svc.advance({
      sessionId: sidHandoff,
      round: 2,
      consensState: false,
      diagnosisResults: 'Synthetic final-round opinion A; Synthetic final-round opinion B'
    });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.action, 'handoff-human');
    assert.equal(out.nextRoundTrigger, false);
    assert.ok(out.stopHandoffEvent && out.stopHandoffEvent.isSystemFinalDiagnosis === false, 'system must not fabricate human final diagnosis');
    assert.equal(out.stopHandoffEvent.finalOpinions, 'Synthetic final-round opinion A; Synthetic final-round opinion B');
    assert.ok(got.handoff.some((payload) => payload && payload.sessionId === sidHandoff && payload.isSystemFinalDiagnosis === false), 'handoff event');
    const handoffStatus = await svc.status(sidHandoff);
    assert.equal(handoffStatus.active, false);

    out = await svc.begin({
      sessionId: sidConsensus,
      caseText: 'Synthetic case C.',
      selfLearnedKnowledge: 'Synthetic knowledge C.',
      maxRounds: 3
    });
    assert.equal(out.ok, true, out.reason);
    out = await svc.advance({
      sessionId: sidConsensus,
      round: 1,
      consensState: true,
      diagnosisResults: 'Synthetic opinion A; Synthetic opinion B; Synthetic opinion C',
      agreedDiagnosis: 'Synthetic consensus diagnosis C'
    });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.action, 'stop-consensus');
    assert.equal(out.nextRoundTrigger, false);
    assert.equal(out.finalOutput, 'Synthetic consensus diagnosis C');
    const consensusStatus = await svc.status(sidConsensus);
    assert.equal(consensusStatus.active, false);
    const consensusRoundEvents = got.round.filter((payload) => payload && payload.sessionId === sidConsensus).length;
    assert.equal(consensusRoundEvents, 1, 'no next-round event after consensus');
  } finally {
    for (const dispose of disposers) {
      try { dispose(); } catch (_) {}
    }
    try { await svc.clear(sidHandoff); } catch (_) {}
    try { await svc.clear(sidConsensus); } catch (_) {}
  }
}
