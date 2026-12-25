// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTerminationControl,
  nextTerminationAction,
  isLoopActive,
  everyStepHasThoughtToolResult,
  buildAudit
} from './index.mjs';

function syntheticModel(calls, decision) {
  return {
    canGenerateFinalAnswer() { calls.can += 1; return decision; },
    generateFinalAnswer() { calls.final += 1; return 'synthetic final answer'; },
    generateTimeoutResponse() { calls.timeout += 1; return 'synthetic timeout response'; },
    observe() { calls.observe += 1; return { phase: 'observed' }; }
  };
}

test('positive', async () => {
  const control = createTerminationControl();
  const sessionId = 'positive-session';
  const calls = { can: 0, final: 0, observe: 0, timeout: 0 };
  const started = await control.start({
    sessionId,
    tmax: 2,
    currentState: { phase: 'initial' },
    model: {
      canGenerateFinalAnswer(thought, memory) {
        calls.can += 1;
        assert.equal(thought, 'ready to answer');
        assert.deepEqual(memory, []);
        return true;
      },
      generateFinalAnswer(thought, memory) {
        calls.final += 1;
        assert.equal(thought, 'ready to answer');
        assert.deepEqual(memory, []);
        return 'synthetic final answer';
      },
      generateTimeoutResponse() { calls.timeout += 1; return 'synthetic timeout'; },
      observe() { calls.observe += 1; return { phase: 'observe-called' }; }
    }
  });
  assert.equal(started.status, 'running');
  assert.equal(started.next, 'thought');
  assert.equal(started.step, 0);
  const finalResult = await control.onThought({ sessionId, thought: 'ready to answer' });
  assert.equal(finalResult.status, 'terminated');
  assert.equal(finalResult.termination_kind, 'final_answer');
  assert.equal(finalResult.termination_kild, 'final_answer');
  assert.equal(finalResult.tool_step_count, 0);
  assert.equal(finalResult.every_step_has_thought_tool_result, true);
  assert.equal(finalResult.final_answer_present, true);
  assert.equal(finalResult.timeout_response_present, false);
  assert.equal(finalResult.final_answer, 'synthetic final answer');
  assert.equal(finalResult.timeout_response, null);
  assert.deepEqual(finalResult.step_records, []);
  assert.deepEqual(calls, { can: 1, final: 1, observe: 0, timeout: 0 });
  const afterTerminated = await control.onToolResult({ sessionId, tool: 'must-not-run', toolResult: { ok: true } });
  assert.equal(afterTerminated.status, 'terminated');
  assert.equal(afterTerminated.tool_step_count, 0);
  assert.equal(calls.observe, 0);
  control.release({ sessionId });
});

test('negative', async () => {
  const control = createTerminationControl();
  const sessionId = 'negative-session';
  const calls = { can: 0, final: 0, observe: 0, timeout: 0 };
  let canFinish = false;
  await control.start({
    sessionId,
    tmax: 2,
    currentState: { phase: 'initial' },
    model: {
      canGenerateFinalAnswer() { calls.can += 1; return canFinish; },
      generateFinalAnswer() { calls.final += 1; return 'final after tool'; },
      generateTimeoutResponse() { calls.timeout += 1; return 'timeout after tool'; },
      observe(currentState, toolResult, memory) {
        calls.observe += 1;
        assert.deepEqual(currentState, { phase: 'initial' });
        assert.deepEqual(toolResult, { finding: 'ok' });
        assert.equal(memory.length, 1);
        assert.equal(memory[0].thought, 'tool needed');
        assert.equal(memory[0].tool, 'tool_a');
        return { phase: 'observed' };
      }
    }
  });
  const decision = await control.onThought({ sessionId, thought: 'tool needed' });
  assert.equal(decision.status, 'running');
  assert.equal(decision.next, 'tool_result');
  assert.equal(decision.step, 0);
  assert.equal(calls.can, 1);
  assert.equal(calls.final, 0);
  assert.equal(calls.observe, 0);
  const afterTool = await control.onToolResult({ sessionId, tool: 'tool_a', toolResult: { finding: 'ok' } });
  assert.equal(afterTool.status, 'running');
  assert.equal(afterTool.next, 'thought');
  assert.equal(afterTool.step, 1);
  assert.equal(calls.observe, 1);
  const state = control.getState({ sessionId });
  assert.equal(state.step, 1);
  assert.deepEqual(state.memory, [{ thought: 'tool needed', tool: 'tool_a', tool_result: { finding: 'ok' } }]);
  canFinish = true;
  const finalResult = await control.onThought({ sessionId, thought: 'tool result sufficient' });
  assert.equal(finalResult.status, 'terminated');
  assert.equal(finalResult.termination_kind, 'final_answer');
  assert.equal(finalResult.tool_step_count, 1);
  assert.equal(finalResult.every_step_has_thought_tool_result, true);
  assert.equal(finalResult.final_answer_present, true);
  assert.equal(finalResult.timeout_response_present, false);
  assert.equal(finalResult.final_answer, 'final after tool');
  assert.equal(finalResult.step_records.length, 1);
  assert.deepEqual(finalResult.step_records[0], { thought: 'tool needed', tool: 'tool_a', tool_result: { finding: 'ok' } });
  assert.deepEqual(calls, { can: 2, final: 1, observe: 1, timeout: 0 });
  control.release({ sessionId });
});

