export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  function toText(value) {
    if (typeof value === 'string') return value;
    let text;
    try {
      text = JSON.stringify(value);
    } catch (error) {
      return String(value);
    }
    return typeof text === 'string' ? text : String(value);
  }

  const toolName = 'feedback-model-reselection';
  const serviceName = 'feedbackModelReselection';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  let foundTool = null;
  for (const definition of definitions) {
    if (definition && definition.name === toolName) {
      foundTool = definition;
      break;
    }
  }
  assert.ok(foundTool, 'feedback-model-reselection tool must be registered');

  const service = ctx.reflect.get(serviceName);
  assert.ok(service, 'feedbackModelReselection service must be registered');
  for (const methodName of ['setPolicy', 'getState', 'applyFeedback', 'rank', 'clearState']) {
    assert.equal(typeof service[methodName], 'function', 'service must expose ' + methodName);
  }

  const previousPolicy = typeof service.getPolicy === 'function' ? service.getPolicy() : null;
  const runId = globalThis.crypto.randomUUID();
  const poolId = 'pool-' + runId;
  const alphaId = 'model-alpha-' + runId;
  const betaId = 'model-beta-' + runId;
  const alphaOutput = { label: 'Alpha', confidence: 0.6, meta: { flag: true } };
  const betaOutput = { label: 'Beta', confidence: 0.4, meta: { flag: false } };
  const alphaOutputJson = JSON.stringify(alphaOutput);
  const betaOutputJson = JSON.stringify(betaOutput);
  const candidates = [
    { id: alphaId, output: alphaOutput },
    { id: betaId, output: betaOutput }
  ];
  const baseScores = { [alphaId]: 2, [betaId]: 1 };

  // Host-supplied scoring policy πφ: base score minus 2 per accumulated negative feedback.
  const feedbackPolicy = (modelId, input) => {
    const base = input && input.baseScores && typeof input.baseScores[modelId] === 'number'
      ? input.baseScores[modelId]
      : 0;
    const negativeCount = (input && Array.isArray(input.feedback) ? input.feedback : [])
      .filter((item) => item && item.modelId === modelId).length;
    return base - 2 * negativeCount;
  };

  const noPolicySession = 'no-policy-' + runId;
  const noPolicyPoolId = poolId + '-np';
  const invalidPolicySession = 'invalid-policy-' + runId;
  const invalidPolicyPoolId = poolId + '-ip';
  const accumSession = 'accum-' + runId;
  const accumPoolId = poolId + '-acc';

  try {
    assert.equal(service.setPolicy(feedbackPolicy), true);
    try { service.clearState('default'); } catch (error) {}

    const setCallId = 'set-pool-' + runId;
    const setBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: setCallId,
        name: toolName,
        arguments: JSON.stringify({
          action: 'set-pool',
          poolId,
          candidates,
          baseScores
        })
      }],
      signal: new AbortController().signal
    });
    const setHit = setBatch.results.find((item) => item.callId === setCallId);
    assert.ok(setHit, 'set-pool tool result must be present');
    const setItem = setHit.result;
    assert.equal(setItem.isError, false, setItem.error && setItem.error.message);
    const setValue = setItem.value;
    assert.equal(setValue.ok, true);
    assert.equal(setValue.poolId, poolId);
    assert.equal(setValue.selected, alphaId);
    assert.equal(JSON.stringify(setValue.rankedModels), JSON.stringify([alphaId, betaId]));
    assert.equal(setValue.scores[alphaId], 2);
    assert.equal(setValue.scores[betaId], 1);
    assert.equal(setValue.feedbackCount, 0);

    const beforeAssembled = await ctx.systemPrompt.assemble({});
    const beforePromptText = toText(beforeAssembled);
    const beforeSectionsText = toText(beforeAssembled.sections || []);
    assert.ok(beforeSectionsText.includes('feedback-model-reselection'), 'systemPrompt section must carry the feedback-model-reselection prefix');
    assert.ok(beforePromptText.includes('selected=' + alphaId), 'prompt shows current selection before feedback');
    assert.ok(beforePromptText.includes('ranking=' + alphaId + ':2, ' + betaId + ':1'), 'prompt shows initial ranking before feedback');
    assert.ok(beforePromptText.includes('feedback=0'), 'prompt shows zero accumulated feedback before feedback');

    const feedbackCallId = 'feedback-' + runId;
    const feedbackBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: feedbackCallId,
        name: toolName,
        arguments: JSON.stringify({
          action: 'feedback',
          poolId,
          modelId: alphaId,
          verdict: 'negative',
          stepId: 'step-' + runId,
          note: 'synthetic negative feedback for acceptance'
        })
      }],
      signal: new AbortController().signal
    });
    const feedbackHit = feedbackBatch.results.find((item) => item.callId === feedbackCallId);
    assert.ok(feedbackHit, 'feedback tool result must be present');
    const feedbackItem = feedbackHit.result;
    assert.equal(feedbackItem.isError, false, feedbackItem.error && feedbackItem.error.message);
    const feedbackValue = feedbackItem.value;
    assert.equal(feedbackValue.ok, true);
    assert.equal(feedbackValue.applied, true);
    assert.equal(feedbackValue.selected, betaId);
    assert.equal(JSON.stringify(feedbackValue.ranked), JSON.stringify([betaId, alphaId]));
    assert.equal(feedbackValue.scores[alphaId], 0); // 2 - 2 * 1
    assert.equal(feedbackValue.scores[betaId], 1);
    assert.equal(feedbackValue.feedbackCount, 1);
    assert.ok(feedbackValue.feedbackRecord, 'feedback record must be returned');
    assert.equal(feedbackValue.feedbackRecord.modelId, alphaId);
    assert.equal(feedbackValue.feedbackRecord.verdict, 'negative');
    assert.equal(feedbackValue.feedbackRecord.stepId, 'step-' + runId);

    const afterState = service.getState('default');
    assert.equal(afterState.pool.id, poolId);
    assert.equal(afterState.pool.candidates.length, 2);
    assert.equal(afterState.pool.candidates[0].id, alphaId);
    assert.equal(afterState.pool.candidates[1].id, betaId);
    assert.equal(JSON.stringify(afterState.pool.candidates[0].output), alphaOutputJson);
    assert.equal(JSON.stringify(afterState.pool.candidates[1].output), betaOutputJson);
    assert.equal(JSON.stringify(alphaOutput), alphaOutputJson);
    assert.equal(JSON.stringify(betaOutput), betaOutputJson);
    assert.equal(afterState.feedback.length, 1);
    assert.equal(afterState.feedback[0].modelId, alphaId);
    assert.equal(afterState.scores[alphaId], 0);
    assert.equal(afterState.scores[betaId], 1);
    assert.equal(afterState.selected, betaId);
    assert.equal(JSON.stringify(afterState.ranked), JSON.stringify([betaId, alphaId]));

    const rankCallId = 'rank-' + runId;
    const rankBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: rankCallId,
        name: toolName,
        arguments: JSON.stringify({ action: 'rank' })
      }],
      signal: new AbortController().signal
    });
    const rankHit = rankBatch.results.find((item) => item.callId === rankCallId);
    assert.ok(rankHit, 'rank tool result must be present');
    const rankItem = rankHit.result;
    assert.equal(rankItem.isError, false, rankItem.error && rankItem.error.message);
    const rankValue = rankItem.value;
    assert.equal(rankValue.ok, true);
    assert.equal(rankValue.poolId, poolId);
    assert.equal(rankValue.selected, betaId);
    assert.equal(JSON.stringify(rankValue.ranked), JSON.stringify([betaId, alphaId]));
    assert.equal(rankValue.scores[alphaId], 0);
    assert.equal(rankValue.scores[betaId], 1);
    assert.equal(rankValue.feedbackCount, 1);

    const serviceRank = service.rank('default');
    assert.equal(serviceRank.ok, true, serviceRank.reason);
    assert.equal(serviceRank.selected, betaId);
    assert.equal(JSON.stringify(serviceRank.ranked), JSON.stringify([betaId, alphaId]));
    assert.equal(serviceRank.feedbackCount, 1);

    const afterAssembled = await ctx.systemPrompt.assemble({});
    const afterPromptText = toText(afterAssembled);
    assert.ok(afterPromptText.includes('selected=' + betaId), 'prompt reflects the reselected model after negative feedback');
    assert.ok(!afterPromptText.includes('selected=' + alphaId), 'prompt no longer selects the negatively rated model');
    assert.ok(afterPromptText.includes('ranking=' + betaId + ':1, ' + alphaId + ':0'), 'prompt reflects updated ranking');
    assert.ok(afterPromptText.includes('feedback=1'), 'prompt reflects accumulated feedback count');

    const stableBeforePositive = service.getState('default');
    const positiveCallId = 'positive-' + runId;
    const positiveBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: positiveCallId,
        name: toolName,
        arguments: JSON.stringify({
          action: 'feedback',
          poolId,
          modelId: alphaId,
          verdict: 'positive',
          stepId: 'positive-step-' + runId
        })
      }],
      signal: new AbortController().signal
    });
    const positiveHit = positiveBatch.results.find((item) => item.callId === positiveCallId);
    assert.ok(positiveHit, 'positive feedback tool result must be present');
    const positiveItem = positiveHit.result;
    assert.equal(positiveItem.isError, false, positiveItem.error && positiveItem.error.message);
    const positiveValue = positiveItem.value;
    assert.equal(positiveValue.ok, false);
    assert.equal(positiveValue.applied, false);
    assert.equal(positiveValue.reason, 'not-negative-feedback');
    assert.equal(positiveValue.selected, betaId);
    assert.equal(positiveValue.feedbackCount, 1);

    const stableAfterPositive = service.getState('default');
    assert.equal(JSON.stringify(stableAfterPositive), JSON.stringify(stableBeforePositive), 'positive feedback must not change Ft, scores, ranking, or selection');

    const wrongPoolResult = service.applyFeedback('default', {
      verdict: 'negative',
      poolId: 'other-' + poolId,
      modelId: alphaId
    });
    assert.equal(wrongPoolResult.applied, false);
    assert.equal(wrongPoolResult.reason, 'pool-not-current');
    assert.equal(wrongPoolResult.state.feedback.length, 1);
    assert.equal(wrongPoolResult.state.selected, betaId);

    const accumSetup = service.setPool(accumSession, accumPoolId, candidates, baseScores);
    assert.equal(accumSetup.ok, true, accumSetup.reason);
    assert.equal(accumSetup.selected, alphaId);
    const firstAccum = service.applyFeedback(accumSession, {
      verdict: 'negative',
      poolId: accumPoolId,
      modelId: alphaId,
      stepId: 'accum-step-1'
    });
    assert.equal(firstAccum.applied, true, firstAccum.reason);
    assert.equal(firstAccum.feedbackCount, 1);
    assert.equal(firstAccum.selected, betaId); // alpha 2-2=0, beta 1
    assert.equal(firstAccum.scores[alphaId], 0);
    assert.equal(firstAccum.scores[betaId], 1);
    const secondAccum = service.applyFeedback(accumSession, {
      verdict: 'negative',
      poolId: accumPoolId,
      modelId: betaId,
      stepId: 'accum-step-2'
    });
    assert.equal(secondAccum.applied, true, secondAccum.reason);
    assert.equal(secondAccum.feedbackCount, 2);
    assert.equal(secondAccum.selected, alphaId); // alpha 2-2=0, beta 1-2=-1
    assert.equal(secondAccum.scores[alphaId], 0);
    assert.equal(secondAccum.scores[betaId], -1);
    assert.equal(JSON.stringify(secondAccum.ranked), JSON.stringify([alphaId, betaId]));
    assert.equal(secondAccum.state.pool.candidates.length, 2);
    assert.equal(JSON.stringify(secondAccum.state.pool.candidates[0].output), alphaOutputJson);
    assert.equal(JSON.stringify(secondAccum.state.pool.candidates[1].output), betaOutputJson);
    const accumRank = service.rank(accumSession);
    assert.equal(accumRank.ok, true, accumRank.reason);
    assert.equal(accumRank.selected, alphaId);
    assert.equal(accumRank.feedbackCount, 2);
    assert.equal(accumRank.scores[alphaId], 0);
    assert.equal(accumRank.scores[betaId], -1);

    assert.equal(service.setPolicy(null), true);
    const noPolicyPool = service.setPool(noPolicySession, noPolicyPoolId, candidates, baseScores);
    assert.equal(noPolicyPool.ok, true, noPolicyPool.reason);
    assert.equal(noPolicyPool.selected, alphaId);
    const noPolicyResult = service.applyFeedback(noPolicySession, {
      verdict: 'negative',
      poolId: noPolicyPoolId,
      modelId: alphaId
    });
    assert.equal(noPolicyResult.applied, false);
    assert.equal(noPolicyResult.reason, 'missing-policy');
    assert.equal(noPolicyResult.state.feedback.length, 0);
    assert.equal(noPolicyResult.state.selected, alphaId);
    assert.equal(service.setPolicy(feedbackPolicy), true);

    const invalidPoolSetup = service.setPool(invalidPolicySession, invalidPolicyPoolId, candidates, baseScores);
    assert.equal(invalidPoolSetup.ok, true, invalidPoolSetup.reason);
    assert.equal(invalidPoolSetup.selected, alphaId);
    assert.equal(service.setPolicy(() => 'not-a-number'), true);
    const invalidPolicyResult = service.applyFeedback(invalidPolicySession, {
      verdict: 'negative',
      poolId: invalidPolicyPoolId,
      modelId: alphaId
    });
    assert.equal(invalidPolicyResult.applied, false);
    assert.equal(invalidPolicyResult.reason, 'invalid-policy-score');
    assert.equal(invalidPolicyResult.state.feedback.length, 0);
    assert.equal(invalidPolicyResult.state.selected, alphaId);
  } finally {
    try { service.setPolicy(previousPolicy); } catch (error) {}
    try { service.clearState('default'); } catch (error) {}
    try { service.clearState(noPolicySession); } catch (error) {}
    try { service.clearState(invalidPolicySession); } catch (error) {}
    try { service.clearState(accumSession); } catch (error) {}
  }
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function resolveAgentSessionId(agent) {
  if (!agent || typeof agent !== 'object') return null;
  if (typeof agent.session === 'string' && agent.session.length > 0) return agent.session;
  if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) return agent.session.id;
  if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId;
  if (agent.session && typeof agent.session.sessionId === 'string' && agent.session.sessionId.length > 0) return agent.session.sessionId;
  return null;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  function toText(value) {
    if (typeof value === 'string') return value;
    let text;
    try {
      text = JSON.stringify(value);
    } catch (error) {
      return String(value);
    }
    return typeof text === 'string' ? text : String(value);
  }

  const toolName = 'feedback-model-reselection';
  const service = ctx.reflect.get('feedbackModelReselection');
  assert.ok(service, 'feedbackModelReselection service must be registered');
  assert.equal(typeof service.setPolicy, 'function', 'service must expose setPolicy');
  assert.equal(typeof service.getState, 'function', 'service must expose getState');
  assert.equal(typeof service.clearState, 'function', 'service must expose clearState');

  const previousPolicy = typeof service.getPolicy === 'function' ? service.getPolicy() : null;
  const runId = globalThis.crypto.randomUUID();
  const poolId = 'integration-pool-' + runId;
  const alphaId = 'integration-alpha-' + runId;
  const betaId = 'integration-beta-' + runId;
  const alphaOutput = { label: 'Alpha', confidence: 0.6, meta: { flag: true } };
  const betaOutput = { label: 'Beta', confidence: 0.4, meta: { flag: false } };
  const alphaOutputJson = JSON.stringify(alphaOutput);
  const betaOutputJson = JSON.stringify(betaOutput);
  const candidates = [
    { id: alphaId, output: alphaOutput },
    { id: betaId, output: betaOutput }
  ];
  const baseScores = { [alphaId]: 2, [betaId]: 1 };

  const feedbackPolicy = (modelId, input) => {
    const base = input && input.baseScores && typeof input.baseScores[modelId] === 'number'
      ? input.baseScores[modelId]
      : 0;
    const negativeCount = (input && Array.isArray(input.feedback) ? input.feedback : [])
      .filter((item) => item && item.modelId === modelId).length;
    return base - 2 * negativeCount;
  };

  let sessionId = null;
  let setupResult = null;
  let defaultSetup = null;

  try {
    assert.equal(service.setPolicy(feedbackPolicy), true);
    try { service.clearState('default'); } catch (error) {}
    defaultSetup = service.setPool('default', poolId, candidates, baseScores);
    assert.equal(defaultSetup.ok, true, defaultSetup.reason);
    assert.equal(defaultSetup.selected, alphaId);

    const prompt = JSON.stringify({
      type: 'feedback-model-reselection/negative',
      id: 'feedback-' + runId,
      poolId,
      modelId: alphaId,
      stepId: 'integration-step-' + runId
    });

    const result = await runTask({
      prompt,
      responses: [
        { tool: toolName, arguments: { action: 'rank' } },
        'Integration verification completed.'
      ],
      before: async (agent) => {
        const sid = resolveAgentSessionId(agent);
        if (typeof sid === 'string' && sid.length > 0) {
          sessionId = sid;
          if (sid === 'default') {
            setupResult = defaultSetup;
          } else {
            setupResult = service.setPool(sid, poolId, candidates, baseScores);
          }
          return;
        }
        const setupCallId = 'before-set-pool-' + runId;
        const setupBatch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: setupCallId,
            name: toolName,
            arguments: JSON.stringify({
              action: 'set-pool',
              poolId,
              candidates,
              baseScores
            })
          }],
          signal: new AbortController().signal,
          agent
        });
        const setupHit = setupBatch.results.find((item) => item.callId === setupCallId);
        if (setupHit && setupHit.result && setupHit.result.isError === false) {
          setupResult = setupHit.result.value;
        }
      }
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');
    assert.ok(result.requests.length >= 2, 'tool round must produce at least two requests');
    if (setupResult) {
      assert.equal(setupResult.ok, true, setupResult.reason);
      assert.equal(setupResult.selected, alphaId);
    }

    const toolCall = result.events.find((item) => item && item.type === 'tool/call' && item.data && item.data.name === toolName);
    assert.ok(toolCall, 'tool/call event for feedback-model-reselection must be present');
    assert.ok(toolCall.data.callId, 'tool/call event must carry callId');
    const toolResultEvent = result.events.find((item) => item && item.type === 'tool/result' && item.data && item.data.message && item.data.message.toolCallId === toolCall.data.callId);
    assert.ok(toolResultEvent, 'tool/result event linked by callId must be present');
    const message = toolResultEvent.data.message;
    assert.notEqual(message.isError, true, 'tool call must not be a protocol error');
    const payload = decodeToolPayload(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool result payload must decode to an object');
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'rank');
    assert.equal(payload.poolId, poolId);
    assert.equal(payload.selected, betaId);
    assert.equal(JSON.stringify(payload.ranked), JSON.stringify([betaId, alphaId]));
    assert.equal(payload.scores[alphaId], 0); // 2 - 2 * 1
    assert.equal(payload.scores[betaId], 1);
    assert.equal(payload.feedbackCount, 1);
    assert.equal(JSON.stringify(alphaOutput), alphaOutputJson);
    assert.equal(JSON.stringify(betaOutput), betaOutputJson);

    const allRequestText = toText(result.requests.map((request) => request.messages));
    assert.ok(allRequestText.includes('selected=' + betaId), 'real turn promp must reflect reselected model after user negative feedback');
    assert.ok(!allRequestText.includes('selected=' + alphaId), 'real turn promp must not keep the negatively rated model selected');
    assert.ok(allRequestText.includes('feedback=1'), 'real turn promp must reflect accumulated feedback count');

    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const finalState = service.getState(sessionId);
      assert.equal(finalState.pool.id, poolId);
      assert.equal(finalState.pool.candidates.length, 2);
      assert.equal(finalState.pool.candidates[0].id, alphaId);
      assert.equal(finalState.pool.candidates[1].id, betaId);
      assert.equal(JSON.stringify(finalState.pool.candidates[0].output), alphaOutputJson);
      assert.equal(JSON.stringify(finalState.pool.candidates[1].output), betaOutputJson);
      assert.equal(finalState.feedback.length, 1);
      assert.equal(finalState.selected, betaId);
      assert.equal(JSON.stringify(finalState.ranked), JSON.stringify([betaId, alphaId]));
    }
  } finally {
    try { service.setPolicy(previousPolicy); } catch (error) {}
    try {
      if (typeof sessionId === 'string' && sessionId.length > 0) service.clearState(sessionId);
    } catch (error) {}
    try { service.clearState('default'); } catch (error) {}
  }
}
