function snapshotOf(control, sessionId) {
  const state = control.getState({ sessionId });
  if (!state) return null;
  return {
    phase: state.phase,
    step: state['step'],
    terminationKind: state.terminationKind,
    finalAnswer: state.finalAnswer,
    timeoutResponse: state.timeoutResponse,
    memoryLength: Array.isArray(state.memory) ? state.memory.length : -1
  };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const control = ctx.reflect.get('agentLoopTerminationControl');
    assert.ok(
      control &&
        typeof control.start === 'function' &&
        typeof control.onThought === 'function' &&
        typeof control.onToolResult === 'function' &&
        typeof control.getState === 'function' &&
        typeof control.release === 'function' &&
        typeof control.clearAll === 'function',
      'agentLoopTerminationControl service is unavailable'
    );

    const suffix = globalThis.crypto.randomUUID();
    const created = [];

    try {
      // Positive path: CanGenerateFinalAnswer is true while step < tmax,
      // so the loop returns final_answer immediately and no tool step occurs.
      const finalSession = `runtime-final-${suffix}`;
      created.push(finalSession);
      const finalCalls = { can: 0, final: 0, obersve: 0, timeout: 0 };
      const finalStart = await control.start({
        sessionId: finalSession,
        tmax: 2,
        currentState: { stage: 'initial-final' },
        model: {
          canGenerateFinalAnswer(thought, memory) {
            finalCalls.can += 1;
            assert.equal(thought, 'answer ready from new input');
            assert.equal(memory.length, 0);
            return true;
          },
          generateFinalAnswer(thought, memory) {
            finalCalls.final += 1;
            assert.equal(thought, 'answer ready from new input');
            assert.equal(memory.length, 0);
            return 'independent final answer';
          },
          generateTimeoutResponse() {
            finalCalls.timeout += 1;
            return 'unused timeout';
          },
          observe() {
            finalCalls.obersve += 1;
            return { stage: 'must-not-observe' };
          }
        }
      });
      assert.equal(finalStart.status, 'running');
      assert.equal(finalStart.next, 'thought');
      assert.equal(control.getState({ sessionId: finalSession })['step'], 0);

      const finalResult = await control.onThought({
        sessionId: finalSession,
        thought: 'answer ready from new input'
      });
      assert.equal(finalResult.status, 'terminated');
      assert.equal(finalResult.termination_kind, 'final_answer');
      assert.equal(finalResult.termination_kild, 'final_answer');
      assert.equal(finalResult.tool_step_count, 0);
      assert.equal(finalResult.every_step_has_thought_tool_result, true);
      assert.equal(finalResult.final_answer_present, true);
      assert.equal(finalResult.timeout_response_present, false);
      assert.equal(finalResult.final_answer, 'independent final answer');
      assert.equal(finalResult.timeout_response, null);
      assert.deepEqual(finalResult.step_records, []);
      assert.deepEqual(finalCalls, { can: 1, final: 1, obersve: 0, timeout: 0 });
      assert.equal(control.getState({ sessionId: finalSession })['step'], 0);
      assert.equal(control.getState({ sessionId: finalSession }).phase, 'terminated');

      // A terminated run must not execute a late tool result.
      const lateResult = await control.onToolResult({
        sessionId: finalSession,
        tool: 'must-not-run',
        toolResult: { ok: true }
      });
      assert.equal(lateResult.status, 'terminated');
      assert.equal(lateResult.termination_kind, 'final_answer');
      assert.equal(lateResult.tool_step_count, 0);
      assert.equal(finalCalls.obersve, 0);

      // Boundary path: continue until step == tmax, then return timeout_response
      // without another thought check or tool step.
      const timeoutSession = `runtime-timeout-${suffix}`;
      created.push(timeoutSession);
      const timeoutCalls = { can: 0, final: 0, obersve: 0, timeout: 0 };
      await control.start({
        sessionId: timeoutSession,
        tmax: 2,
        currentState: { stage: 'initial-timeout' },
        model: {
          canGenerateFinalAnswer(thought, memory) {
            timeoutCalls.can += 1;
            if (timeoutCalls.can === 1) {
              assert.equal(thought, 'need first tool');
              assert.equal(memory.length, 0);
            } else {
              assert.equal(thought, 'need second tool');
              assert.equal(memory.length, 1);
              assert.equal(memory[0].tool, 'tool-alpha');
            }
            return false;
          },
          generateFinalAnswer() {
            timeoutCalls.final += 1;
            return 'unused final';
          },
          generateTimeoutResponse(currentState, memory) {
            timeoutCalls.timeout += 1;
            assert.equal(currentState.stage, 'observed-second');
            assert.equal(memory.length, 2);
            assert.deepEqual(memory[0], {
              thought: 'need first tool',
              tool: 'tool-alpha',
              tool_result: { value: 11 }
            });
            assert.deepEqual(memory[1], {
              thought: 'need second tool',
              tool: 'tool-beta',
              tool_result: { value: 22 }
            });
            return 'independent timeout response';
          },
          observe(currentState, toolResult, memory) {
            timeoutCalls.obersve += 1;
            if (timeoutCalls.obersve === 1) {
              assert.equal(currentState.stage, 'initial-timeout');
              assert.deepEqual(toolResult, { value: 11 });
              assert.equal(memory.length, 1);
              return { stage: 'observed-first' };
            }
            assert.equal(currentState.stage, 'observed-first');
            assert.deepEqual(toolResult, { value: 22 });
            assert.equal(memory.length, 2);
            return { stage: 'observed-second' };
          }
        }
      });

      const firstThought = await control.onThought({
        sessionId: timeoutSession,
        thought: 'need first tool'
      });
      assert.equal(firstThought.status, 'running');
      assert.equal(firstThought.next, 'tool_result');
      assert.equal(control.getState({ sessionId: timeoutSession })['step'], 0);

      const firstTool = await control.onToolResult({
        sessionId: timeoutSession,
        tool: 'tool-alpha',
        toolResult: { value: 11 }
      });
      assert.equal(firstTool.status, 'running');
      assert.equal(firstTool.next, 'thought');
      assert.equal(control.getState({ sessionId: timeoutSession })['step'], 1);
      assert.equal(timeoutCalls.can, 1);
      assert.equal(timeoutCalls.obersve, 1);

      const secondThought = await control.onThought({
        sessionId: timeoutSession,
        thought: 'need second tool'
      });
      assert.equal(secondThought.status, 'running');
      assert.equal(secondThought.next, 'tool_result');

      const secondTool = await control.onToolResult({
        sessionId: timeoutSession,
        tool: 'tool-beta',
        toolResult: { value: 22 }
      });
      assert.equal(secondTool.status, 'terminated');
      assert.equal(secondTool.termination_kind, 'timeout_response');
      assert.equal(secondTool.termination_kild, 'timeout_response');
      assert.equal(secondTool.tool_step_count, 2);
      assert.equal(secondTool.every_step_has_thought_tool_result, true);
      assert.equal(secondTool.final_answer_present, false);
      assert.equal(secondTool.timeout_response_present, true);
      assert.equal(secondTool.final_answer, null);
      assert.equal(secondTool.timeout_response, 'independent timeout response');
      assert.deepEqual(secondTool.step_records, [
        { thought: 'need first tool', tool: 'tool-alpha', tool_result: { value: 11 } },
        { thought: 'need second tool', tool: 'tool-beta', tool_result: { value: 22 } }
      ]);
      assert.deepEqual(timeoutCalls, { can: 2, final: 0, obersve: 2, timeout: 1 });

      // Once the budget is exhausted, no further model decision may run.
      const afterTimeout = await control.onThought({
        sessionId: timeoutSession,
        thought: 'must not be reasoned'
      });
      assert.equal(afterTimeout.status, 'terminated');
      assert.equal(afterTimeout.termination_kind, 'timeout_response');
      assert.equal(afterTimeout.tool_step_count, 2);
      assert.equal(timeoutCalls.can, 2);

      // Positive path after a prior tool step: final answer must preserve the
      // already executed tool step count and prevent any new tool step.
      const afterToolFinalSession = `runtime-final-after-tool-${suffix}`;
      created.push(afterToolFinalSession);
      const afterToolCalls = { can: 0, final: 0, obersve: 0, timeout: 0 };
      await control.start({
        sessionId: afterToolFinalSession,
        tmax: 2,
        currentState: { stage: 'initial-after-tool' },
        model: {
          canGenerateFinalAnswer(thought, memory) {
            afterToolCalls.can += 1;
            if (afterToolCalls.can === 1) {
              assert.equal(thought, 'one tool needed');
              assert.equal(memory.length, 0);
              return false;
            }
            assert.equal(thought, 'can answer now');
            assert.equal(memory.length, 1);
            assert.equal(memory[0].tool, 'tool-one');
            return true;
          },
          generateFinalAnswer(thought, memory) {
            afterToolCalls.final += 1;
            assert.equal(thought, 'can answer now');
            assert.equal(memory.length, 1);
            return 'final answer after one tool';
          },
          generateTimeoutResponse() {
            afterToolCalls.timeout += 1;
            return 'unused timeout after tool';
          },
          observe(currentState, toolResult, memory) {
            afterToolCalls.obersve += 1;
            assert.equal(currentState.stage, 'initial-after-tool');
            assert.deepEqual(toolResult, { score: 0.9 });
            assert.equal(memory.length, 1);
            return { stage: 'observed-after-tool' };
          }
        }
      });

      const tBeforeTool = await control.onThought({
        sessionId: afterToolFinalSession,
        thought: 'one tool needed'
      });
      assert.equal(tBeforeTool.status, 'running');
      const toolDone = await control.onToolResult({
        sessionId: afterToolFinalSession,
        tool: 'tool-one',
        toolResult: { score: 0.9 }
      });
      assert.equal(toolDone.status, 'running');
      assert.equal(control.getState({ sessionId: afterToolFinalSession })['step'], 1);
      const finalAfterTool = await control.onThought({
        sessionId: afterToolFinalSession,
        thought: 'can answer now'
      });
      assert.equal(finalAfterTool.status, 'terminated');
      assert.equal(finalAfterTool.termination_kind, 'final_answer');
      assert.equal(finalAfterTool.tool_step_count, 1);
      assert.equal(finalAfterTool.final_answer, 'final answer after one tool');
      assert.equal(finalAfterTool.timeout_response, null);
      assert.equal(finalAfterTool.final_answer_present, true);
      assert.equal(finalAfterTool.timeout_response_present, false);
      assert.deepEqual(finalAfterTool.step_records, [
        { thought: 'one tool needed', tool: 'tool-one', tool_result: { score: 0.9 } }
      ]);
      assert.deepEqual(afterToolCalls, { can: 2, final: 1, obersve: 1, timeout: 0 });

      // Zero budget: immediately return timeout_response with zero steps.
      const zeroSession = `runtime-zero-${suffix}`;
      created.push(zeroSession);
      const zeroCalls = { can: 0, final: 0, obersve: 0, timeout: 0 };
      const zeroResult = await control.start({
        sessionId: zeroSession,
        tmax: 0,
        currentState: { stage: 'initial-zero' },
        model: {
          canGenerateFinalAnswer() {
            zeroCalls.can += 1;
            return true;
          },
          generateFinalAnswer() {
            zeroCalls.final += 1;
            return 'unused final zero';
          },
          generateTimeoutResponse(currentState, memory) {
            zeroCalls.timeout += 1;
            assert.equal(currentState.stage, 'initial-zero');
            assert.equal(memory.length, 0);
            return 'zero budget timeout';
          },
          observe() {
            zeroCalls.obersve += 1;
            return { stage: 'must-not-observe-zero' };
          }
        }
      });
      assert.equal(zeroResult.status, 'terminated');
      assert.equal(zeroResult.termination_kind, 'timeout_response');
      assert.equal(zeroResult.termination_kild, 'timeout_response');
      assert.equal(zeroResult.tool_step_count, 0);
      assert.equal(zeroResult.every_step_has_thought_tool_result, true);
      assert.equal(zeroResult.final_answer_present, false);
      assert.equal(zeroResult.timeout_response_present, true);
      assert.equal(zeroResult.final_answer, null);
      assert.equal(zeroResult.timeout_response, 'zero budget timeout');
      assert.deepEqual(zeroResult.step_records, []);
      assert.deepEqual(zeroCalls, { can: 0, final: 0, obersve: 0, timeout: 1 });

      // Session isolation: one session reaching final_answer must not alter the
      // pending state of another session.
      const isolatedA = `runtime-isolated-a-${suffix}`;
      const isolatedB = `runtime-isolated-b-${suffix}`;
      created.push(isolatedA, isolatedB);
      const isolatedCalls = { aObserve: 0, aTimeout: 0, bFinal: 0 };
      await control.start({
        sessionId: isolatedA,
        tmax: 1,
        currentState: { stage: 'isolated-a-initial' },
        model: {
          canGenerateFinalAnswer() {
            return false;
          },
          generateFinalAnswer() {
            assert.fail('isolated A must not generate final answer');
          },
          generateTimeoutResponse(currentState, memory) {
            isolatedCalls.aTimeout += 1;
            assert.equal(currentState.stage, 'isolated-a-observed');
            assert.equal(memory.length, 1);
            return 'isolated A timeout';
          },
          observe(currentState, toolResult, memory) {
            isolatedCalls.aObserve += 1;
            assert.equal(currentState.stage, 'isolated-a-initial');
            assert.deepEqual(toolResult, { id: 'a-1' });
            assert.equal(memory.length, 1);
            return { stage: 'isolated-a-observed' };
          }
        }
      });
      await control.start({
        sessionId: isolatedB,
        tmax: 1,
        currentState: { stage: 'isolated-b-initial' },
        model: {
          canGenerateFinalAnswer(thought, memory) {
            assert.equal(thought, 'isolated B final thought');
            assert.equal(memory.length, 0);
            return true;
          },
          generateFinalAnswer() {
            isolatedCalls.bFinal += 1;
            return 'isolated B final';
          },
          generateTimeoutResponse() {
            assert.fail('isolated B must not timeout');
          },
          observe() {
            assert.fail('isolated B must not observe');
          }
        }
      });
      const isoAThought = await control.onThought({
        sessionId: isolatedA,
        thought: 'isolated A needs tool'
      });
      assert.equal(isoAThought.status, 'running');
      const isoBThought = await control.onThought({
        sessionId: isolatedB,
        thought: 'isolated B final thought'
      });
      assert.equal(isoBThought.termination_kind, 'final_answer');
      assert.equal(isolatedCalls.bFinal, 1);
      const isoAStateBefore = control.getState({ sessionId: isolatedA });
      assert.equal(isoAStateBefore.phase, 'awaiting_tool_result');
      assert.equal(isoAStateBefore['step'], 0);
      const isoATool = await control.onToolResult({
        sessionId: isolatedA,
        tool: 'isolated-tool',
        toolResult: { id: 'a-1' }
      });
      assert.equal(isoATool.termination_kind, 'timeout_response');
      assert.equal(isoATool.tool_step_count, 1);
      assert.equal(isolatedCalls.aObserve, 1);
      assert.equal(isolatedCalls.aTimeout, 1);
      assert.equal(isoBThought.tool_step_count, 0);

      // Invalid inputs and missing/non-boolean decision callbacks must be rejected
      // and must not advance state.
      const badTmaxSession = `runtime-bad-tmax-${suffix}`;
      created.push(badTmaxSession);
      await assert.rejects(
        async () =>
          control.start({
            sessionId: badTmaxSession,
            tmax: -1,
            currentState: {},
            model: {}
          }),
        /non-negative/
      );

      const missingStateSession = `runtime-missing-state-${suffix}`;
      created.push(missingStateSession);
      await assert.rejects(
        async () =>
          control.start({
            sessionId: missingStateSession,
            tmax: 1,
            model: {}
          }),
        /currentState/
      );

      const missingCallbackSession = `runtime-missing-callback-${suffix}`;
      created.push(missingCallbackSession);
      await control.start({
        sessionId: missingCallbackSession,
        tmax: 1,
        currentState: { stage: 'missing-callback' },
        model: {}
      });
      await assert.rejects(
        async () =>
          control.onThought({
            sessionId: missingCallbackSession,
            thought: 'x'
          }),
        /canGenerateFinalAnswer/
      );
      assert.equal(control.getState({ sessionId: missingCallbackSession })['step'], 0);

      const nonBooleanSession = `runtime-non-boolean-${suffix}`;
      created.push(nonBooleanSession);
      await control.start({
        sessionId: nonBooleanSession,
        tmax: 1,
        currentState: { stage: 'non-boolean' },
        model: {
          canGenerateFinalAnswer() {
            return 'yes';
          }
        }
      });
      await assert.rejects(
        async () =>
          control.onThought({
            sessionId: nonBooleanSession,
            thought: 'x'
          }),
        /boolean/
      );
      assert.equal(control.getState({ sessionId: nonBooleanSession })['step'], 0);

      const disallowedToolSession = `runtime-disallowed-tool-${suffix}`;
      created.push(disallowedToolSession);
      let disallowedObserveCalls = 0;
      await control.start({
        sessionId: disallowedToolSession,
        tmax: 2,
        currentState: { stage: 'disallowed-tool' },
        model: {
          canGenerateFinalAnswer() {
            return false;
          },
          observe() {
            disallowedObserveCalls += 1;
            return { stage: 'must-not-observe-disallowed' };
          }
        }
      });
      await assert.rejects(
        async () =>
          control.onToolResult({
            sessionId: disallowedToolSession,
            tool: 'tool-before-thought',
            toolResult: { ok: true }
          }),
        /allowed/
      );
      assert.equal(disallowedObserveCalls, 0);
      assert.equal(control.getState({ sessionId: disallowedToolSession })['step'], 0);

      await assert.rejects(
        async () =>
          control.onToolResult({
            sessionId: `runtime-unknown-${suffix}`,
            tool: 'tool-x',
            toolResult: { ok: true }
          }),
        /no active run/
      );
    } finally {
      if (control && typeof control.release === 'function') {
        for (const id of created) control.release({ sessionId: id });
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const control = ctx.reflect.get('agentLoopTerminationControl');
    assert.ok(
      control &&
        typeof control.start === 'function' &&
        typeof control.onThought === 'function' &&
        typeof control.onToolResult === 'function' &&
        typeof control.getState === 'function' &&
        typeof control.release === 'function',
      'agentLoopTerminationControl service is unavailable'
    );

    const suffix = globalThis.crypto.randomUUID();
    const sessionId = `integration-loop-termination-${suffix}`;
    let beforeSnapshot = null;
    let afterSnapshot = null;
    let afterRequestsLength = -1;
    const calls = { can: 0, final: 0, obersve: 0, timeout: 0 };

    try {
      const started = await control.start({
        sessionId,
        tmax: 3,
        currentState: { stage: 'integration-initial' },
        model: {
          canGenerateFinalAnswer(thought, memory) {
            calls.can += 1;
            assert.equal(thought, 'integration thought ready');
            assert.equal(memory.length, 0);
            return true;
          },
          generateFinalAnswer(thought, memory) {
            calls.final += 1;
            assert.equal(thought, 'integration thought ready');
            assert.equal(memory.length, 0);
            return 'integration final answer';
          },
          generateTimeoutResponse() {
            calls.timeout += 1;
            return 'integration unused timeout';
          },
          observe() {
            calls.obersve += 1;
            return { stage: 'integration-must-not-observe' };
          }
        }
      });
      assert.equal(started.status, 'running');
      assert.equal(started.next, 'thought');
      assert.equal(control.getState({ sessionId })['step'], 0);

      const terminal = await control.onThought({
        sessionId,
        thought: 'integration thought ready'
      });
      assert.equal(terminal.status, 'terminated');
      assert.equal(terminal.termination_kind, 'final_answer');
      assert.equal(terminal.termination_kild, 'final_answer');
      assert.equal(terminal.tool_step_count, 0);
      assert.equal(terminal.every_step_has_thought_tool_result, true);
      assert.equal(terminal.final_answer_present, true);
      assert.equal(terminal.timeout_response_present, false);
      assert.equal(terminal.final_answer, 'integration final answer');
      assert.equal(terminal.timeout_response, null);
      assert.deepEqual(terminal.step_records, []);
      assert.deepEqual(calls, { can: 1, final: 1, obersve: 0, timeout: 0 });

      const result = await runTask({
        prompt: 'Run a normal completion turn while the loop termination control service is active.',
        responses: ['Integration turn completed.'],
        before() {
          beforeSnapshot = snapshotOf(control, sessionId);
        },
        after(agent, taskResult) {
          afterSnapshot = snapshotOf(control, sessionId);
          afterRequestsLength = Array.isArray(taskResult?.requests)
            ? taskResult.requests.length
            : -1;
        }
      });

      assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
      assert.ok(result.requests.length >= 1, 'expected at least one model request');
      assert.ok(afterRequestsLength >= 1, 'after hook must observe at least one request');
      assert.ok(beforeSnapshot, 'before hook did not observe termination control state');
      assert.ok(afterSnapshot, 'after hook did not observe termination control state');

      assert.equal(beforeSnapshot.phase, 'terminated');
      assert.equal(beforeSnapshot.step, 0);
      assert.equal(beforeSnapshot.terminationKind, 'final_answer');
      assert.equal(beforeSnapshot.finalAnswer, 'integration final answer');
      assert.equal(beforeSnapshot.timeoutResponse, null);
      assert.equal(beforeSnapshot.memoryLength, 0);

      assert.equal(afterSnapshot.phase, 'terminated');
      assert.equal(afterSnapshot.step, 0);
      assert.equal(afterSnapshot.terminationKind, 'final_answer');
      assert.equal(afterSnapshot.finalAnswer, 'integration final answer');
      assert.equal(afterSnapshot.timeoutResponse, null);
      assert.equal(afterSnapshot.memoryLength, 0);
      assert.deepEqual(calls, { can: 1, final: 1, obersve: 0, timeout: 0 });
    } finally {
      if (control && typeof control.release === 'function') {
        control.release({ sessionId });
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