test('timeout boundary stops before another reason', async () => {
  const control = createTerminationControl();
  const sessionId = 'boundary-timeout';
  const calls = { can: 0, final: 0, observe: 0, timeout: 0 };
  await control.start({
    sessionId,
    tmax: 1,
    currentState: { phase: 'initial' },
    model: {
      canGenerateFinalAnswer() { calls.can += 1; return false; },
      generateFinalAnswer() { calls.final += 1; return 'not used'; },
      generateTimeoutResponse(currentState, memory) {
        calls.timeout += 1;
        assert.deepEqual(currentState, { phase: 'observed' });
        assert.equal(memory.length, 1);
        return 'timeout response';
      },
      observe() { calls.observe += 1; return { phase: 'observed' }; }
    }
  });
  const first = await control.onThought({ sessionId, thought: 'single tool step' });
  assert.equal(first.status, 'running');
  const terminal = await control.onToolResult({ sessionId, tool: 'tool_b', toolResult: { ok: true } });
  assert.equal(terminal.status, 'terminated');
  assert.equal(terminal.termination_kind, 'timeout_response');
  assert.equal(terminal.tool_step_count, 1);
  assert.equal(terminal.every_step_has_thought_tool_result, true);
  assert.equal(terminal.final_answer_present, false);
  assert.equal(terminal.timeout_response_present, true);
  assert.equal(terminal.final_answer, null);
  assert.equal(terminal.timeout_response, 'timeout response');
  assert.deepEqual(calls, { can: 1, final: 0, observe: 1, timeout: 1 });
  control.release({ sessionId });
});

test('tmax zero returns timeout immediately with zero steps', async () => {
  const control = createTerminationControl();
  const sessionId = 'zero-bound';
  const calls = { can: 0, final: 0, observe: 0, timeout: 0 };
  const result = await control.start({
    sessionId,
    tmax: 0,
    currentState: { phase: 'initial' },
    model: {
      canGenerateFinalAnswer() { calls.can += 1; return true; },
      generateFinalAnswer() { calls.final += 1; return 'unused'; },
      generateTimeoutResponse(currentState, memory) {
        calls.timeout += 1;
        assert.deepEqual(currentState, { phase: 'initial' });
        assert.deepEqual(memory, []);
        return 'synthetic timeout';
      },
      observe() { calls.observe += 1; return { phase: 'observed' }; }
    }
  });
  assert.equal(result.status, 'terminated');
  assert.equal(result.termination_kind, 'timeout_response');
  assert.equal(result.tool_step_count, 0);
  assert.equal(result.every_step_has_thought_tool_result, true);
  assert.equal(result.final_answer_present, false);
  assert.equal(result.timeout_response_present, true);
  assert.equal(result.timeout_response, 'synthetic timeout');
  assert.deepEqual(result.step_records, []);
  assert.deepEqual(calls, { can: 0, final: 0, observe: 0, timeout: 1 });
  assert.equal(control.release({ sessionId }), true);
});

test('decision order and validation', () => {
  assert.equal(isLoopActive(0, 1), true);
  assert.equal(isLoopActive(1, 1), false);
  assert.equal(nextTerminationAction({ step: 1, tmax: 1, canGenerateFinalAnswer: true }), 'timeout_response');
  assert.equal(nextTerminationAction({ step: 0, tmax: 1, canGenerateFinalAnswer: true }), 'final_answer');
  assert.equal(nextTerminationAction({ step: 0, tmax: 1, canGenerateFinalAnswer: false }), 'continue');
  assert.throws(() => nextTerminationAction({ step: 0, tmax: 1 }), /boolean/);
  assert.throws(() => isLoopActive(-1, 2), /non-negative/);
  assert.throws(() => isLoopActive(0, 1.5), /non-negative/);
});

