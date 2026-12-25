export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const orchestration = ctx.reflect.get('medToolOrchestration');
    assert.ok(orchestration, 'medToolOrchestration service is not registered');
    assert.equal(typeof orchestration.setEnabled, 'function', 'setEnabled method is missing');
    assert.equal(typeof orchestration.handlePlannerOutput, 'function', 'handlePlannerOutput method is missing');
    assert.equal(typeof orchestration.getState, 'function', 'getState method is missing');
    assert.equal(typeof orchestration.clearSession, 'function', 'clearSession method is missing');

    const suffix = globalThis.crypto.randomUUID().toLowerCase();
    const toolA = `med-orch-stub-a-${suffix}`;
    const toolB = `med-orch-stub-b-${suffix}`;
    const stepSeqA = `med-orch-step-seq-a-${suffix}`;
    const stepSeqB = `med-orch-step-seq-b-${suffix}`;
    const stepSingle = `med-orch-step-single-${suffix}`;
    const stepBad = `med-orch-step-bad-${suffix}`;
    const tagSeq = `med-orch-tag-seq-${suffix}`;
    const tagSingle = `med-orch-tag-single-${suffix}`;
    const tagNeg = `med-orch-tag-neg-${suffix}`;
    const tagBad = `med-orch-tag-bad-${suffix}`;
    const triggered = [];
    const disposers = [];
    const sessionIds = [];

    const containsDeep = (value, target, seen = new WeakSet()) => {
      if (typeof value === 'string') return value.includes(target);
      if (!value || typeof value !== 'object') return false;
      if (seen.has(value)) return false;
      seen.add(value);
      if (Array.isArray(value)) {
        for (const item of value) {
          if (containsDeep(item, target, seen)) return true;
        }
        return false;
      }
      for (const key of Object.keys(value)) {
        if (containsDeep(value[key], target, seen)) return true;
      }
      return false;
    };

    const registerStub = (toolName, label) => {
      const registration = ctx.tools.register({
        name: toolName,
        description: 'Synthetic tool stub used only for runtime orchestration verification.',
        parameters: {
          type: 'object',
          properties: {
            step: { type: 'string' },
            tag: { type: 'string' }
          },
          required: ['step', 'tag']
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => {
          triggered.push({ label, step: args.step, tag: args.tag });
          return { step: args.step, tag: args.tag, count: triggered.length };
        }
      });
      if (typeof registration === 'function') {
        disposers.push(registration);
      } else if (registration && typeof registration.dispose === 'function') {
        disposers.push(() => registration.dispose());
      }
    };

    try {
      registerStub(toolA, 'A');
      registerStub(toolB, 'B');

      const posCreated = await ctx.agents.create({
        sessionId: `med-orch-session-pos-${suffix}`,
        signal: new AbortController().signal
      });
      const posAgent = posCreated.agent;
      if (typeof posCreated.dispose === 'function') {
        disposers.push(() => posCreated.dispose());
      }
      const posSession = posAgent.session;
      assert.ok(posSession && typeof posSession.id === 'string' && posSession.id.length > 0, 'positive session id is missing');
      sessionIds.push(posSession.id);

      const negCreated = await ctx.agents.create({
        sessionId: `med-orch-session-neg-${suffix}`,
        signal: new AbortController().signal
      });
      const negAgent = negCreated.agent;
      if (typeof negCreated.dispose === 'function') {
        disposers.push(() => negCreated.dispose());
      }
      const negSession = negAgent.session;
      assert.ok(negSession && typeof negSession.id === 'string' && negSession.id.length > 0, 'negative session id is missing');
      sessionIds.push(negSession.id);

      const negOff = await orchestration.setEnabled({ session: negSession, enabled: false });
      assert.equal(negOff.ok, true, negOff.error || '');
      const negState = await orchestration.getState({ sessionId: negSession.id });
      assert.equal(negState.ok, true, negState.error || '');
      assert.equal(negState.exists, true);

      const posOn = await orchestration.setEnabled({ session: posSession, enabled: true });
      assert.equal(posOn.ok, true, posOn.error || '');
      const posState = await orchestration.getState({ sessionId: posSession.id });
      assert.equal(posState.ok, true, posState.error || '');
      assert.equal(posState.exists, true);

      triggered.length = 0;
      const seqResult = await orchestration.handlePlannerOutput({
        session: posSession,
        agent: posAgent,
        signal: new AbortController().signal,
        plannerOutput: JSON.stringify({
          calls: [
            { name: toolA, arguments: { step: stepSeqA, tag: tagSeq } },
            { name: toolB, arguments: { step: stepSeqB, tag: tagSeq } }
          ]
        })
      });
      assert.equal(seqResult.ok, true, seqResult.error || '');
      assert.equal(seqResult.status, 'completed', seqResult.error || '');
      assert.equal(triggered.length, 2);
      assert.deepEqual(triggered.map((item) => item.label), ['A', 'B']);
      assert.deepEqual(triggered.map((item) => item.step), [stepSeqA, stepSeqB]);
      assert.deepEqual(triggered.map((item) => item.tag), [tagSeq, tagSeq]);

      const posSnapshot = await ctx.sessionQuery.readSession(posSession.id);
      assert.equal(containsDeep(posSnapshot, 'med-tool-orchestration/tool-output'), true, 'enabled control did not write tool output context');
      assert.equal(containsDeep(posSnapshot, stepSeqA), true, 'first tool output missing from session context');
      assert.equal(containsDeep(posSnapshot, stepSeqB), true, 'second tool output missing from session context');
      assert.equal(containsDeep(posSnapshot, tagSeq), true, 'tool output tag missing from session context');

      triggered.length = 0;
      const singleResult = await orchestration.handlePlannerOutput({
        session: posSession,
        agent: posAgent,
        signal: new AbortController().signal,
        plannerOutput: { name: toolA, arguments: { step: stepSingle, tag: tagSingle } }
      });
      assert.equal(singleResult.ok, true, singleResult.error || '');
      assert.equal(singleResult.status, 'completed', singleResult.error || '');
      assert.equal(triggered.length, 1);
      assert.equal(triggered[0].label, 'A');
      assert.equal(triggered[0].step, stepSingle);
      const posSnapshot2 = await ctx.sessionQuery.readSession(posSession.id);
      assert.equal(containsDeep(posSnapshot2, stepSingle), true, 'single tool output missing from session context');
      assert.equal(containsDeep(posSnapshot2, tagSingle), true, 'single tool output tag missing from session context');

      triggered.length = 0;
      const disabledResult = await orchestration.handlePlannerOutput({
        session: negSession,
        agent: negAgent,
        signal: new AbortController().signal,
        plannerOutput: JSON.stringify({
          calls: [
            { name: toolA, arguments: { step: stepSeqA, tag: tagNeg } },
            { name: toolB, arguments: { step: stepSeqB, tag: tagNeg } }
          ]
        })
      });
      assert.equal(disabledResult.ok, true, disabledResult.error || '');
      assert.equal(disabledResult.status, 'disabled', disabledResult.error || '');
      assert.equal(triggered.length, 0);
      const negSnapshot = await ctx.sessionQuery.readSession(negSession.id);
      assert.equal(containsDeep(negSnapshot, tagNeg), false, 'disabled control wrote tool output into session context');
      assert.equal(containsDeep(negSnapshot, 'med-tool-orchestration/tool-output'), false, 'disabled control wrote tool output envelope');

      triggered.length = 0;
      const invalidResult = await orchestration.handlePlannerOutput({
        session: posSession,
        agent: posAgent,
        signal: new AbortController().signal,
        plannerOutput: JSON.stringify({
          calls: [{ arguments: { step: stepBad, tag: tagBad } }]
        })
      });
      assert.equal(invalidResult.ok, false, 'invalid planner output should be rejected');
      assert.equal(invalidResult.status, 'error');
      assert.equal(triggered.length, 0);
      const posSnapshot3 = await ctx.sessionQuery.readSession(posSession.id);
      assert.equal(containsDeep(posSnapshot3, tagBad), false, 'invalid planner output was written into session context');
      assert.equal(containsDeep(posSnapshot3, stepBad), false, 'invalid planner output was dispatched');

      const invalidEnable = await orchestration.setEnabled({ session: posSession, enabled: 'true' });
      assert.equal(invalidEnable.ok, false, 'non-boolean enabled flag should be rejected');

      const cleared = await orchestration.clearSession({ sessionId: negSession.id });
      assert.equal(cleared.ok, true, cleared.error || '');
      const negStateAfter = await orchestration.getState({ sessionId: negSession.id });
      assert.equal(negStateAfter.ok, true, negStateAfter.error || '');
      assert.equal(negStateAfter.exists, false);
    } finally {
      for (const sessionId of sessionIds) {
        try { await orchestration.clearSession({ sessionId }); } catch (error) {}
      }
      for (const dispose of disposers.reverse()) {
        try { await dispose(); } catch (error) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const orchestration = ctx.reflect.get('medToolOrchestration');
    assert.ok(orchestration, 'medToolOrchestration service is not registered');
    assert.equal(typeof orchestration.setEnabled, 'function', 'setEnabled method is missing');
    assert.equal(typeof orchestration.handlePlannerOutput, 'function', 'handlePlannerOutput method is missing');

    const suffix = globalThis.crypto.randomUUID().toLowerCase();
    const toolA = `med-orch-int-stub-a-${suffix}`;
    const toolB = `med-orch-int-stub-b-${suffix}`;
    const stepA = `med-orch-int-step-a-${suffix}`;
    const stepB = `med-orch-int-step-b-${suffix}`;
    const tag = `med-orch-int-tag-${suffix}`;
    const triggered = [];
    const disposers = [];
    let sessionId = null;

    const containsDeep = (value, target, seen = new WeakSet()) => {
      if (typeof value === 'string') return value.includes(target);
      if (!value || typeof value !== 'object') return false;
      if (seen.has(value)) return false;
      seen.add(value);
      if (Array.isArray(value)) {
        for (const item of value) {
          if (containsDeep(item, target, seen)) return true;
        }
        return false;
      }
      for (const key of Object.keys(value)) {
        if (containsDeep(value[key], target, seen)) return true;
      }
      return false;
    };

    const registerStub = (toolName, label) => {
      const registration = ctx.tools.register({
        name: toolName,
        description: 'Synthetic tool stub used only for integrated runtime orchestration verification.',
        parameters: {
          type: 'object',
          properties: {
            step: { type: 'string' },
            tag: { type: 'string' }
          },
          required: ['step', 'tag']
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => {
          triggered.push({ label, step: args.step, tag: args.tag });
          return { step: args.step, tag: args.tag, count: triggered.length };
        }
      });
      if (typeof registration === 'function') {
        disposers.push(registration);
      } else if (registration && typeof registration.dispose === 'function') {
        disposers.push(() => registration.dispose());
      }
    };

    try {
      registerStub(toolA, 'A');
      registerStub(toolB, 'B');

      const result = await runTask({
        prompt: '请根据已经写入会话的合成工具结果，输出一句简短确认。',
        responses: ['已查看合成工具结果并完成确认。'],
        before: async (agent) => {
          assert.ok(agent && agent.session, 'runTask before hook did not provide agent session');
          const session = agent.session;
          sessionId = session.id;
          const enabled = await orchestration.setEnabled({ session, enabled: true });
          assert.equal(enabled.ok, true, enabled.error || '');
          triggered.length = 0;
          const handled = await orchestration.handlePlannerOutput({
            session,
            agent,
            signal: new AbortController().signal,
            plannerOutput: JSON.stringify({
              calls: [
                { name: toolA, arguments: { step: stepA, tag } },
                { name: toolB, arguments: { step: stepB, tag } }
              ]
            })
          });
          assert.equal(handled.ok, true, handled.error || '');
          assert.equal(handled.status, 'completed', handled.error || '');
          assert.equal(triggered.length, 2);
          assert.deepEqual(triggered.map((item) => item.label), ['A', 'B']);
          assert.deepEqual(triggered.map((item) => item.step), [stepA, stepB]);
        }
      });

      assert.ok(sessionId && typeof sessionId === 'string', 'runTask did not invoke before hook with an agent session');
      assert.ok(result && result.requests && result.requests.length >= 1, 'runTask did not issue a model request');
      assert.equal(triggered.length, 2);
      assert.deepEqual(triggered.map((item) => item.label), ['A', 'B']);
      assert.deepEqual(triggered.map((item) => item.step), [stepA, stepB]);

      const firstRequest = result.requests[0];
      assert.ok(firstRequest && firstRequest.messages, 'first model request has no messages');
      assert.equal(containsDeep(firstRequest.messages, 'med-tool-orchestration/tool-output'), true, 'tool output envelope not present in next model request context');
      assert.equal(containsDeep(firstRequest.messages, tag), true, 'tool output payload not present in next model request context');
      assert.equal(containsDeep(firstRequest.messages, stepA), true, 'first tool output not visible to next model request');
      assert.equal(containsDeep(firstRequest.messages, stepB), true, 'second tool output not visible to next model request');

      const snapshot = await ctx.sessionQuery.readSession(sessionId);
      assert.equal(containsDeep(snapshot, 'med-tool-orchestration/tool-output'), true, 'tool output envelope missing from session');
      assert.equal(containsDeep(snapshot, tag), true, 'tool output payload missing from session');
    } finally {
      if (typeof sessionId === 'string' && sessionId) {
        try { await orchestration.clearSession({ sessionId }); } catch (error) {}
      }
      for (const dispose of disposers.reverse()) {
        try { await dispose(); } catch (error) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
