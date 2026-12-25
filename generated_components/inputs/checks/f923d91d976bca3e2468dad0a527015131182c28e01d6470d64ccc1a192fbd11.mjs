function makeGraphBatch(prefix, token, mods, policyVersion) {
  const graphs = [];
  let index = 0;
  // 5 modalities * 8 groups per modality * 8 retained edges per group = 320 edges and 40 groups.
  // Each modality contributes 64 edges = 20% of 320, exactly the PsychEval floor.
  for (const mod of mods) {
    for (let g = 0; g < 8; g += 1) {
      const edges = [];
      for (let e = 0; e < 8; e += 1) {
        edges.push({ from: 'a', to: 'b-' + e, weight: 1 });
      }
      graphs.push({
        graphId: prefix + '-g-' + token + '-' + index,
        clientId: prefix + '-c-' + token + '-' + index,
        groupId: prefix + '-gp-' + token + '-' + index,
        modity: mod,
        policyVersion,
        edges
      });
      index += 1;
    }
  }
  return graphs;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('psyevoOrchestration');
  assert.ok(service, 'psyevoOrchestration service must be registered');
  await service.waitIdle();

  const token = globalThis.crypto.randomUUID();
  const MODS = ['cbt', 'bt', 'het', 'pdt', 'pmt'];
  const initial = service.getState();
  assert.ok(initial && initial.policy, 'orchestration state/policy unavailable');
  assert.equal(initial.policy.preferencePairs, 320, 'paper default preferencePairs must be 320');
  assert.equal(initial.policy.minGroups, 32, 'paper default minGroups must be 32');
  assert.equal(initial.policy.modalityFloor, 0.2, 'paper default modalityFloor must be 0.2');
  assert.equal(initial.policy.modalities.length, 5, 'five modalities must be configured');
  for (const mod of MODS) {
    assert.equal(initial.policy.modalities.includes(mod), true, 'missing modality ' + mod);
  }
  const activeBefore = initial.activeAdapterId;

  const bufferBeforeBad = service.getState().bufferGraphIds.length;
  const emptyGraph = {
    graphId: 'chk-empty-' + token,
    clientId: 'chk-empty-client-' + token,
    groupId: 'chk-empty-group-' + token,
    modity: MODS[0],
    policyVersion: 'base',
    edges: []
  };
  const emptyResult = service.ingestGraph(emptyGraph);
  assert.equal(emptyResult.accepted, false, 'empty graph must be rejected');
  const mismatchGraph = {
    graphId: 'chk-mismatch-' + token,
    clientId: 'chk-mismatch-client-' + token,
    groupId: 'chk-mismatch-group-' + token,
    modity: MODS[0],
    policyVersion: 'base',
    edges: [{ from: 'a', to: 'b', weight: 1 }],
    edgeCount: 999
  };
  const mismatchResult = service.ingestGraph(mismatchGraph);
  assert.equal(mismatchResult.accepted, false, 'edgeCount mismatch must be rejected');
  assert.equal(service.getState().bufferGraphIds.length, bufferBeforeBad, 'rejected graphs must not enter the buffer');

  let previousPorts = null;
  const calls = { optimize: [], validate: [] };
  const candidateAccepted = 'chk-version-accepted-' + token;
  const candidateRejected = 'chk-version-rejected-' + token;
  const candidateException = 'chk-version-exception-' + token;
  const liveSessionId = 'chk-live-' + token;

  try {
    const firstRegistration = service.registerBackends({
      optimize: async (input) => {
        calls.optimize.push(input);
        return { checkpointerId: candidateAccepted };
      },
      validate: async (input) => {
        calls.validate.push(input);
        return { accepted: true };
      }
    });
    previousPorts = firstRegistration.previous;

    const live = service.beginSession(liveSessionId);
    assert.equal(live.adapterId, activeBefore, 'session start must capture the active adapter identifier');

    let preIndex = 0;
    while (service.getState().completedSinceAttempt < 4) {
      const r = await service.completeSession('chk-pre-' + token + '-' + preIndex);
      preIndex += 1;
      assert.equal(r.status, 'not-eligible', 'completed sessions below five must not be update-eligible');
    }
    assert.equal(calls.optimize.length, 0, 'no optimize call before eligibility');
    const noBatch = await service.completeSession('chk-pre-' + token + '-' + preIndex);
    assert.equal(noBatch.status, 'no-admissible-batch', 'fifth completed session must wait for an admissible batch');
    assert.equal(service.getState().completedSinceAttempt, 5, 'eligibility count must stay at five while waiting for a batch');
    assert.equal(calls.optimize.length, 0, 'no admissible batch means no optimize call');
    assert.equal(service.getState().bufferGraphIds.length, 0, 'empty buffer must remain empty when no batch is admissible');

    const batch1 = makeGraphBatch('chk-acc', token, MODS, activeBefore === null ? 'base' : activeBefore);
    for (const graph of batch1) {
      const ing = service.ingestGraph(graph);
      assert.equal(ing.accepted, true, ing.reason || 'admissible batch graph must be accepted');
    }
    assert.equal(service.getState().bufferGraphIds.length, 40, 'forty candidate groups must be buffered');
    const dup = service.ingestGraph(batch1[0]);
    assert.equal(dup.accepted, false, 'duplicate graph must be rejected');
    assert.equal(service.getState().bufferGraphIds.length, 40, 'duplicate must not change the buffer');

    const acceptSessionId = 'chk-accept-end-' + token;
    const accepted = await service.completeSession(acceptSessionId);
    assert.equal(accepted.status, 'accepted', accepted.reason || 'admissible batch with accepted validation must advance the active adapter');
    assert.equal(accepted.parentAdapterId, activeBefore, 'update parent must be the previously active version');
    assert.equal(accepted.activeAdapterId, candidateAccepted, 'accepted candidate must become active');
    assert.equal(accepted.edgeTotal, 320, 'accepted batch total must be 320 retained preference edges');
    assert.equal(accepted.groupCount, 40, 'accepted batch must contain 40 candidate groups');
    for (const mod of MODS) {
      assert.equal(accepted.modityCounts[mod], 64, mod + ' must contribute 64 edges = 20 percent of 320');
    }

    assert.equal(calls.optimize.length, 1, 'exactly one optimize call is expected for the accepted update');
    assert.equal(calls.validate.length, 1, 'exactly one validate call is expected for the accepted update');
    assert.equal(calls.optimize[0].sessionId, acceptSessionId, 'optimize must be associated with the session boundary');
    assert.equal(calls.optimize[0].parentAdapterId, activeBefore, 'optimize parent must equal the captured active version');
    assert.equal(calls.optimize[0].selection.edgeTotal, 320, 'selection edge total must be 320');
    assert.equal(calls.optimize[0].selection.groupCount, 40, 'selection group count must be 40');
    assert.equal(calls.optimize[0].selection.graphIds.length, 40, 'selection must include 40 graph ids');
    assert.equal(Array.isArray(calls.optimize[0].batch), true, 'frozen batch must be an array');
    assert.equal(calls.optimize[0].batch.length, 40, 'frozen batch must contain 40 graphs');
    let batchEdges = 0;
    for (const graph of calls.optimize[0].batch) batchEdges += graph.edges.length;
    assert.equal(batchEdges, 320, 'frozen batch edges must sum to 320');
    for (const mod of MODS) {
      assert.equal(calls.optimize[0].selection.modityCounts[mod], 64, 'selection modality count for ' + mod + ' must be 64');
    }
    assert.equal(calls.validate[0].candidateCheckpointId, candidateAccepted, 'validation must receive the candidate checkpoint');
    assert.equal(calls.validate[0].parentAdapterId, activeBefore, 'validation parent must equal the prior active version');
    assert.equal(service.getState().activeAdapterId, candidateAccepted, 'state active adapter must advance on acceptance');
    assert.equal(service.getState().bufferGraphIds.length, 0, 'accepted batch must be consumed from the buffer');

    const liveAfter = service.getSessionAdapter(liveSessionId);
    assert.equal(liveAfter.captured, true, 'live session must still be tracked');
    assert.equal(liveAfter.adapterId, activeBefore, 'later acceptance must not change an already-started session identifier');
    const nextBegin = service.beginSession('chk-next-after-accept-' + token);
    assert.equal(nextBegin.adapterId, candidateAccepted, 'a new session must capture the newly accepted active adapter');

    service.registerBackends({
      optimize: async (input) => {
        calls.optimize.push(input);
        return { checkpointerId: candidateRejected };
      },
      validate: async (input) => {
        calls.validate.push(input);
        return { accepted: false, reason: 'runtime-rejected' };
      }
    });
    const batch2 = makeGraphBatch('chk-rej', token, MODS, candidateAccepted);
    for (const graph of batch2) {
      const ing = service.ingestGraph(graph);
      assert.equal(ing.accepted, true, ing.reason || 'second admissible batch graph must be accepted');
    }
    assert.equal(service.getState().bufferGraphIds.length, 40, 'second batch must be buffered before completion');
    for (let i = 0; i < 4; i += 1) {
      const r = await service.completeSession('chk-rej-pre-' + token + '-' + i);
      assert.equal(r.status, 'not-eligible', 'rejection scenario sessions below five must not attempt update');
    }
    const rejected = await service.completeSession('chk-rej-end-' + token);
    assert.equal(rejected.status, 'rejected', rejected.reason || 'validation rejection must be reported as rejected');
    assert.equal(rejected.reason, 'runtime-rejected', 'rejection reason must be preserved');
    assert.equal(service.getState().activeAdapterId, candidateAccepted, 'validation rejection must retain the previous active adapter');
    assert.equal(calls.optimize.length, 2, 'rejection attempt must have invoked optimize once more');
    assert.equal(calls.validate.length, 2, 'rejection attempt must have invoked validate once more');
    assert.equal(calls.validate[1].candidateCheckpointId, candidateRejected, 'validate must receive the rejected candidate checkpoint');
    assert.equal(calls.optimize[1].parentAdapterId, candidateAccepted, 'rejected update parent must be the current active adapter');
    assert.equal(service.getState().completedSinceAttempt, 0, 'a real update attempt must reset the eligibility counter');
    const restored = service.getState().bufferGraphIds;
    assert.equal(restored.length, 40, 'all reserved graphs must be restored after rejection');
    const restoredSet = new Set(restored);
    for (const graph of batch2) {
      assert.equal(restoredSet.has(graph.graphId), true, 'restored graph missing after rejection: ' + graph.graphId);
    }

    service.registerBackends({
      optimize: async (input) => {
        calls.optimize.push(input);
        return { checkpointerId: candidateException };
      },
      validate: async (input) => {
        calls.validate.push(input);
        throw Error('runtime-backend-down');
      }
    });
    for (let i = 0; i < 4; i += 1) {
      const r = await service.completeSession('chk-exc-pre-' + token + '-' + i);
      assert.equal(r.status, 'not-eligible', 'exception scenario sessions below five must not attempt update');
    }
    const exceptionResult = await service.completeSession('chk-exc-end-' + token);
    assert.equal(exceptionResult.status, 'exception', 'validation exception must be isolated and reported');
    assert.ok(typeof exceptionResult.reason === 'string' && exceptionResult.reason.includes('runtime-backend-down'), 'validation exception reason must be preserved');
    assert.equal(service.getState().activeAdapterId, candidateAccepted, 'validation exception must retain the previous active adapter');
    assert.equal(service.getState().completedSinceAttempt, 0, 'failed attempt must reset the eligibility counter');
    assert.equal(calls.optimize.length, 3, 'exception attempt must have invoked optimize once more');
    assert.equal(calls.validate.length, 3, 'exception attempt must have invoked validate once more');
    assert.equal(calls.validate[2].candidateCheckpointId, candidateException, 'exception validate must receive the candidate checkpoint');
    const restoredAfterException = service.getState().bufferGraphIds;
    assert.equal(restoredAfterException.length, 40, 'all reserved graphs must be restored after exception');
    const restoredAfterExceptionSet = new Set(restoredAfterException);
    for (const graph of batch2) {
      assert.equal(restoredAfterExceptionSet.has(graph.graphId), true, 'restored graph missing after exception: ' + graph.graphId);
    }
  } finally {
    if (previousPorts !== null) {
      service.registerBackends({ optimize: previousPorts.optimize, validate: previousPorts.validate });
    }
    await service.waitIdle();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('psyevoOrchestration');
  assert.ok(service, 'psyevoOrchestration service must be registered');
  await service.waitIdle();
  const token = globalThis.crypto.randomUUID();
  const before = service.getState();

  const result = await runTask({
    prompt: 'Complete a short normal turn for orchestration session-boundary verification ' + token,
    responses: ['Integration session-boundary confirmation.']
  });
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must issue at least one model request');

  await service.waitIdle();
  const after = service.getState();
  assert.equal(after.completedSessions, before.completedSessions + 1, 'a real completed session must advance completed session count by one');
  assert.equal(after.completedSinceAttempt, before.completedSinceAttempt + 1, 'a real completed session must advance the eligibility counter by one');
  assert.equal(after.activeAdapterId, before.activeAdapterId, 'one premature session completion must not advance the active adapter');
  assert.equal(after.bufferGraphIds.length, before.bufferGraphIds.length, 'one premature session completion must not consume the evidence buffer');
}