test('step record audit and empty truth', () => {
  assert.equal(everyStepHasThoughtToolResult([]), true);
  assert.equal(everyStepHasThoughtToolResult([{ thought: 't', tool: 'x', tool_result: { ok: true } }]), true);
  assert.equal(everyStepHasThoughtToolResult([{ thought: '', tool: 'x', tool_result: { ok: true } }]), false);
  assert.equal(everyStepHasThoughtToolResult([{ thought: 't', tool: '', tool_result: { ok: true } }]), false);
  assert.equal(everyStepHasThoughtToolResult([{ thought: 't', tool: 'x', tool_result: null }]), false);
  assert.equal(everyStepHasThoughtToolResult([{ thought: 't', tool: 'x' }]), false);
  assert.throws(() => everyStepHasThoughtToolResult(null), /array/);
});

test('audit fields are computed from state', () => {
  const audit = buildAudit({
    terminationKind: 'final_answer',
    step: 0,
    memory: [],
    finalAnswer: 'answer',
    timeoutResponse: null
  });
  assert.equal(audit.termination_kind, 'final_answer');
  assert.equal(audit.termination_kild, 'final_answer');
  assert.equal(audit.tool_step_count, 0);
  assert.equal(audit.every_step_has_thought_tool_result, true);
  assert.equal(audit.final_answer_present, true);
  assert.equal(audit.timeout_response_present, false);
  assert.equal(audit.final_answer, 'answer');
  assert.equal(audit.timeout_response, null);
  assert.deepEqual(audit.step_records, []);
  const timeoutAudit = buildAudit({
    terminationKind: 'timeout_response',
    step: 1,
    memory: [{ thought: 'think', tool: 'tool-x', tool_result: { ok: true } }],
    finalAnswer: null,
    timeoutResponse: 'timeout'
  });
  assert.equal(timeoutAudit.timeout_response_present, true);
  assert.equal(timeoutAudit.final_answer_present, false);
  assert.equal(timeoutAudit.every_step_has_thought_tool_result, true);
  assert.equal(timeoutAudit.tool_step_count, 1);
});

test('sessions are isolated and released', async () => {
  const control = createTerminationControl();
  const callsA = { can: 0, final: 0, observe: 0, timeout: 0 };
  const callsB = { can: 0, final: 0, observe: 0, timeout: 0 };
  await control.start({ sessionId: 'iso-a', tmax: 1, currentState: {}, model: syntheticModel(callsA, true) });
  await control.start({ sessionId: 'iso-b', tmax: 1, currentState: {}, model: syntheticModel(callsB, true) });
  const fin = await control.onThought({ sessionId: 'iso-a', thought: 'answer now' });
  assert.equal(fin.termination_kind, 'final_answer');
  assert.equal(control.getState({ sessionId: 'iso-b' }).phase, 'awaiting_thought');
  assert.equal(control.getState({ sessionId: 'iso-b' }).step, 0);
  assert.equal(control.release({ sessionId: 'iso-a' }), true);
  assert.equal(control.getState({ sessionId: 'iso-a' }), null);
  assert.equal(control.getState({ sessionId: 'iso-b' }).step, 0);
  assert.equal(control.release({ sessionId: 'iso-b' }), true);
});

