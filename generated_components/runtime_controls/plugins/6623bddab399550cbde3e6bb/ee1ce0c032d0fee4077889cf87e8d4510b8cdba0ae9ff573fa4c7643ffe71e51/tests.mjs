// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionState,
  stepSessionState,
  isToolAllowed,
  isFinishTool,
  isOutputBudgetExhausted,
  isTurnStartEvent,
  isTurnEndEvent,
  isToolCallEvent,
  getToolName,
  parseAnswerBlock,
  normaliseAnswerValue,
  extractRecords,
  extractAnswerFromRecords,
  parseFinalAnswer,
  buildAnswerOnlyInstruction
} from './index.mjs';

test('positive', () => {
  const budgetEvent = { type: 'turn/end', data: { reason: 'length' } };
  assert.equal(isOutputBudgetExhausted(budgetEvent), true, 'budget exhaustion detected');
  let state = createSessionState('session-positive');
  let out = stepSessionState(state, 'budget-exhausted', { alreadyAnswered: false });
  assert.equal(out.action, 'trigger-answer-only', 'budget exhaustion triggers one answer-only round');
  state = out.state;
  assert.equal(state.status, 'answer-only-pending');
  assert.equal(state.triggered, true);
  assert.equal(state.answerOnlyRounds, 1);
  assert.equal(isToolAllowed(state, 'search_ehr'), false, 'retrieval denied during answer-only round');
  assert.equal(isToolAllowed(state, 'finish'), true, 'finish allowed during answer-only round');
  out = stepSessionState(state, 'budget-exhausted', { alreadyAnswered: false });
  assert.equal(out.action, 'ignore', 'duplicate budget exhaustion does not trigger again');
  state = out.state;
  assert.equal(state.answerOnlyRounds, 1);
  out = stepSessionState(state, 'turn-start', {});
  assert.equal(out.state.answerRoundStarted, true);
  state = out.state;
  const answerText = 'Final reply <answer>' + JSON.stringify({ answer: 'A' }) + '</answer>';
  const parsed = parseFinalAnswer({ messages: [
    { role: 'user', content: 'answer only' },
    { role: 'assistant', content: [{ type: 'text', text: answerText }] }
  ] });
  assert.deepEqual(parsed, { answer: { answer: 'A' }, source: 'answer-block' });
  out = stepSessionState(state, 'turn-end', { finalAnswer: parsed ? parsed.answer : null, answerSource: parsed ? parsed.source : null });
  assert.equal(out.action, 'finalize');
  state = out.state;
  assert.equal(state.status, 'closed');
  assert.deepEqual(state.finalAnswer, { answer: 'A' });
  assert.equal(state.answerSource, 'answer-block');
  out = stepSessionState(state, 'turn-start', {});
  assert.equal(out.action, 'reject', 'later round rejected after close');
  assert.equal(out.reason, 'session-closed');
  out = stepSessionState(state, 'tool-call', { toolName: 'finish' });
  assert.equal(out.action, 'reject', 'later tool call rejected after close');
  assert.equal(isToolAllowed(state, 'finish'), false);
});

test('negative', () => {
  const normalEnd = { type: 'turn/end', data: { reason: 'finish' } };
  assert.equal(isOutputBudgetExhausted(normalEnd), false, 'normal finish is not budget exhaustion');
  const state = createSessionState('session-negative');
  let out = stepSessionState(state, 'turn-end', {});
  assert.equal(out.action, 'ignore');
  assert.equal(out.state.status, 'idle');
  assert.equal(out.state.triggered, false);
  assert.equal(isToolAllowed(out.state, 'search_ehr'), true);
  out = stepSessionState(state, 'budget-exhausted', { alreadyAnswered: true });
  assert.equal(out.action, 'ignore', 'already answered question does not trigger');
  assert.equal(out.state.triggered, false);
  assert.equal(out.state.status, 'idle');
});

