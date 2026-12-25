const ROLE = 'orchestration';

function armCancelSpy(agent) {
  const record = { count: 0, original: null };
  if (agent && typeof agent.cancel === 'function') {
    record.original = agent.cancel;
    agent.cancel = (...args) => {
      record.count += 1;
      return record.original.apply(agent, args);
    };
  }
  return record;
}

function sessionIdFromEvents(events) {
  if (!events || typeof events.length !== 'number') return null;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event || typeof event !== 'object') continue;
    const candidates = [
      event.sessionId,
      typeof event.session === 'string' ? event.session : event.session && event.session.id,
      event.data && event.data.sessionId,
      event.data && event.data.session && event.data.session.id,
      event.payload && event.payload.sessionId,
    ];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    }
  }
  return null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== ROLE) {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('episodeTerminationControl');
  assert.ok(service, 'episodeTerminationControl must be provided by the active plugin');
  assert.equal(service.active, true, 'episode termination control must be active in this host');
  assert.equal(typeof service.ingest, 'function', 'ingest must be exposed');
  assert.equal(typeof service.stateOf, 'function', 'stateOf must be exposed');
  assert.equal(typeof service.resetSession, 'function', 'resetSession must be exposed');

  const config = service.config;
  assert.ok(config && typeof config === 'object', 'config must be readable');
  assert.ok(typeof config.maxTurns === 'number' && Number.isInteger(config.maxTurns) && config.maxTurns >= 1, 'maxTurns must be a positive integer');
  const tokenBudgetConfigured = config.maxTokens !== undefined && config.maxTokens !== null;
  assert.equal(service.missing.includes('maxTokens'), !tokenBudgetConfigured, 'maxTokens must be reported missing exactly when unset');

  const handles = [];
  const sessionIds = [];

  try {
    const finalId = 'etc-acc-final-' + globalThis.crypto.randomUUID();
    sessionIds.push(finalId);
    const finalHandle = await ctx.agents.create({ sessionId: finalId });
    handles.push(finalHandle);
    const finalAgent = finalHandle.agent;
    assert.ok(finalAgent, 'agent must be created');
    const finalCancel = armCancelSpy(finalAgent);

    const finalAnswerText = '最终答案-' + globalThis.crypto.randomUUID();
    const finalOutcome = service.ingest(finalId, { kind: 'final-answer', answer: finalAnswerText }, finalAgent);
    assert.equal(finalOutcome.terminated, true, 'final answer must terminate the episode');
    assert.equal(finalOutcome.allowToolCall, false, 'no tool call is allowed after the final answer');
    assert.ok(typeof finalOutcome.reason === 'string' && finalOutcome.reason.length > 0, 'termination reason must be recorded');
    assert.equal(finalOutcome.state.answer, finalAnswerText, 'submitted final answer must be retained');
    assert.equal(finalOutcome.state.turns, 1, 'the final answer itself counts as one turn');
    assert.equal(finalCancel.count, 1, 'termination must cancel the carrying agent once');

    const stateBeforeBlocked = service.stateOf(finalId);
    assert.ok(stateBeforeBlocked, 'state must be readable before the rejected tool call');
    const rejected = service.ingest(finalId, { kind: 'tool-call' }, finalAgent);
    assert.equal(rejected.terminated, true, 'the episode must remain terminated');
    assert.equal(rejected.allowToolCall, false, 'a tool call arriving after termination must be rejected');
    assert.equal(rejected.state.answer, finalAnswerText, 'a rejected tool call must not erase the final answer');
    assert.equal(rejected.state.turns, stateBeforeBlocked.turns, 'a rejected tool call must not add another turn');
    assert.equal(finalCancel.count, 1, 'a later rejected tool call must not cancel the agent again');

    const finishId = 'etc-acc-finish-' + globalThis.crypto.randomUUID();
    sessionIds.push(finishId);
    const finishHandle = await ctx.agents.create({ sessionId: finishId });
    handles.push(finishHandle);
    const finishAgent = finishHandle.agent;
    assert.ok(finishAgent, 'agent must be created for Finish');
    const finishCancel = armCancelSpy(finishAgent);

    const finishAnswerText = 'Finish答案-' + globalThis.crypto.randomUUID();
    const finishOutcome = service.ingest(finishId, { kind: 'finish', answer: finishAnswerText }, finishAgent);
    assert.equal(finishOutcome.terminated, true, 'Finish must terminate the episode');
    assert.equal(finishOutcome.allowToolCall, false, 'Finish must not allow another tool call');
    assert.equal(finishOutcome.state.answer, finishAnswerText, 'Finish answer must be retained');
    assert.equal(finishOutcome.state.turns, 1, 'Finish counts as one turn');
    assert.equal(finishCancel.count, 1, 'Finish termination must cancel the carrying agent once');

    const turnId = 'etc-acc-turns-' + globalThis.crypto.randomUUID();
    sessionIds.push(turnId);
    const turnHandle = await ctx.agents.create({ sessionId: turnId });
    handles.push(turnHandle);
    const turnAgent = turnHandle.agent;
    assert.ok(turnAgent, 'agent must be created for the turn budget test');
    const turnCancel = armCancelSpy(turnAgent);

    for (let turn = 0; turn < config.maxTurns; turn += 1) {
      const current = service.ingest(turnId, { kind: 'tool-call' }, turnAgent);
      assert.equal(current.terminated, false, 'the episode must continue while turns do not exceed maxTurns');
      assert.equal(current.allowToolCall, true, 'tool calls up to the turn budget must be allowed');
      assert.equal(current.state.turns, turn + 1, 'each tool call must count as one turn');
      assert.equal(turnCancel.count, 0, 'an episode still within budget must not cancel its agent');
    }

    const overTurn = service.ingest(turnId, { kind: 'tool-call' }, turnAgent);
    assert.equal(overTurn.terminated, true, 'exceeding maxTurns must terminate the episode');
    assert.equal(overTurn.allowToolCall, false, 'the tool call that exceeds maxTurns must be rejected');
    assert.equal(overTurn.state.turns, config.maxTurns + 1, 'the exceeding call must push the turn count past maxTurns');
    assert.equal(turnCancel.count, 1, 'turn-budget termination must cancel the agent once');

    const tokenId = 'etc-acc-tokens-' + globalThis.crypto.randomUUID();
    sessionIds.push(tokenId);
    const tokenHandle = await ctx.agents.create({ sessionId: tokenId });
    handles.push(tokenHandle);
    const tokenAgent = tokenHandle.agent;
    assert.ok(tokenAgent, 'agent must be created for the token budget test');
    const tokenCancel = armCancelSpy(tokenAgent);

    if (tokenBudgetConfigured) {
      const atBudget = service.ingest(tokenId, { kind: 'token-usage', tokens: config.maxTokens }, tokenAgent);
      assert.equal(atBudget.terminated, false, 'usage at exactly maxTokens must not terminate the episode');
      assert.equal(atBudget.allowToolCall, true, 'the episode must continue at exactly maxTokens');
      assert.equal(atBudget.state.tokens, config.maxTokens, 'token usage at the boundary must be accumulated');
      assert.equal(tokenCancel.count, 0, 'the agent must not be cancelled at exactly maxTokens');

      const overToken = service.ingest(tokenId, { kind: 'token-usage', tokens: 1 }, tokenAgent);
      assert.equal(overToken.terminated, true, 'exceeding maxTokens must terminate the episode');
      assert.equal(overToken.allowToolCall, false, 'token-budget termination must disallow further tool calls');
      assert.equal(overToken.state.tokens, config.maxTokens + 1, 'token usage must be accumulated beyond maxTokens');
      assert.equal(overToken.state.turns, 0, 'token-usage events are not turns');
      assert.equal(tokenCancel.count, 1, 'token-budget termination must cancel the agent once');
    } else {
      const hugeTokens = 1000000000;
      const noLimit = service.ingest(tokenId, { kind: 'token-usage', tokens: hugeTokens }, tokenAgent);
      assert.equal(noLimit.terminated, false, 'without a configured maxTokens no invented token limit may terminate the episode');
      assert.equal(noLimit.allowToolCall, true, 'without maxTokens the episode must continue');
      assert.equal(noLimit.state.tokens, hugeTokens, 'reported token usage must still be accumulated');
      assert.equal(noLimit.state.turns, 0, 'token usage must not add a turn');
      assert.equal(tokenCancel.count, 0, 'no cancellation may occur without a token-budget breach');

      const stillAllowed = service.ingest(tokenId, { kind: 'tool-call' }, tokenAgent);
      assert.equal(stillAllowed.terminated, false, 'a fresh episode without maxTokens must still allow tool calls');
      assert.equal(stillAllowed.allowToolCall, true, 'the next tool call must be allowed until another budget is exceeded');
      assert.equal(stillAllowed.state.turns, 1, 'the allowed tool call must advance the turn count');
      assert.equal(tokenCancel.count, 0, 'the agent must not be cancelled while no configured budget is exceeded');
    }
  } finally {
    for (let i = 0; i < sessionIds.length; i += 1) {
      try { service.resetSession(sessionIds[i]); } catch (error) {}
    }
    for (let i = 0; i < handles.length; i += 1) {
      try {
        if (handles[i] && typeof handles[i].dispose === 'function') await handles[i].dispose();
      } catch (error) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== ROLE) {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('episodeTerminationControl');
  assert.ok(service, 'episodeTerminationControl must be provided by the active plugin');
  assert.equal(service.active, true, 'episode termination control must be active in this host');
  assert.equal(typeof runTask, 'function', 'runTask must be supplied to integrationCheck');

  const confirmation = '验收完成-' + globalThis.crypto.randomUUID();
  const promptText = '独立验收回合：请直接输出以下完成确认，不要调用任何工具。' + confirmation;
  let sessionId = null;
  let capturedAgent = null;
  let cancelSpy = null;

  try {
    const result = await runTask({
      prompt: promptText,
      responses: [confirmation],
      before(agent) {
        capturedAgent = agent;
        if (agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
          sessionId = agent.session.id;
        } else if (agent && typeof agent.id === 'string' && agent.id.length > 0) {
          sessionId = agent.id;
        }
        cancelSpy = armCancelSpy(agent);
      },
    });

    assert.ok(result && result.requests && result.requests.length >= 1, 'runTask must perform at least one request');
    if (!sessionId) sessionId = sessionIdFromEvents(result.events);
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'the real runTask session id must be observable');

    const state = service.stateOf(sessionId);
    assert.ok(state, 'episode state must exist for the real session');
    assert.equal(state.terminated, true, 'the final assistant answer must terminate the real episode');
    assert.equal(typeof state.answer, 'string', 'the retained final answer must be a string');
    assert.ok(state.answer.includes(confirmation), 'the retained answer must contain the submitted final answer');
    assert.ok(cancelSpy && cancelSpy.count >= 1, 'real-round termination must call agent.cancel');

    const countAfterTermination = cancelSpy.count;
    const postTermination = service.ingest(sessionId, { kind: 'tool-call' }, capturedAgent);
    assert.equal(postTermination.terminated, true, 'the terminated real session must stay terminated');
    assert.equal(postTermination.allowToolCall, false, 'a subsequent tool call in the real session must be rejected');
    assert.equal(postTermination.state.answer, state.answer, 'a rejected tool call must preserve the final answer');
    assert.equal(cancelSpy.count, countAfterTermination, 'a rejected tool call must not trigger another cancellation');
  } finally {
    if (service && typeof service.resetSession === 'function' && typeof sessionId === 'string' && sessionId.length > 0) {
      try { service.resetSession(sessionId); } catch (error) {}
    }
  }
}