test('invalid inputs and model callbacks are rejected', async () => {
  const control = createTerminationControl();
  await assert.rejects(async () => control.start({ sessionId: 'bad-tmax', tmax: -1, currentState: {}, model: {} }), /non-negative/);
  await assert.rejects(async () => control.start({ sessionId: 'bad-state', tmax: 1, model: {} }), /currentState/);
  await assert.rejects(async () => control.start({ sessionId: 'bad-model', tmax: 1, currentState: {}, model: null }), /model/);
  assert.throws(() => control.getState({}), /sessionId/);
  await control.start({ sessionId: 'missing-can', tmax: 1, currentState: {}, model: {} });
  await assert.rejects(async () => control.onThought({ sessionId: 'missing-can', thought: 'x' }), /canGenerateFinalAnswer/);
  control.release({ sessionId: 'missing-can' });
  await control.start({
    sessionId: 'bad-boolean',
    tmax: 1,
    currentState: {},
    model: { canGenerateFinalAnswer: () => 'yes' }
  });
  await assert.rejects(async () => control.onThought({ sessionId: 'bad-boolean', thought: 'x' }), /boolean/);
  assert.equal(control.getState({ sessionId: 'bad-boolean' }).phase, 'awaiting_thought');
  control.release({ sessionId: 'bad-boolean' });
  await assert.rejects(async () => control.onToolResult({ sessionId: 'none', tool: 'x', toolResult: {} }), /no active run/);
  await control.start({
    sessionId: 'missing-observe',
    tmax: 2,
    currentState: {},
    model: { canGenerateFinalAnswer: () => false }
  });
  const allowed = await control.onThought({ sessionId: 'missing-observe', thought: 'x' });
  assert.equal(allowed.status, 'running');
  await assert.rejects(async () => control.onToolResult({ sessionId: 'missing-observe', tool: 't', toolResult: {} }), /observe/);
  assert.equal(control.getState({ sessionId: 'missing-observe' }).step, 0);
  control.release({ sessionId: 'missing-observe' });
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('agentLoopTerminationControl');
  assert.ok(
    control && typeof control.start === 'function' && typeof control.onThought === 'function' &&
    typeof control.onToolResult === 'function' && typeof control.release === 'function',
    'agentLoopTerminationControl service is not available'
  );
  const suffix = globalThis.crypto.randomUUID();
  const finalSessionId = `agt-loop-term-runtime-final-${suffix}`;
  const timeoutSessionId = `agt-loop-term-runtime-timeout-${suffix}`;
  try {
    const calls = { can: 0, final: 0, observe: 0, timeout: 0 };
    const started = await control.start({
      sessionId: finalSessionId,
      tmax: 2,
      currentState: { stage: 'initial' },
      model: {
        canGenerateFinalAnswer(thought, memory) {
          calls.can += 1;
          assert.equal(thought, 'abstract thought ready');
          assert.equal(memory.length, 0);
          return true;
        },
        generateFinalAnswer(thought, memory) {
          calls.final += 1;
          assert.equal(thought, 'abstract thought ready');
          assert.equal(memory.length, 0);
          return 'synthetic final answer';
        },
        generateTimeoutResponse() { calls.timeout += 1; return 'synthetic timeout response'; },
        observe() { calls.observe += 1; return { stage: 'observed' }; }
      }
    });
    assert.equal(started.status, 'running');
    assert.equal(started.next, 'thought');
    const finalResult = await control.onThought({ sessionId: finalSessionId, thought: 'abstract thought ready' });
    assert.equal(finalResult.status, 'terminated');
    assert.equal(finalResult.termination_kind, 'final_answer');
    assert.equal(finalResult.tool_step_count, 0);
    assert.equal(finalResult.every_step_has_thought_tool_result, true);
    assert.equal(finalResult.final_answer_present, true);
    assert.equal(finalResult.timeout_response_present, false);
    assert.equal(finalResult.final_answer, 'synthetic final answer');
    assert.deepEqual(calls, { can: 1, final: 1, observe: 0, timeout: 0 });

    const timeoutCalls = { can: 0, final: 0, observe: 0, timeout: 0 };
    await control.start({
      sessionId: timeoutSessionId,
      tmax: 1,
      currentState: { stage: 'initial' },
      model: {
        canGenerateFinalAnswer() { timeoutCalls.can += 1; return false; },
        generateFinalAnswer() { timeoutCalls.final += 1; return 'unused'; },
        generateTimeoutResponse(currentState, memory) {
          timeoutCalls.timeout += 1;
          assert.equal(currentState.stage, 'observed');
          assert.equal(memory.length, 1);
          return 'synthetic timeout response';
        },
        observe(currentState, toolResult, memory) {
          timeoutCalls.observe += 1;
          assert.equal(currentState.stage, 'initial');
          assert.deepEqual(toolResult, { ok: true });
          assert.equal(memory.length, 1);
          return { stage: 'observed' };
        }
      }
    });
    const mid = await control.onThought({ sessionId: timeoutSessionId, thought: 'abstract tool step needed' });
    assert.equal(mid.status, 'running');
    assert.equal(mid.next, 'tool_result');
    assert.equal(mid.step, 0);
    const timeoutResult = await control.onToolResult({
      sessionId: timeoutSessionId,
      tool: 'runtime_synthetic_tool',
      toolResult: { ok: true }
    });
    assert.equal(timeoutResult.status, 'terminated');
    assert.equal(timeoutResult.termination_kind, 'timeout_response');
    assert.equal(timeoutResult.tool_step_count, 1);
    assert.equal(timeoutResult.every_step_has_thought_tool_result, true);
    assert.equal(timeoutResult.final_answer_present, false);
    assert.equal(timeoutResult.timeout_response_present, true);
    assert.equal(timeoutResult.timeout_response, 'synthetic timeout response');
    assert.deepEqual(timeoutCalls, { can: 1, final: 0, observe: 1, timeout: 1 });
  } finally {
    control.release({ sessionId: finalSessionId });
    control.release({ sessionId: timeoutSessionId });
  }
}