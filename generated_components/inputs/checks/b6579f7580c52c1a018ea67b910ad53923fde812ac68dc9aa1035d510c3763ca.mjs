const SERVICE_NAME = 'macdHumanCollabOrchestrator';
const EVENT_PREFIX = 'macdHumanCollabOrchestrator';
const TOOL_NAME = 'macd_human_collab_orchestrate';

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_) { return raw; }
  }
  return raw;
}

function listenTo(ctx, eventSuffix, bucket, got, disposers) {
  const off = ctx.on(EVENT_PREFIX + '/' + eventSuffix, (payload) => {
    got[bucket].push(payload);
  }, { global: true });
  if (typeof off === 'function') disposers.push(off);
  else if (off && typeof off.dispose === 'function') disposers.push(() => off.dispose());
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
    assert.ok(definitions.some((definition) => definition && definition.name === TOOL_NAME), 'orchestration tool must be registered');

    const svc = await ctx.reflect.get(SERVICE_NAME);
    assert.ok(svc, 'orchestration service must be registered');
    assert.equal(typeof svc.begin, 'function');
    assert.equal(typeof svc.advanc, 'function');
    assert.equal(typeof svc.status, 'function');
    assert.equal(typeof svc.clear, 'function');

    const suffix = globalThis.crypto.randomUUID();
    const sidConsensus = 'macd-collab-runtime-consensus-' + suffix;
    const sidLoop = 'macd-collab-runtime-loop-' + suffix;
    const sidReject = 'macd-collab-runtime-reject-' + suffix;
    const sidMissing = 'macd-collab-runtime-missing-' + suffix;

    const caseConsensus = 'Synthetic case: consensus path with no real patient data.';
    const knowledgeConsensus = 'Synthetic self-learned knowledge: consensus feature.';
    const agreedDiagnosis = 'Synthetic consensus diagnosis from round one.';
    const consensusConflicts = 'Anonymous opinion A; Anonymous opinion B; Anonymous opinion C';

    const caseLoop = 'Synthetic case: loop path with no real patient data.';
    const knowledgeLoop = 'Synthetic self-learned knowledge: loop feature.';
    const conflictRoundOne = 'Anonymous conflicting opinion A; Anonymous conflicting opinion B';
    const diffReport = 'Synthetic objective difference report: clinical feature K differs between conflicting opinions.';
    const conflictFinal = 'Anonymous final-round opinion A; Anonymous final-round opinion B';

    const got = { round: [], diff: [], handoff: [] };
    const disposers = [];

    try {
      listenTo(ctx, 'round-request', 'round', got, disposers);
      listenTo(ctx, 'diff-report-request', 'diff', got, disposers);
      listenTo(ctx, 'handoff', 'handoff', got, disposers);

      const consensusBegin = await svc.begin({
        sessionId: sidConsensus,
        caseText: caseConsensus,
        selfLearnedKnowledge: knowledgeConsensus,
        maxRounds: 2
      });
      assert.equal(consensusBegin.ok, true, consensusBegin.reason);
      assert.equal(consensusBegin.action, 'started');
      assert.equal(consensusBegin.round, 1);
      assert.equal(consensusBegin.nextRoundTrigger, false);
      assert.equal(consensusBegin.finalOutput, null);

      const consensusRoundEvents = got.round.filter((payload) => payload && payload.sessionId === sidConsensus);
      assert.equal(consensusRoundEvents.length, 1, 'begin must emit exactly one round-request');
      assert.equal(consensusRoundEvents[0].round, 1);
      assert.equal(consensusRoundEvents[0].maxRounds, 2);
      assert.equal(consensusRoundEvents[0].caseText, caseConsensus);
      assert.equal(consensusRoundEvents[0].selfLearnedKnowledge, knowledgeConsensus);

      const consensusOut = await svc.advanc({
        sessionId: sidConsensus,
        round: 1,
        consensState: true,
        diagnosisResults: consensusConflicts,
        agreedDiagnosis: agreedDiagnosis
      });
      assert.equal(consensusOut.ok, true, consensusOut.reason);
      assert.equal(consensusOut.action, 'stop-consensus');
      assert.equal(consensusOut.nextRoundTrigger, false);
      assert.equal(consensusOut.diffReportRequired, false);
      assert.equal(consensusOut.diffReportPayload, null);
      assert.equal(consensusOut.stopHandoffEvent, null);
      assert.equal(consensusOut.finalOutput, agreedDiagnosis);

      assert.equal(got.diff.filter((payload) => payload && payload.sessionId === sidConsensus).length, 0, 'consensus must not request a difference report');
      assert.equal(got.handoff.filter((payload) => payload && payload.sessionId === sidConsensus).length, 0, 'consensus must not hand off to human physicians');
      assert.equal(got.round.filter((payload) => payload && payload.sessionId === sidConsensus).length, 1, 'consensus must not start another round');

      const consensusStatus = await svc.status(sidConsensus);
      assert.equal(consensusStatus.active, false, 'consensus must remove the session workflow');

      const loopBegin = await svc.begin({
        sessionId: sidLoop,
        caseText: caseLoop,
        selfLearnedKnowledge: knowledgeLoop,
        maxRounds: 2
      });
      assert.equal(loopBegin.ok, true, loopBegin.reason);
      assert.equal(loopBegin.action, 'started');
      assert.equal(loopBegin.round, 1);
      assert.equal(got.round.filter((payload) => payload && payload.sessionId === sidLoop).length, 1);

      const needDiffOut = await svc.advanc({
        sessionId: sidLoop,
        round: 1,
        consensState: false,
        diagnosisResults: conflictRoundOne
      });
      assert.equal(needDiffOut.ok, true, needDiffOut.reason);
      assert.equal(needDiffOut.action, 'need-diff-report');
      assert.equal(needDiffOut.nextRoundTrigger, false);
      assert.equal(needDiffOut.diffReportRequired, true);
      assert.equal(needDiffOut.diffReportPayload, null);
      assert.equal(needDiffOut.finalOutput, null);

      const diffEvents = got.diff.filter((payload) => payload && payload.sessionId === sidLoop);
      assert.equal(diffEvents.length, 1, 'non-consensus below max rounds must request a difference report');
      assert.equal(diffEvents[0].round, 1);
      assert.equal(diffEvents[0].maxRounds, 2);
      assert.equal(diffEvents[0].caseText, caseLoop);
      assert.equal(diffEvents[0].selfLearnedKnowledge, knowledgeLoop);
      assert.equal(diffEvents[0].conflictingResults, conflictRoundOne);
      assert.equal(got.round.filter((payload) => payload && payload.sessionId === sidLoop).length, 1, 'no next round may be emitted before the difference report is supplied');

      const nextRoundOut = await svc.advanc({
        sessionId: sidLoop,
        round: 1,
        diffReport: diffReport
      });
      assert.equal(nextRoundOut.ok, true, nextRoundOut.reason);
      assert.equal(nextRoundOut.action, 'next-round');
      assert.equal(nextRoundOut.nextRoundTrigger, true);
      assert.equal(nextRoundOut.diffReportRequired, false);
      assert.equal(nextRoundOut.diffReportPayload, diffReport);
      assert.equal(nextRoundOut.nextRound, 2);
      assert.equal(nextRoundOut.round, 2);
      assert.ok(typeof nextRoundOut.enrichedContext === 'string', 'enriched context must be provided');
      assert.ok(nextRoundOut.enrichedContext.includes(caseLoop), 'enriched context must carry the case');
      assert.ok(nextRoundOut.enrichedContext.includes(knowledgeLoop), 'enriched context must carry self-learned knowledge');
      assert.ok(nextRoundOut.enrichedContext.includes(conflictRoundOne), 'enriched context must carry conflicting results');
      assert.ok(nextRoundOut.enrichedContext.includes(diffReport), 'enriched context must carry the difference report');

      const loopRoundEvents = got.round.filter((payload) => payload && payload.sessionId === sidLoop);
      assert.equal(loopRoundEvents.length, 2, 'exactly one next-round event must follow the difference report');
      const roundTwoEvent = loopRoundEvents.find((payload) => payload && payload.round === 2);
      assert.ok(roundTwoEvent, 'round-request for round 2 is required');
      assert.equal(roundTwoEvent.maxRounds, 2);
      assert.equal(roundTwoEvent.caseText, caseLoop);
      assert.equal(roundTwoEvent.selfLearnedKnowledge, knowledgeLoop);
      assert.equal(roundTwoEvent.conflictingResults, conflictRoundOne);
      assert.equal(roundTwoEvent.diffReportPayload, diffReport);
      assert.ok(typeof roundTwoEvent.enrichedContext === 'string');
      assert.ok(roundTwoEvent.enrichedContext.includes(caseLoop));
      assert.ok(roundTwoEvent.enrichedContext.includes(knowledgeLoop));
      assert.ok(roundTwoEvent.enrichedContext.includes(conflictRoundOne));
      assert.ok(roundTwoEvent.enrichedContext.includes(diffReport));

      const handoffOut = await svc.advanc({
        sessionId: sidLoop,
        round: 2,
        consensState: false,
        diagnosisResults: conflictFinal
      });
      assert.equal(handoffOut.ok, true, handoffOut.reason);
      assert.equal(handoffOut.action, 'handoff-human');
      assert.equal(handoffOut.nextRoundTrigger, false);
      assert.equal(handoffOut.diffReportRequired, false);
      assert.equal(handoffOut.diffReportPayload, null);
      assert.equal(handoffOut.finalOutput, null, 'system must not present its opinion as the final human diagnosis');
      assert.ok(handoffOut.stopHandoffEvent, 'handoff event payload must be returned');
      assert.equal(handoffOut.stopHandoffEvent.type, 'macd-human-handoff');
      assert.equal(handoffOut.stopHandoffEvent.isSystemFinalDiagnosis, false);
      assert.equal(handoffOut.stopHandoffEvent.requiresHumanFinalDiagnosis, true);
      assert.equal(handoffOut.stopHandoffEvent.finalOpinions, conflictFinal);
      assert.equal(handoffOut.stopHandoffEvent.round, 2);
      assert.equal(handoffOut.stopHandoffEvent.maxRounds, 2);

      const handoffEvents = got.handoff.filter((payload) => payload && payload.sessionId === sidLoop);
      assert.equal(handoffEvents.length, 1, 'max rounds without consensus must emit one handoff event');
      assert.equal(handoffEvents[0].isSystemFinalDiagnosis, false);
      assert.equal(handoffEvents[0].requiresHumanFinalDiagnosis, true);
      assert.equal(handoffEvents[0].finalOpinions, conflictFinal);
      assert.equal(got.round.filter((payload) => payload && payload.sessionId === sidLoop).length, 2, 'max rounds must not emit a third round');

      const loopStatus = await svc.status(sidLoop);
      assert.equal(loopStatus.active, false, 'handoff must remove the session workflow');

      const missingWorkflow = await svc.advanc({
        sessionId: sidMissing,
        round: 1,
        consensState: false,
        diagnosisResults: 'Synthetic results for an unknown session'
      });
      assert.equal(missingWorkflow.ok, false);
      assert.equal(missingWorkflow.blocked, true);
      assert.equal(missingWorkflow.reason, 'no-active-workflow');

      const missingCase = await svc.begin({
        sessionId: sidReject,
        selfLearnedKnowledge: 'Synthetic knowledge',
        maxRounds: 2
      });
      assert.equal(missingCase.ok, false);
      assert.equal(missingCase.blocked, true);
      assert.equal(missingCase.reason, 'missing_input:caseText');

      const invalidMaxRounds = await svc.begin({
        sessionId: sidReject,
        caseText: 'Synthetic case',
        selfLearnedKnowledge: 'Synthetic knowledge',
        maxRounds: 0
      });
      assert.equal(invalidMaxRounds.ok, false);
      assert.equal(invalidMaxRounds.blocked, true);
      assert.equal(invalidMaxRounds.reason, 'invalid_config:maxRounds');

      const rejectStatus = await svc.status(sidReject);
      assert.equal(rejectStatus.active, false, 'rejected begin must not create a workflow');
    } finally {
      for (const dispose of disposers) {
        try { dispose(); } catch (_) {}
      }
      if (svc && typeof svc.clear === 'function') {
        for (const sid of [sidConsensus, sidLoop, sidReject, sidMissing]) {
          try { await svc.clear(sid); } catch (_) {}
        }
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const svc = await ctx.reflect.get(SERVICE_NAME);
    assert.ok(svc, 'orchestration service must be registered');

    const suffix = globalThis.crypto.randomUUID();
    const sessionId = 'macd-collab-integration-' + suffix;
    const caseText = 'Synthetic integration case with no real patient data.';
    const selfLearnedKnowledge = 'Synthetic integration self-learned knowledge.';
    const conflicts = 'Anonymous integration opinion A; Anonymous integration opinion B';

    const got = { round: [], diff: [], handoff: [] };
    const disposers = [];

    try {
      listenTo(ctx, 'round-request', 'round', got, disposers);
      listenTo(ctx, 'diff-report-request', 'diff', got, disposers);
      listenTo(ctx, 'handoff', 'handoff', got, disposers);

      const result = await runTask({
        prompt: 'Use the MACD human collaboration orchestration tool to start the synthetic discussion session and then report that the first round has not reached consensus.',
        responses: [
          {
            tool: TOOL_NAME,
            arguments: {
              action: 'begin',
              sessionId: sessionId,
              caseText: caseText,
              selfLearnedKnowledge: selfLearnedKnowledge,
              maxRounds: 2
            }
          },
          {
            tool: TOOL_NAME,
            arguments: {
              action: 'advance',
              sessionId: sessionId,
              round: 1,
              consensState: false,
              diagnosisResults: conflicts
            }
          },
          'Synthetic orchestration integration task finished.'
        ]
      });

      assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
      assert.ok(result.requests.length >= 3, 'two tool calls plus final response require at least three requests');
      assert.ok(Array.isArray(result.events), 'runTask must return events');

      const toolCalls = result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
      assert.equal(toolCalls.length, 2, 'exactly two orchestration tool calls are expected');

      const firstCallId = toolCalls[0].data.callId;
      const secondCallId = toolCalls[1].data.callId;
      assert.ok(firstCallId, 'first tool call must carry a callId');
      assert.ok(secondCallId, 'second tool call must carry a callId');

      const firstResult = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === firstCallId);
      const secondResult = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === secondCallId);
      assert.ok(firstResult, 'first tool result must be correlated by toolCallId');
      assert.ok(secondResult, 'second tool result must be correlated by toolCallId');

      const firstMessage = firstResult.data.message;
      const secondMessage = secondResult.data.message;
      assert.notEqual(firstMessage.isError, true, firstMessage.error && firstMessage.error.message);
      assert.notEqual(secondMessage.isError, true, secondMessage.error && secondMessage.error.message);

      const beginPayload = unwrap(firstMessage.content);
      assert.ok(beginPayload && typeof beginPayload === 'object', 'begin payload must be an object');
      assert.equal(beginPayload.ok, true, beginPayload.reason);
      assert.equal(beginPayload.action, 'started');
      assert.equal(beginPayload.round, 1);
      assert.equal(beginPayload.maxRounds, 2);
      assert.equal(beginPayload.nextRoundTrigger, false);
      assert.equal(beginPayload.finalOutput, null);

      const advancePayload = unwrap(secondMessage.content);
      assert.ok(advancePayload && typeof advancePayload === 'object', 'advance payload must be an object');
      assert.equal(advancePayload.ok, true, advancePayload.reason);
      assert.equal(advancePayload.action, 'need-diff-report');
      assert.equal(advancePayload.nextRoundTrigger, false);
      assert.equal(advancePayload.diffReportRequired, true);
      assert.equal(advancePayload.diffReportPayload, null);
      assert.equal(advancePayload.finalOutput, null);

      const roundEvents = got.round.filter((payload) => payload && payload.sessionId === sessionId);
      assert.equal(roundEvents.length, 1, 'begin must emit a round-request from the real tool turn');
      assert.equal(roundEvents[0].round, 1);
      assert.equal(roundEvents[0].maxRounds, 2);
      assert.equal(roundEvents[0].caseText, caseText);
      assert.equal(roundEvents[0].selfLearnedKnowledge, selfLearnedKnowledge);

      const diffEvents = got.diff.filter((payload) => payload && payload.sessionId === sessionId);
      assert.equal(diffEvents.length, 1, 'non-consensus advanc must emit a diff-report-request');
      assert.equal(diffEvents[0].round, 1);
      assert.equal(diffEvents[0].maxRounds, 2);
      assert.equal(diffEvents[0].caseText, caseText);
      assert.equal(diffEvents[0].selfLearnedKnowledge, selfLearnedKnowledge);
      assert.equal(diffEvents[0].conflictingResults, conflicts);

      assert.equal(got.handoff.filter((payload) => payload && payload.sessionId === sessionId).length, 0, 'no handoff before reaching max rounds');
    } finally {
      for (const dispose of disposers) {
        try { dispose(); } catch (_) {}
      }
      if (svc && typeof svc.clear === 'function') {
        try { await svc.clear(sessionId); } catch (_) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
