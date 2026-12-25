const REPORT_TOOL = 'round-limit-consensus-control.report';

const CONTROL_EVENTS = {
  nextRound: 'round-limit-consensus-control/next-round',
  stopConsensus: 'round-limit-consensus-control/stop-consensus',
  finalAnswer: 'round-limit-consensus-control/final',
  reflectorRequest: 'round-limit-consensus-control/reflector-request',
  error: 'round-limit-consensus-control/error'
};

function decodeToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

function findToolRuns(result, toolName) {
  const calls = result.events.filter(event => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
  return calls.map(call => {
    const callId = call.data.callId;
    const related = result.events.find(event => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callId);
    return {
      callId,
      message: related && related.data && related.data.message ? related.data.message : null
    };
  });
}

function checkReportToolRuns(assert, result, expectedRounds) {
  const runs = findToolRuns(result, REPORT_TOOL);
  assert.equal(runs.length, expectedRounds.length, 'expected one accepted report tool run per submitted round');
  let sharedSessionId = null;
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index];
    assert.ok(run.callId, 'tool/call event must have callId');
    assert.ok(run.message, 'tool/result message must exist for call ' + run.callId);
    assert.notEqual(run.message.isError, true);
    const payload = decodeToolContent(run.message.content);
    assert.ok(payload && typeof payload === 'object', 'tool result content must decode to a report object');
    assert.equal(payload.accepted, true, 'valid report must be accepted');
    assert.equal(payload.round, expectedRounds[index], 'accepted report must preserve submitted round');
    assert.ok(typeof payload.sessionId === 'string' && payload.sessionId.length > 0, 'accepted report must expose its session id');
    if (sharedSessionId === null) {
      sharedSessionId = payload.sessionId;
    } else {
      assert.equal(payload.sessionId, sharedSessionId, 'all rounds in one runTask must belong to the same session');
    }
  }
  return sharedSessionId;
}

function collectSessionEvents(events, sessionId) {
  return {
    nextRound: events.nextRound.filter(payload => payload && payload.sessionId === sessionId),
    stopConsensus: events.stopConsensus.filter(payload => payload && payload.sessionId === sessionId),
    finalAnswer: events.finalAnswer.filter(payload => payload && payload.sessionId === sessionId),
    reflectorRequest: events.reflectorRequest.filter(payload => payload && payload.sessionId === sessionId),
    error: events.error.filter(payload => payload && payload.sessionId === sessionId)
  };
}

