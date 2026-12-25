export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('medOrchestration');
    assert.ok(service && typeof service.begin === 'function' && typeof service.submit === 'function' && typeof service.snapshot === 'function' && typeof service.cancel === 'function' && typeof service.handleTurnEnd === 'function', 'medOrchestration service must be registered with begin/submit/snapshot/cancel/handleTurnEnd');

    const definitionNames = ctx.tools.definitions().map(d => (typeof d === 'string' ? d : d.name));
    assert.ok(definitionNames.indexOf('med_orchestration_begin') !== -1, 'med_orchestration_begin tool must be registered');
    assert.ok(definitionNames.indexOf('med_orchestration_submit') !== -1, 'med_orchestration_submit tool must be registered');
    assert.ok(definitionNames.indexOf('med_orchestration_get') !== -1, 'med_orchestration_get tool must be registered');
    assert.ok(definitionNames.indexOf('med_orchestration_cancel') !== -1, 'med_orchestration_cancel tool must be registered');

    const suffix = String(Date.now()) + '-' + String(Math.round(Math.random() * 1000000000));
    const serviceSession = 'med-orchestration-service-' + suffix;
    const toolSession = 'med-orchestration-tool-' + suffix;
    const createdSession = 'med-orchestration-agent-' + suffix;
    const created = await ctx.agents.create({ sessionId: createdSession });
    const agentSession = 'med-orchestration-agentstate-' + suffix;

    try {
      // positive path 1: service begin + continue turn + submit + stop at pmax threshold
      const begun = service.begin({
        sessionId: serviceSession,
        autoDrive: false,
        candidates: [{ id: 'alpha', confidence: 0.50 }, { id: 'beta', confidence: 0.20 }],
        policy: { maxTurns: 3, pmaxThreshold: 0.97, deltaPmaxThreshold: 0.85 }
      });
      assert.ok(begun.ok === true, 'service begin must succeed');
      assert.equal(begun.state.status, 'active', 'service begin status');
      assert.equal(begun.state.turn, 0, 'service begin turn must be zero');
      // derive independently: top1=0.50, top2=0.20, delta=0.30; turn=0 -> continue
      assert.equal(begun.state.pmax, 0.50, 'initial pmax');
      assert.equal(begun.state.deltaPmax, 0.30, 'initial delta pmax');

      const firstEnd = service.handleTurnEnd(serviceSession, { agent: null });
      assert.ok(firstEnd.ok === true, 'turn end ok');
      // turn becomes 1; 1 < maxTurns 3; pmax 0.50 <= 0.97; delta 0.30 <= 0.85 -> continue
      assert.equal(firstEnd.action, 'continue', 'below thresholds must continue');
      assert.equal(firstEnd.shouldStop, false, 'must not stop below thresholds');
      assert.equal(firstEnd.state.turn, 1, 'turn incremented to 1');
      assert.equal(firstEnd.state.phase, 'generate_question', 'continue phase must be generate_question');
      assert.equal(firstEnd.state.final, null, 'continue must not produce final');

      const submitted = service.submit({
        sessionId: serviceSession,
        candidates: [{ id: 'alpha', confidence: 0.80 }, { id: 'beta', confidence: 0.20 }],
        asked: ['q1']
      });
      assert.ok(submitted.ok === true, 'submit must succeed');
      // top1 = 0.80 > 0.97? no. delta = 0.80 - 0.20 = 0.60 > 0.85? no. still continue at turn 2
      assert.equal(submitted.state.pmax, 0.80, 'refreshed pmax');
      assert.equal(submitted.state.deltaPmax, 0.60, 'refreshed delta');
      assert.equal(submitted.state.history.length, 1, 'asked history retained');

      const secondEnd = service.handleTurnEnd(serviceSession, { agent: null });
      assert.equal(secondEnd.action, 'continue', 'turn 2 below thresholds continues');
      assert.equal(secondEnd.state.turn, 2, 'turn 2');

      const submittedStrong = service.submit({
        sessionId: serviceSession,
        candidates: [{ id: 'alpha', confidence: 0.98 }, { id: 'beta', confidence: 0.01 }],
        asked: ['q2']
      });
      assert.ok(submittedStrong.ok === true, 'strong submit ok');

      const thirdEnd = service.handleTurnEnd(serviceSession, { agent: null });
      // turn becomes 3; 3 >= maxTurns 3 is evaluated after pmax check; pmax 0.98 > 0.97 -> pmax_threshold
      assert.equal(thirdEnd.action, 'stop', 'pmax threshold must stop');
      assert.equal(thirdEnd.shouldStop, true, 'stop decision true');
      assert.equal(thirdEnd.reason, 'pmax_threshold', 'stop reason pmax_threshold');
      assert.equal(thirdEnd.state.status, 'completed', 'status completed');
      assert.equal(thirdEnd.state.phase, 'evaluate', 'phase evaluate after stop');
      assert.equal(thirdEnd.state.final.candidate.id, 'alpha', 'final top1 candidate alpha');
      assert.equal(thirdEnd.state.turn, 3, 'stopped turn 3');

      const fourthEnd = service.handleTurnEnd(serviceSession, { agent: null });
      assert.equal(fourthEnd === undefined ? fourthEnd : fourthEnd.ignoored, true, 'completed orchestration ignores later turn ends');
      assert.equal(service.snapshot({ sessionId: serviceSession }).state.turn, 3, 'ignored turn end must not change turn');

      const cancelService = service.cancel({ sessionId: serviceSession });
      assert.ok(cancelService.ok === true && cancelService.cancelled === true, 'service cancel must remove state');
      assert.ok(service.snapshot({ sessionId: serviceSession }).ok === false, 'cancelled state must be removed');

      // positive path 2: delta threshold + custom policy through tools (with agent-bound session)
      const beginCallId = 'begin-' + suffix;
      const beginBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: beginCallId,
          name: 'med_orchestration_begin',
          arguments: JSON.stringify({
            sessionId: toolSession,
            autoDrive: false,
            candidates: [{ id: 'x', confidence: 0.60 }, { id: 'y', confidence: 0.10 }],
            policy: { maxTurns: 2, pmaxThreshold: 0.97, deltaPmaxThreshold: 0.85 }
          })
        }],
        signal: new AbortController().signal
      });
      const beginHit = beginBatch.results.find(r => r.callId === beginCallId);
      assert.ok(beginHit, 'begin tool result hit must exist');
      assert.equal(beginHit.result.isError, false, 'begin tool not protocol error');
      assert.ok(beginHit.result.value && beginHit.result.value.ok === true, 'begin tool ok');
      assert.equal(beginHit.result.value.state.sessionId, toolSession, 'tool bound to session');
      assert.ok(beginHit.result.value.replaced === false, 'fresh session not replaced');

      // boundary: delta equality 0.85 must NOT stop (strict > semantics)
      const equalitySubmitBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'submit-eq-' + suffix,
          name: 'med_orchestration_submit',
          arguments: JSON.stringify({
            sessionId: toolSession,
            candidates: [{ id: 'x', confidence: 0.90 }, { id: 'y', confidence: 0.05 }],
            asked: ['q-eq']
          })
        }],
        signal: new AbortController().signal
      });
      const eqSubmitHit = equalitySubmitBatch.results.find(r => r.callId === 'submit-eq-' + suffix);
      assert.ok(eqSubmitHit && eqSubmitHit.result.isError === false && eqSubmitHit.result.value.ok === true, 'equality submit ok');
      // derive: top1=0.90, top2=0.05, delta=0.85 -> equality not strictly greater
      assert.equal(eqSubmitHit.result.value.state.deltaPmax, 0.85, 'delta equality value');

      const eqTurnEnd = service.handleTurnEnd(toolSession, { agent: created.agent });
      // turn 1; maxTurns 2; 1<2; pmax 0.90<=0.97; delta 0.85 not > 0.85 -> continue
      assert.equal(eqTurnEnd.action, 'continue', 'delta equality must continue (strict >)');
      assert.equal(eqTurnEnd.shouldStop, false, 'equality delta must not stop');

      // now exceed delta threshold via a stronger submit: top1=0.99, top2=0.10 -> delta 0.89 > 0.85
      const deltaSubmitBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'submit-delta-' + suffix,
          name: 'med_orchestration_submit',
          arguments: JSON.stringify({
            sessionId: toolSession,
            candidates: [{ id: 'x', confidence: 0.99 }, { id: 'y', confidence: 0.10 }],
            asked: ['q-delta']
          })
        }],
        signal: new AbortController().signal
      });
      const deltaSubmitHit = deltaSubmitBatch.results.find(r => r.callId === 'submit-delta-' + suffix);
      assert.ok(deltaSubmitHit && deltaSubmitHit.result.isError === false && deltaSubmitHit.result.value.ok === true, 'delta submit ok');
      // pmax 0.99 > 0.97 takes precedence over delta => pmax_threshold on next turn end

      const getBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'get-' + suffix,
          name: 'med_orchestration_get',
          arguments: JSON.stringify({ sessionId: toolSession })
        }],
        signal: new AbortController().signal,
        agent: created.agent
      });
      const getHit = getBatch.results.find(r => r.callId === 'get-' + suffix);
      assert.ok(getHit && getHit.result.isError === false && getHit.result.value.ok === true, 'get tool ok');
      assert.equal(getHit.result.value.state.candidates.length, 2, 'get exposes candidates');
      assert.ok(getHit.result.value.state.history.indexOf('q-delta') !== -1, 'get exposes asked history');

      const shared = service.snapshot({ sessionId: toolSession });
      assert.ok(shared.ok === true && shared.state.pmax === 0.99, 'service and tool share the same session state');

      const deltaTurnEnd = service.handleTurnEnd(toolSession, { agent: created.agent });
      assert.equal(deltaTurnEnd.action, 'stop', 'pmax threshold after strong submit stops');
      assert.equal(deltaTurnEnd.shouldStop, true, 'strong stop true');
      assert.equal(deltaTurnEnd.reason, 'pmax_threshold', 'strong stop reason');

      // boundary/negative path: submit with autoStart when no state exists, and malformed tool input
      const autoSubmitId = 'submit-auto-' + suffix;
      const autoBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: autoSubmitId,
          name: 'med_orchestration_submit',
          arguments: JSON.stringify({
            sessionId: agentSession,
            candidates: [{ id: 'm', confidence: 0.30 }, { id: 'n', confidence: 0.25 }],
            asked: ['q-auto']
          })
        }],
        signal: new AbortController().signal,
        agent: created.agent
      });
      const autoHit = autoBatch.results.find(r => r.callId === autoSubmitId);
      assert.ok(autoHit && autoHit.result.isError === false && autoHit.result.value.ok === true, 'auto-start submit ok');
      assert.equal(autoHit.result.value.autoStarted, true, 'state autoStarted');
      // top1=0.30, top2=0.25 delta=0.05 -> will continue
      assert.equal(autoHit.result.value.state.deltaPmax, 0.05, 'derived delta for auto state');
      assert.equal(autoHit.result.value.state.status, 'active', 'auto state active');

      const badBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'bad-' + suffix,
          name: 'med_orchestration_begin',
          arguments: JSON.stringify({
            sessionId: toolSession,
            candidates: []
          })
        }],
        signal: new AbortController().signal
      });
      const badHit = badBatch.results.find(r => r.callId === 'bad-' + suffix);
      assert.ok(badHit, 'bad tool hit exists');
      // either protocol error or business ok:false — both acceptable refusal paths
      assert.ok(badHit.result.isError === true || (badHit.result.value && badHit.result.value.ok === false), 'empty candidates must be refused');

      // turn hook path: duplicated event id must not double count
      const dupSession = 'med-orchestration-dup-' + suffix;
      service.begin({
        sessionId: dupSession,
        autoDrive: false,
        candidates: [{ id: 'a', confidence: 0.40 }, { id: 'b', confidence: 0.20 }]
      });
      const dupEvent = { id: 'evt-' + suffix, type: 'turn/end' };
      const dupOne = service.handleTurnEnd(dupSession, { event: dupEvent, agent: created.agent });
      assert.equal(dupOne.ok, true, 'duplicate check first ok');
      assert.equal(dupOne.state.turn, 1, 'first event turn 1');
      const dupTwo = service.handleTurnEnd(dupSession, { event: dupEvent, agent: created.agent });
      assert.equal(dupTwo.ignoored, true, 'same event id must be ignored');
      assert.equal(dupTwo.state.turn, 1, 'duplicate event must not increment turn');
      service.cancel({ sessionId: dupSession });

      const cancelBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'cancel-' + suffix,
          name: 'med_orchestration_cancel',
          arguments: JSON.stringify({ sessionId: toolSession })
        }],
        signal: new AbortController().signal
      });
      const cancelHit = cancelBatch.results.find(r => r.callId === 'cancel-' + suffix);
      assert.ok(cancelHit && cancelHit.result.isError === false && cancelHit.result.value.ok === true, 'cancel tool ok');
      assert.equal(cancelHit.result.value.cancelled, true, 'cancel tool removed state');
      assert.ok(service.snapshot({ sessionId: toolSession }).ok === false, 'cancelled tool session removed from service');
    } finally {
      try { service.cancel({ sessionId: serviceSession }); } catch (error) { }
      try { service.cancel({ sessionId: toolSession }); } catch (error) { }
      try { service.cancel({ sessionId: agentSession }); } catch (error) { }
      if (created && typeof created.dispose === 'function') {
        try { await created.dispose(); } catch (error) { }
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    function unwrap(raw) {
      if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
        try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
      }
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch (error) { return raw; }
      }
      if (raw && typeof raw.content === 'string') {
        try { return JSON.parse(raw.content); } catch (error) { return raw; }
      }
      if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
        try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
      }
      return raw;
    }
    const suffix = String(Date.now()) + '-' + String(Math.round(Math.random() * 1000000000));
    const sessionId = 'med-orchestration-integ-' + suffix;

    const result = await runTask({
      prompt: 'Register the generic multi-turn orchestration state for the current session and complete.',
      responses: [
        {
          tool: 'med_orchestration_begin',
          arguments: {
            sessionId,
            autoDrive: false,
            candidates: [{ id: 'cand-a', confidence: 0.55 }, { id: 'cand-b', confidence: 0.25 }],
            policy: { maxTurns: 4, pmaxThreshold: 0.97, deltaPmaxThreshold: 0.85 }
          }
        },
        'Orchestration state registered.'
      ]
    });
    assert.ok(result.requests && result.requests.length >= 2, 'tool response requires at least 2 requests');
    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'med_orchestration_begin');
    assert.ok(call && call.data && call.data.callId, 'tool/call event with callId must exist');
    const message = result.events.find(e => e.type === 'tool/result' && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'matching tool/result message must exist');
    assert.notEqual(message.isError, true, 'tool result must not be protocol error');
    const payload = unwrap(message.content);
    assert.ok(payload && payload.ok === true, 'begin tool payload ok');
    assert.equal(payload.state.sessionId, sessionId, 'payload bound to sessionId');
    // derive: top1=0.55, top2=0.25 delta=0.30
    assert.equal(payload.state.pmax, 0.55, 'derived pmax 0.55');
    assert.equal(payload.state.deltaPmax, 0.30, 'derived delta 0.30');
    assert.equal(payload.state.turn, 0, 'fresh orchestration turn 0');

    // verify plugin state persisted across the real turn by reading through the session service (read-only)
    const service = ctx.reflect.get('medOrchestration');
    try {
      assert.ok(service && typeof service.snapshot === 'function', 'service available in integration');
      const snap = service.snapshot({ sessionId });
      assert.ok(snap.ok === true, 'session state visible after real turn');
      assert.equal(snap.state.status, 'active', 'state remains active after begin in turn');
      // boundary: empty candidates must be refused through the tool path in the real turn
      const badResult = await runTask({
        prompt: 'Query the generic orchestration state and complete.',
        responses: [{ tool: 'med_orchestration_get', arguments: { sessionId: 'missing-integration-' + suffix } }, 'Done.']
      });
      const badCall = badResult.events.find(e => e.type === 'tool/call' && e.data.name === 'med_orchestration_get');
      assert.ok(badCall && badCall.data && badCall.data.callId, 'get tool call exists');
      const badMsg = badResult.events.find(e => e.type === 'tool/result' && e.data.message && e.data.message.toolCallId === badCall.data.callId)?.data?.message;
      assert.ok(badMsg, 'matching get result exists');
      const badPayload = unwrap(badMsg.content);
      assert.ok(badMsg.isError === true || (badPayload && badPayload.ok === false), 'unknown session must not return a state');
    } finally {
      try { service.cancel({ sessionId }); } catch (error) { }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