test('event detection boundaries', () => {
  assert.equal(isOutputBudgetExhausted(null), false);
  assert.equal(isOutputBudgetExhausted({ type: 'turn/end', data: { reason: 'finish' } }), false);
  assert.equal(isOutputBudgetExhausted({ type: 'turn/end', data: { reason: 'stop' } }), false);
  assert.equal(isOutputBudgetExhausted({ type: 'turn/end', data: { reason: 'length' } }), true);
  assert.equal(isOutputBudgetExhausted({ type: 'token-limit' }), true);
  assert.equal(isOutputBudgetExhausted({ type: 'output-budget-exhausted' }), true);
  assert.equal(isOutputBudgetExhausted({ type: 'custom/limit' }, { outputBudgetExhaustedEventTypes: ['custom/limit'] }), true);
  assert.equal(isOutputBudgetExhausted({ type: 'turn/end', data: { status: 'length' } }), true);
});

test('answer parsing and finish compatibility', () => {
  const diagnosisJson = JSON.stringify({ diagnosis: ['A'] });
  assert.deepEqual(normaliseAnswerValue(diagnosisJson), { diagnosis: ['A'] });
  assert.deepEqual(normaliseAnswerValue('plain'), { answer: 'plain' });
  assert.deepEqual(parseAnswerBlock('x <answer>' + diagnosisJson + '</answer>'), { diagnosis: ['A'] });
  const twoBlocks = '<answer>' + JSON.stringify({ a: 1 }) + '</answer><answer>' + JSON.stringify({ a: 2 }) + '</answer>';
  assert.deepEqual(parseAnswerBlock(twoBlocks), { a: 2 });
  assert.equal(parseAnswerBlock('no block'), null);
  const finishRecords = [
    { role: 'user', content: 'answer only' },
    { role: 'assistant', content: [{ type: 'tool-call', name: 'finish', arguments: diagnosisJson }] }
  ];
  assert.deepEqual(extractAnswerFromRecords(finishRecords), { answer: { diagnosis: ['A'] }, source: 'finish' });
  const blockRecords = [
    { role: 'user', content: 'answer only' },
    { role: 'assistant', content: [{ type: 'text', text: '<answer>' + JSON.stringify({ answer: 'block' }) + '</answer>' }] }
  ];
  assert.deepEqual(extractAnswerFromRecords(blockRecords), { answer: { answer: 'block' }, source: 'answer-block' });
  const preferFinish = [
    { role: 'assistant', content: [
      { type: 'tool-call', name: 'finish', arguments: JSON.stringify({ src: 'finish' }) },
      { type: 'text', text: '<answer>' + JSON.stringify({ src: 'block' }) + '</answer>' }
    ] }
  ];
  assert.deepEqual(extractAnswerFromRecords(preferFinish), { answer: { src: 'finish' }, source: 'finish' });
  const resultAfter = [
    { role: 'assistant', content: '<answer>' + JSON.stringify({ a: 1 }) + '</answer>' },
    { type: 'tool/result', name: 'finish', arguments: JSON.stringify({ a: 2 }) }
  ];
  assert.deepEqual(extractAnswerFromRecords(resultAfter), { answer: { a: 1 }, source: 'answer-block' });
});

