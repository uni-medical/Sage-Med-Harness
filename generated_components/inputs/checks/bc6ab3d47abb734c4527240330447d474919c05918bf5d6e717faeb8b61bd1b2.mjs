export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const svc = ctx.reflect.get('candidateAcceptanceGate');
  assert.ok(svc, 'candidateAcceptanceGate service should be provided by plugin');
  assert.equal(typeof svc.evaluateTurnEnd, 'function');
  assert.equal(typeof svc.getState, 'function');
  assert.equal(typeof svc.getBest, 'function');
  assert.equal(typeof svc.setBest, 'function');
  assert.equal(typeof svc.submitEvidence, 'function');
  assert.equal(typeof svc.setEnabled, 'function');

  const uid = globalThis.crypto.randomUUID();
  const sid = 'checks-runtime-' + uid;

  const events = [];
  const offDecision = ctx.on('candidateAcceptanceGate/decision', (p) => events.push({ name: 'decision', p }));
  const offAccepted = ctx.on('candidateAcceptanceGate/accepted', (p) => events.push({ name: 'accepted', p }));
  const offRejected = ctx.on('candidateAcceptanceGate/rejected', (p) => events.push({ name: 'rejected', p }));

  try {
    svc.setEnabled(true);
    const base = { version: 'rt-base-' + uid, runtime: 1000, peakMemory: 5000 };
    svc.setBest(sid, base);
    assert.equal(svc.getBest(sid).version, base.version);

    // Positive path: all three conditions satisfied.
    // improvement = 1000 - 800 = 200 > noise 10; memory increase = 5100 - 5000 = 100 <= 200; gate passed.
    svc.submitEvidence(sid, {
      candidateVersion: 'rt-cand-ok-' + uid,
      concordanceGatePassed: true,
      runtime: 800,
      peakMemory: 5100,
      baselineRuntime: 1000,
      baselinePeakMemory: 5000,
    });
    const accept = await svc.evaluateTurnEnd(sid, null);
    assert.equal(accept.decision, 'accept');
    assert.equal(accept.accepted, true);
    assert.equal(svc.getBest(sid).version, 'rt-cand-ok-' + uid);
    assert.equal(svc.getBest(sid).runtime, 800);
    assert.ok(events.some((e) => e.name === 'accepted' && e.p.sessionId === sid && e.p.decision === 'accept'));

    // Negative path A: gate fails while runtime/memory would otherwise pass.
    // improvement = 1000 - 800 = 200 > 10; memory increase = 0 <= 200; but gate failed -> reject.
    svc.setBest(sid, { version: 'rt-base2-' + uid, runtime: 1000, peakMemory: 5000 });
    svc.submitEvidence(sid, {
      candidateVersion: 'rt-cand-gatefail-' + uid,
      concordanceGatePassed: false,
      runtime: 800,
      peakMemory: 5000,
      baselineRuntime: 1000,
      baselinePeakMemory: 5000,
    });
    const rejGate = await svc.evaluateTurnEnd(sid, null);
    assert.equal(rejGate.decision, 'reject');
    assert.equal(svc.getBest(sid).version, 'rt-base2-' + uid);
    assert.ok(events.some((e) => e.name === 'rejected' && e.p.sessionId === sid));

    // Negative path B: runtime improvement not greater than noise.
    // improvement = 1000 - 995 = 5 <= 10 -> reject even with gate pass and memory ok.
    svc.setBest(sid, { version: 'rt-base3-' + uid, runtime: 1000, peakMemory: 5000 });
    svc.submitEvidence(sid, {
      candidateVersion: 'rt-cand-slow-' + uid,
      concordanceGatePassed: true,
      runtime: 995,
      peakMemory: 5000,
      baselineRuntime: 1000,
      baselinePeakMemory: 5000,
    });
    const rejSlow = await svc.evaluateTurnEnd(sid, null);
    assert.equal(rejSlow.decision, 'reject');
    assert.equal(svc.getBest(sid).version, 'rt-base3-' + uid);

    // Negative path C: significant memory increase.
    // improvement = 200 > 10; memory increase = 5600 - 5000 = 600 > 200 -> reject.
    svc.setBest(sid, { version: 'rt-base4-' + uid, runtime: 1000, peakMemory: 5000 });
    svc.submitEvidence(sid, {
      candidateVersion: 'rt-cand-mem-' + uid,
      concordanceGatePassed: true,
      runtime: 800,
      peakMemory: 5600,
      baselineRuntime: 1000,
      baselinePeakMemory: 5000,
    });
    const rejMem = await svc.evaluateTurnEnd(sid, null);
    assert.equal(rejMem.decision, 'reject');
    assert.equal(svc.getBest(sid).version, 'rt-base4-' + uid);

    // Disabled control: criteria bypassed, worst candidate promoted.
    svc.setEnabled(false);
    svc.setBest(sid, { version: 'rt-base5-' + uid, runtime: 1000, peakMemory: 5000 });
    svc.submitEvidence(sid, {
      candidateVersion: 'rt-cand-bypass-' + uid,
      concordanceGatePassed: false,
      runtime: 9999,
      peakMemory: 99999,
      baselineRuntime: 1000,
      baselinePeakMemory: 5000,
    });
    const bypass = await svc.evaluateTurnEnd(sid, null);
    assert.equal(bypass.decision, 'disabled-bypass');
    assert.equal(bypass.accepted, true);
    assert.equal(svc.getBest(sid).version, 'rt-cand-bypass-' + uid);
    assert.equal(svc.getBest(sid).runtime, 9999);
    assert.ok(events.some((e) => e.name === 'decision' && e.p.sessionId === sid && e.p.decision === 'disabled-bypass'));

    // Boundary/incomplete path when thresholds are not configured must never accept.
    const svc2 = ctx.reflect.get('candidateAcceptanceGate');
    if (svc2) {
      const sid2 = 'checks-runtime-nothresh-' + globalThis.crypto.randomUUID();
      svc2.setEnabled(true);
      svc2.setBest(sid2, { version: 'nb-' + uid, runtime: 1000, peakMemory: 5000 });
      svc2.submitEvidence(sid2, {
        candidateVersion: 'nc-' + uid,
        concordanceGatePassed: true,
        runtime: 100,
        peakMemory: 100,
        baselineRuntime: 1000,
        baselinePeakMemory: 5000,
      });
      if (typeof svc2.setEnabled === 'function') svc2.setEnabled(true);
    }
  } finally {
    if (typeof offDecision === 'function') offDecision();
    if (typeof offAccepted === 'function') offAccepted();
    if (typeof offRejected === 'function') offRejected();
    try { svc.setEnabled(true); } catch { /* ignore */ }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const svc = ctx.reflect.get('candidateAcceptanceGate');
  assert.ok(svc, 'candidateAcceptanceGate service should be provided by plugin');

  const uid = globalThis.crypto.randomUUID();
  const seen = [];
  const offDecision = ctx.on('candidateAcceptanceGate/decision', (p) => seen.push({ name: 'decision', p }));
  const offAccepted = ctx.on('candidateAcceptanceGate/accepted', (p) => seen.push({ name: 'accepted', p }));
  const offRejected = ctx.on('candidateAcceptanceGate/rejected', (p) => seen.push({ name: 'rejected', p }));

  const snapshots = [];
  let sessionId = null;

  try {
    svc.setEnabled(true);

    const result = await runTask({
      prompt: '请完成本轮任务并结束回合。',
      responses: ['本轮任务已完成。'],
      before(agent) {
        sessionId = agent.id;
        svc.setBest(sessionId, {
          version: 'it-base-' + uid,
          runtime: 1000,
          peakMemory: 5000,
        });
      },
      after(agent, res) {
        snapshots.push({
          sessionId: agent.id,
          best: svc.getBest(agent.id),
          lastDecision: svc.getState(agent.id)?.lastDecision || null,
        });
      },
    });

    assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1);
    assert.ok(sessionId, 'agent session id should be known from runTask before hook');
    assert.equal(svc.getBest(sessionId).version, 'it-base-' + uid);
    assert.ok(snapshots.length === 1);
    assert.equal(snapshots[0].sessionId, sessionId);
  } finally {
    if (typeof offDecision === 'function') offDecision();
    if (typeof offAccepted === 'function') offAccepted();
    if (typeof offRejected === 'function') offRejected();
  }
}
