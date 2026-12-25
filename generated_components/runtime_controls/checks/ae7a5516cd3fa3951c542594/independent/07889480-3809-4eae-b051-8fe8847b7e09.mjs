export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); }

  const svc = ctx.reflect.get('careOrchestrationService');
  assert.ok(svc, 'careOrchestrationService must be provided by plugin');

  const uniq = Math.floor(Math.random() * 1e9).toString(36) + '-' + Date.now();
  const sid = 'care-rt-' + uniq;

  const rubric = {
    states: [
      { label: 'stable', upperBound: 0.5 },
      { label: 'escalated', upperBound: 1 }
    ],
    evidenceRequirements: { stable: ['a', 'objective'], escalated: ['objective'] }
  };

  try {
    // positive path: stage 1 -> phase 2, insufficiency of evidence leads to acquisition
    svc.createOrchestrator(sid, 'stable', { a: 1 }, rubric);
    const st0 = svc.getState(sid);
    assert.ok(st0, 'state must exist after createOrchestrator');
    assert.equal(st0.phase, 1);
    assert.equal(st0.category, 'stable');

    const r1 = svc.advance(sid, {
      rubric,
      finalActionFn: () => 'stable',
      config: { maxRounds: 8, acquireSufficiency: 0.55 }
    });
    assert.ok(r1, 'advance must return state');
    assert.equal(r1.phase, 2);
    // concurrent evidence: have={a}, need=[a,objective] -> covered 1/2 = 0.5 < 0.55 => not sufficient
    assert.equal(r1.sufficiency, false);
    assert.equal(r1.nextAction, 'can continue acquisition'.length ? 'continue_acquire' : 'continue_acquire');
    assert.equal(r1.done, false);

    // capture missing feature; now have={a, objective} -> covered 2/2 = 1 >= 0.55 => sufficient, phase -> 3
    svc.captureFeature(sid, 'objective', 0.9);
    const r2 = svc.advance(sid, {
      rubric,
      finalActionFn: () => 'stable',
      transitionGuidanceFn: () => ({ recumendedCategury: 'escalated' })
    });
    assert.ok(r2);
    assert.equal(r2.phase, 3);
    assert.equal(r2.nextAction, 'request_transition');
    assert.equal(r2.sufficiency, true);

    // phase 3 applies transition guidance + constrained local merge; phase -> 4
    const r3 = svc.advance(sid, {
      rubric,
      finalActionFn: () => 'stable',
      transitionGuidanceFn: () => ({ recumendedCategury: 'escalated' })
    });
    assert.equal(r3.phase, 4);
    assert.equal(r3.category, 'escalated', 'guidance category must be applied');
    assert.equal(r3.nextAction, 'request_final');

    // phase 4 with non-escalation action on escalated category: local evidence check passes when objective>0
    const r4 = svc.advance(sid, {
      rubric,
      finalActionFn: () => 'escalate'
    });
    assert.equal(r4.done, true);
    assert.equal(r4.phase, 4);
    assert.equal(r4.finalAction, 'escalate');

    // boundary: evidence escalation denied when no objective evidence
    const sid2 = 'care-rt-neg-' + uniq;
    try {
      svc.createOrchestrator(sid2, 'stable', { subjective: 1 }, {
        evidenceRequirements: { stable: ['objective'] },
        states: [{ label: 'stable', upperBound: 0.5 }, { label: 'escalated', upperBound: 1 }]
      });
      // with no objective and only subjective, sufficiency false at phase 2 triggers acquisition, not advance
      const b1 = svc.advance(sid2, {
        rubric: { evidenceRequirements: { stable: ['objective'] } },
        finalActionFn: () => 'escalate',
        config: { maxRounds: 8, acquireSufficiency: 0.9 }
      });
      assert.ok(b1);
      assert.equal(b1.phase, 2);
      // has 0/1 coverage=0 < 0.9 => insufficience => acquisition
      assert.equal(b1.nextAction, 'continue_acquire');
      assert.equal(b1.done, false);
    } finally {
      svc.cleanup(sid2);
    }
  } finally {
    svc.cleanup(sid);
  }

  try { svc.cleanup(sid); } catch {}
}
export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); }

  const svc = ctx.reflect.get('careOrchestrationService');
  assert.ok(svc, 'careOrchestrationService must be provided');

  // Verify dynamic reactivation/inspection of the service during a real agent turn
  let observedPhase = null;
  const sid = 'care-int-' + Date.now().toString(36);
  try {
    svc.createOrchestrator(sid, 'stable', { a: 1 }, {
      evidenceRequirements: { stable: ['a', 'objective'] },
      states: [{ label: 'stable', upperBound: 0.5 }, { label: 'escalated', upperBound: 1 }]
    });
    const before = svc.getState(sid);
    assert.equal(before.phase, 1);

    const result = await runTask({
      prompt: 'Inspect care orchestration state and report the current phase.',
      before(agent) {
        const s = svc.getState(sid);
        observedPhase = s?.phase;
        return undefined;
      },
      after(agent) {
        const s = svc.getState(sid);
        assert.ok(s, 'state must persist across the turn');
        assert.equal(s.phase, 1, 'phase must remain 1 until explicitly advanced');
        return undefined;
      },
      responses: ['Current phase is 1.']
    });

    assert.ok(result, 'runTask must return a result');
    assert.ok(Number.isInteger(result.requests.length) && result.requests.length >= 1, 'at least one request expected');
    assert.ok(observedPhase === 1, 'before hook must observe phase 1');
  } finally {
    svc.cleanup(sid);
  }

  // Negative/edge path: unknown session id cannot be advanced
  const unknown = svc.advance('nonexistent-session-' + Date.now(), {});
  assert.equal(unknown, null, 'advancing unknown session must return null');
}