test('record shapes and event helpers', () => {
  assert.deepEqual(extractRecords([{ a: 1 }]), [{ a: 1 }]);
  assert.deepEqual(extractRecords({ messages: [{ a: 1 }] }), [{ a: 1 }]);
  assert.deepEqual(extractRecords({ session: { events: [{ b: 2 }] } }), [{ b: 2 }]);
  assert.equal(isTurnStartEvent({ type: 'turn/start' }), true);
  assert.equal(isTurnEndEvent({ type: 'turn/end' }), true);
  assert.equal(isToolCallEvent({ type: 'tool/call', name: 'search' }), true);
  assert.equal(isToolCallEvent({ type: 'tool/result', name: 'finish' }), false);
  assert.equal(getToolName({ type: 'tool/call', data: { name: 'search' } }), 'search');
  assert.equal(isFinishTool('finish'), true);
  assert.equal(isFinishTool('custom_finish', { finishToolName: 'custom_finish' }), true);
  assert.equal(isFinishTool('custom_finish'), false);
  const instruction = buildAnswerOnlyInstruction({ finishToolName: 'custom_finish' });
  assert.ok(instruction.includes('custom_finish'));
  assert.ok(instruction.includes('<answer>'));
  assert.equal(isToolAllowed(null, 'anything'), true);
  const pending = stepSessionState(createSessionState('s-pending'), 'budget-exhausted', { alreadyAnswered: false }).state;
  assert.equal(isToolAllowed(pending, 'search'), false);
  assert.equal(isToolAllowed(pending, 'finish'), true);
  assert.equal(isToolAllowed(pending, 'custom_finish', { finishToolName: 'custom_finish' }), true);
  assert.equal(isToolAllowed(pending, 'search', { finishToolName: 'custom_finish' }), false);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medOutputBudgetFinalization');
  assert.ok(service, 'medOutputBudgetFinalization service is registered');
  const made = [];
  try {
    const sid = 'obfc-runtime-' + globalThis.crypto.randomUUID();
    const createdFirst = await ctx.agents.create({ sessionId: sid });
    made.push(createdFirst);
    const firstAgent = createdFirst?.agent;
    assert.ok(firstAgent && firstAgent.session, 'created agent exposes a session');
    assert.equal(service.canStartTurn(sid), true, 'fresh session allows turns');
    const triggered = await service.handleSessionEvent(firstAgent.session, { type: 'turn/end', data: { reason: 'length' } }, { enqueue: false, agent: firstAgent });
    assert.equal(triggered.action, 'trigger-answer-only', 'budget exhaustion triggers answer-only');
    const pendingState = service.getSessionState(sid);
    assert.ok(pendingState, 'session state exists after trigger');
    assert.equal(pendingState.status, 'answer-only-pending');
    assert.equal(pendingState.triggered, true);
    assert.equal(pendingState.answerOnlyRounds, 1);
    assert.equal(service.canUseTool(sid, 'search_ehr'), false, 'retrieval tool denied in answer-only round');
    assert.equal(service.canUseTool(sid, 'finish'), true, 'finish tool allowed in answer-only round');
    const duplicate = await service.handleSessionEvent(firstAgent.session, { type: 'output-budget-exhausted' }, { enqueue: false, agent: firstAgent });
    assert.equal(duplicate.action, 'ignore', 'duplicate trigger ignored');
    const started = await service.handleSessionEvent(firstAgent.session, { type: 'turn/start' }, { enqueue: false, agent: firstAgent });
    assert.equal(started.action, 'mark-answer-round-start');
    const finished = await service.handleSessionEvent(firstAgent.session, { type: 'turn/end', data: { reason: 'finish' } }, { enqueue: false, agent: firstAgent });
    assert.equal(finished.action, 'finalize');
    assert.equal(service.canStartTurn(sid), false, 'closed session rejects later rounds');
    assert.equal(service.canUseTool(sid, 'finish'), false, 'closed session rejects later tools');
    const rejected = await service.handleSessionEvent(firstAgent.session, { type: 'turn/start' }, { enqueue: false, agent: firstAgent });
    assert.equal(rejected.action, 'reject');
    const sidSecond = 'obfc-runtime-' + globalThis.crypto.randomUUID();
    const createdSecond = await ctx.agents.create({ sessionId: sidSecond });
    made.push(createdSecond);
    const secondAgent = createdSecond?.agent;
    assert.ok(secondAgent && secondAgent.session, 'second created agent exposes a session');
    const untouched = await service.handleSessionEvent(secondAgent.session, { type: 'turn/end', data: { reason: 'finish' } }, { enqueue: false, agent: secondAgent });
    assert.equal(untouched.action, 'ignore', 'normal session event does not trigger');
    assert.equal(service.getSessionState(sidSecond), null, 'unaffected session has no control state');
    assert.equal(service.canUseTool(sidSecond, 'search_ehr'), true, 'unaffected session tools remain allowed');
  } finally {
    for (let index = made.length - 1; index >= 0; index -= 1) {
      const item = made[index];
      if (item && typeof item.dispose === 'function') {
        try {
          await item.dispose();
        } catch (_) {}
      }
    }
  }
}