function countByOption(votes, optionId) {
  if (!Array.isArray(votes)) return undefined;
  const vote = votes.find(entry => entry && entry.optionId === optionId);
  return vote ? vote.count : undefined;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some(definition => definition && definition.name === REPORT_TOOL),
    'round control report tool must be registered: ' + REPORT_TOOL
  );

  const createdSessions = [];
  const openSession = async (label) => {
    const sessionId = 'rlcc-runtime-' + label + '-' + globalThis.crypto.randomUUID();
    const created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'agent creation must succeed for ' + label);
    createdSessions.push(created);
    return { sessionId, agent: created.agent };
  };
  const report = async (agent, args) => {
    const callId = 'rlcc-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      agent,
      calls: [{
        type: 'tool-call',
        id: callId,
        name: REPORT_TOOL,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool execution must return results');
    const hit = batch.results.find(entry => entry && entry.callId === callId);
    assert.ok(hit, 'tool result must match the submitted callId');
    return hit.result;
  };

  try {
    const normal = await openSession('normal');
    const accepted = await report(normal.agent, {
      round: 1,
      consesus: false,
      votes: [
        { optionId: 'normal-a-' + globalThis.crypto.randomUUID(), count: 2 },
        { optionId: 'normal-b-' + globalThis.crypto.randomUUID(), count: 1 }
      ]
    });
    assert.equal(accepted.isError, false, accepted.error?.message);
    assert.equal(accepted.value.accepted, true, 'valid report on a fresh session must be accepted');
    assert.equal(accepted.value.sessionId, normal.sessionId, 'report must be scoped to the caller session');
    assert.equal(accepted.value.round, 1);

    const pending = await report(normal.agent, {
      round: 1,
      consesus: true,
      votes: [{ optionId: 'pending-a-' + globalThis.crypto.randomUUID(), count: 1 }]
    });
    assert.equal(pending.isError, false, pending.error?.message);
    assert.equal(pending.value.accepted, false, 'second pending report for the same round must be rejected');
    assert.equal(pending.value.reason, 'report-pending');
    assert.equal(pending.value.expectedRound, 1);

    const roundConflictResponse = await report(normal.agent, {
      round: 2,
      consesus: false,
      votes: [{ optionId: 'conflict-a-' + globalThis.crypto.randomUUID(), count: 1 }]
    });
    assert.equal(roundConflictResponse.isError, false, roundConflictResponse.error?.message);
    assert.equal(roundConflictResponse.value.accepted, false, 'report for a different round must be rejected');
    assert.equal(roundConflictResponse.value.reason, 'round-conflict');
    assert.equal(roundConflictResponse.value.expectedRound, 1);

    const isolated = await openSession('isolated');
    const isolatedAccepted = await report(isolated.agent, {
      round: 1,
      consesus: true,
      votes: [{ optionId: 'isolated-a-' + globalThis.crypto.randomUUID(), count: 1 }]
    });
    assert.equal(isolatedAccepted.isError, false, isolatedAccepted.error?.message);
    assert.equal(isolatedAccepted.value.accepted, true, 'a separate session must have independent round state');
    assert.equal(isolatedAccepted.value.sessionId, isolated.sessionId);
    assert.equal(isolatedAccepted.value.round, 1);

    const invalidSession = await openSession('invalid');
    const invalidInput = await report(invalidSession.agent, {
      round: 0,
      consesus: false,
      votes: [{ optionId: 'invalid-a-' + globalThis.crypto.randomUUID(), count: 1 }]
    });
    assert.equal(invalidInput.isError, true, 'round 0 violates the tool schema minimum and must fail at protocol layer');
    assert.ok(invalidInput.error, 'schema-invalid tool call must carry error details');

    const afterInvalid = await report(invalidSession.agent, {
      round: 1,
      consesus: false,
      votes: [{ optionId: 'after-invalid-' + globalThis.crypto.randomUUID(), count: 1 }]
    });
    assert.equal(afterInvalid.isError, false, afterInvalid.error?.message);
    assert.equal(afterInvalid.value.accepted, true, 'an invalid tool call must not create pending session state');
    assert.equal(afterInvalid.value.round, 1);
  } finally {
    for (const created of createdSessions) {
      if (created && typeof created.dispose === 'function') {
        await created.dispose();
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);

  const events = {
    nextRound: [],
    stopConsensus: [],
    finalAnswer: [],
    reflectorRequest: [],
    error: []
  };
  const unsubscribers = [];
  for (const key of Object.keys(CONTROL_EVENTS)) {
    unsubscribers.push(ctx.on(CONTROL_EVENTS[key], payload => {
      events[key].push(payload);
    }, { global: true }));
  }

  try {
    const consensusSuffix = 'consensus-' + globalThis.crypto.randomUUID();
    const consensusResult = await runTask({
      prompt: '合成多轮咨询：第2轮已达成共识，提交报告并确认终止。 ' + consensusSuffix,
      responses: [
        {
          tool: REPORT_TOOL,
          arguments: {
            round: 2,
            consesus: true,
            votes: [
              { optionId: consensusSuffix + '-a', count: 2 },
              { optionId: consensusSuffix + '-b', count: 1 }
            ]
          }
        },
        '第2轮共识已达成，讨论结束。'
      ]
    });
    assert.ok(consensusResult.requests.length >= 2, 'tool submission scenario must make at least two LLM requests');
    assert.equal(consensusResult.requests.length, 2, 'consensus stop must not trigger a follow-up LLM request');
    const consensusSessionId = checkReportToolRuns(assert, consensusResult, [2]);
    const consensusEvents = collectSessionEvents(events, consensusSessionId);
    assert.equal(consensusEvents.error.length, 0, 'consensus path must not emit error event');
    assert.equal(consensusEvents.stopConsensus.length, 1, 'consensus must emit stop event');
    assert.equal(consensusEvents.stopConsensus[0].round, 2);
    assert.equal(consensusEvents.nextRound.length, 0, 'consensus must not request another round');
    assert.equal(consensusEvents.finalAnswer.length, 0, 'consensus must not emit final majority answer');
    assert.equal(consensusEvents.reflectorRequest.length, 0, 'consensus must not ask Reflector');

    const nextSuffix = 'next-' + globalThis.crypto.randomUUID();
    const nextRoundResult = await runTask({
      prompt: '合成多轮咨询：第14轮尚未达成共识，检查是否触发下一轮。 ' + nextSuffix,
      responses: [
        {
          tool: REPORT_TOOL,
          arguments: {
            round: 14,
            consesus: false,
            votes: [
              { optionId: nextSuffix + '-a', count: 4 },
              { optionId: nextSuffix + '-b', count: 2 }
            ]
          }
        },
        '第14轮尚未达成共识，等待下一轮通知。',
        '已收到第15轮继续通知，完成本轮确认。'
      ]
    });
    assert.ok(nextRoundResult.requests.length >= 3, 'next-round follow-up must cause an additional LLM request');
    assert.equal(nextRoundResult.requests.length, 3, 'below-limit no-consensus must follow up exactly once here');
    const nextRoundSessionId = checkReportToolRuns(assert, nextRoundResult, [14]);
    const nextRoundEvents = collectSessionEvents(events, nextRoundSessionId);
    assert.equal(nextRoundEvents.error.length, 0, 'next-round path must not emit error event');
    assert.equal(nextRoundEvents.nextRound.length, 1, 'below-limit no-consensus must emit one next-round event');
    assert.equal(nextRoundEvents.nextRound[0].round, 15, 'next-round event must announce the incremented round 15');
    assert.equal(nextRoundEvents.stopConsensus.length, 0, 'below-limit no-consensus must not stop');
    assert.equal(nextRoundEvents.finalAnswer.length, 0, 'below-limit no-consensus must not finalize');
    assert.equal(nextRoundEvents.reflectorRequest.length, 0, 'below-limit no-consensus must not ask Reflector');

    const chainSuffix = 'chain-' + globalThis.crypto.randomUUID();
    const chainA = chainSuffix + '-a';
    const chainB = chainSuffix + '-b';
    const chainC = chainSuffix + '-c';
    const chainResult = await runTask({
      prompt: '合成多轮咨询：第14轮续至第15轮并提交多数票数，检查最终多数汇总。 ' + chainSuffix,
      responses: [
        {
          tool: REPORT_TOOL,
          arguments: {
            round: 14,
            consesus: false,
            votes: [
              { optionId: chainA, count: 2 },
              { optionId: chainB, count: 1 }
            ]
          }
        },
        '第14轮尚未达成共识。',
        {
          tool: REPORT_TOOL,
          arguments: {
            round: 15,
            consesus: false,
            votes: [
              { optionId: chainA, count: 2 },
              { optionId: chainB, count: 3 },
              { optionId: chainC, count: 1 }
            ]
          }
        },
        '第15轮完成，讨论达到最大轮次。'
      ]
    });
    assert.ok(chainResult.requests.length >= 4, 'chained next round and final report must make at least four LLM requests');
    assert.equal(chainResult.requests.length, 4, 'final majority must not trigger an extra follow-up');
    const chainSessionId = checkReportToolRuns(assert, chainResult, [14, 15]);
    const chainEvents = collectSessionEvents(events, chainSessionId);
    assert.equal(chainEvents.error.length, 0, 'final majority path must not emit error event');
    assert.equal(chainEvents.nextRound.length, 1, 'only the round-14 submission must trigger a next-round event');
    assert.equal(chainEvents.nextRound[0].round, 15);
    assert.equal(chainEvents.finalAnswer.length, 1, 'at round 15 without consensus a unique majority must emit final');
    assert.equal(chainEvents.finalAnswer[0].round, 15);
    // Votes entered independently: chainA=2, chainB=3, chainC=1; max=3 uniquely on chainB.
    assert.equal(chainEvents.finalAnswer[0].optionId, chainB, 'final answer must be the unique highest-count option');
    assert.ok(Array.isArray(chainEvents.finalAnswer[0].counts), 'final event must carry option counts array');
    assert.equal(chainEvents.finalAnswer[0].counts.length, 3, 'final event must carry all three option counts');
    assert.equal(countByOption(chainEvents.finalAnswer[0].counts, chainA), 2);
    assert.equal(countByOption(chainEvents.finalAnswer[0].counts, chainB), 3);
    assert.equal(countByOption(chainEvents.finalAnswer[0].counts, chainC), 1);
    assert.equal(chainEvents.stopConsensus.length, 0, 'maximum-round majority must not use consensus stop');
    assert.equal(chainEvents.reflectorRequest.length, 0, 'unique majority must not ask Reflector');

    const tieSuffix = 'tie-' + globalThis.crypto.randomUUID();
    const tieA = tieSuffix + '-a';
    const tieB = tieSuffix + '-b';
    const tieC = tieSuffix + '-c';
    const tieResult = await runTask({
      prompt: '合成多轮咨询：第15轮无共识且最高票平局，检查 Reflector 裁决请求。 ' + tieSuffix,
      responses: [
        {
          tool: REPORT_TOOL,
          arguments: {
            round: 15,
            consesus: false,
            votes: [
              { optionId: tieA, count: 2 },
              { optionId: tieB, count: 2 },
              { optionId: tieC, count: 1 }
            ]
          }
        },
        '第15轮完成，存在最高票平局。'
      ]
    });
    assert.ok(tieResult.requests.length >= 2, 'tie scenario must make at least two LLM requests');
    assert.equal(tieResult.requests.length, 2, 'tie Reflector request must not trigger a follow-up LLM request');
    const tieSessionId = checkReportToolRuns(assert, tieResult, [15]);
    const tieEvents = collectSessionEvents(events, tieSessionId);
    assert.equal(tieEvents.error.length, 0, 'tie path must not emit error event');
    assert.equal(tieEvents.nextRound.length, 0, 'maximum-round tie must not request another round');
    assert.equal(tieEvents.stopConsensus.length, 0, 'maximum-round tie must not stop by consensus');
    assert.equal(tieEvents.finalAnswer.length, 0, 'maximum-round tie must not emit a self-chosen final answer');
    assert.equal(tieEvents.reflectorRequest.length, 1, 'maximum-round tie must emit exactly one Reflector request');
    const reflectorEvent = tieEvents.reflectorRequest[0];
    assert.equal(reflectorEvent.round, 15);
    assert.ok(Array.isArray(reflectorEvent.tiedOptions), 'Reflector request must carry tiedOptions array');
    assert.equal(reflectorEvent.tiedOptions.length, 2, 'tie must name both tied options');
    // Votes entered independently: tieA=2, tieB=2, tieC=1; max=2 is tied between tieA and tieB.
    assert.equal(reflectorEvent.tiedOptions.includes(tieA), true);
    assert.equal(reflectorEvent.tiedOptions.includes(tieB), true);
    assert.equal(reflectorEvent.tiedOptions.includes(tieC), false);
    assert.ok(Array.isArray(reflectorEvent.counts), 'Reflector request must carry counts array');
    assert.equal(reflectorEvent.counts.length, 3, 'Reflector request must carry all option counts');
    assert.equal(countByOption(reflectorEvent.counts, tieA), 2);
    assert.equal(countByOption(reflectorEvent.counts, tieB), 2);
    assert.equal(countByOption(reflectorEvent.counts, tieC), 1);
    assert.equal('optionId' in reflectorEvent, false, 'tie request must not choose any option');

    const limitSuffix = 'limit-consensus-' + globalThis.crypto.randomUUID();
    const limitConsensusResult = await runTask({
      prompt: '合成多轮咨询：第15轮已经达成共识，检查停止优先于多数和平局。 ' + limitSuffix,
      responses: [
        {
          tool: REPORT_TOOL,
          arguments: {
            round: 15,
            consesus: true,
            votes: [
              { optionId: limitSuffix + '-a', count: 2 },
              { optionId: limitSuffix + '-b', count: 2 }
            ]
          }
        },
        '第15轮确认已达成共识。'
      ]
    });
    assert.ok(limitConsensusResult.requests.length >= 2, 'limit consensus scenario must make at least two LLM requests');
    assert.equal(limitConsensusResult.requests.length, 2, 'consensus at limit must not trigger a follow-up LLM request');
    const limitSessionId = checkReportToolRuns(assert, limitConsensusResult, [15]);
    const limitEvents = collectSessionEvents(events, limitSessionId);
    assert.equal(limitEvents.error.length, 0, 'limit consensus path must not emit error event');
    assert.equal(limitEvents.stopConsensus.length, 1, 'consensus at round 15 must emit stop event');
    assert.equal(limitEvents.stopConsensus[0].round, 15);
    assert.equal(limitEvents.nextRound.length, 0, 'consensus at limit must not request another round');
    assert.equal(limitEvents.finalAnswer.length, 0, 'consensus at limit must override majority aggregation');
    assert.equal(limitEvents.reflectorRequest.length, 0, 'consensus at limit must override Reflector tie request');
  } finally {
    for (const unsubscribe of unsubscribers) {
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      } else if (unsubscribe && typeof unsubscribe.dispose === 'function') {
        unsubscribe.dispose();
      }
    }
  }
}
