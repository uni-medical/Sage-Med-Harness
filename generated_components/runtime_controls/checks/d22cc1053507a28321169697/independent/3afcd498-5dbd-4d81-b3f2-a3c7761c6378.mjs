export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const prefix = globalThis.crypto.randomUUID();
    const held = [];
    try {
      const rightSessionId = 'reviewer-verdict-gate-' + prefix + '-right';
      const rightCreated = await ctx.agents.create({ sessionId: rightSessionId });
      held.push(rightCreated);
      const rightAgent = rightCreated?.agent;
      assert.ok(rightAgent, 'right agent created');
      assert.equal(typeof rightAgent.cancel, 'function', 'right agent exposes cancel');
      const rightCancelCalls = [];
      const rightOriginalCancel = rightAgent.cancel.bind(rightAgent);
      rightAgent.cancel = async (...args) => {
        rightCancelCalls.push(args);
        return rightOriginalCancel(...args);
      };

      const defs = ctx.tools.definitions();
      assert.ok(Array.isArray(defs), 'tool definitions is an array');
      assert.ok(
        defs.some((item) => item && item.name === 'reviewer-verdict-gate'),
        'reviewer-verdict-gate tool is registered'
      );

      const rightCallId = 'right-' + prefix;
      const rightBatch = await ctx.tools.execute({
        agent: rightAgent,
        signal: new AbortController().signal,
        calls: [
          {
            type: 'tool-call',
            id: rightCallId,
            name: 'reviewer-verdict-gate',
            arguments: JSON.stringify({
              verdict: 'Reflect[right]',
              sessionId: rightSessionId
            })
          }
        ]
      });
      const rightHit = rightBatch.results.find((entry) => entry.callId === rightCallId);
      assert.ok(rightHit, 'right tool result exists');
      const rightItem = rightHit.result;
      assert.equal(rightItem.isError, false, rightItem.error?.message);
      const rightValue = rightItem.value;
      assert.equal(rightValue.accepted, true);
      assert.equal(rightValue.kind, 'right');
      assert.equal(rightValue.action, 'stop');
      assert.equal(rightValue.stopRequested, true);
      assert.equal(rightCancelCalls.length, 1, 'right verdict invoked agent cancel exactly once');
      assert.equal(rightValue.gated, true);
      assert.equal(rightValue.sessionId, rightSessionId);
      assert.equal(rightValue.reason, null);

      const wrongSessionId = 'reviewer-verdict-gate-' + prefix + '-wrong';
      const wrongCreated = await ctx.agents.create({ sessionId: wrongSessionId });
      held.push(wrongCreated);
      const wrongAgent = wrongCreated?.agent;
      assert.ok(wrongAgent, 'wrong agent created');
      assert.equal(typeof wrongAgent.cancel, 'function', 'wrong agent exposes cancel');
      const wrongCancelCalls = [];
      const wrongOriginalCancel = wrongAgent.cancel.bind(wrongAgent);
      wrongAgent.cancel = async (...args) => {
        wrongCancelCalls.push(args);
        return wrongOriginalCancel(...args);
      };

      const wrongCallId = 'wrong-' + prefix;
      const wrongBatch = await ctx.tools.execute({
        agent: wrongAgent,
        signal: new AbortController().signal,
        calls: [
          {
            type: 'tool-call',
            id: wrongCallId,
            name: 'reviewer-verdict-gate',
            arguments: JSON.stringify({
              verdict: 'Reflect[wrong]',
              sessionId: wrongSessionId
            })
          }
        ]
      });
      const wrongHit = wrongBatch.results.find((entry) => entry.callId === wrongCallId);
      assert.ok(wrongHit, 'wrong tool result exists');
      const wrongItem = wrongHit.result;
      assert.equal(wrongItem.isError, false, wrongItem.error?.message);
      const wrongValue = wrongItem.value;
      assert.equal(wrongValue.accepted, true);
      assert.equal(wrongValue.kind, 'wrong');
      assert.equal(wrongValue.action, 'continue');
      assert.equal(wrongValue.stopRequested, false);
      assert.equal(wrongCancelCalls.length, 0, 'wrong verdict never invoked agent cancel');
      assert.equal(wrongValue.gated, true);
      assert.equal(wrongValue.sessionId, wrongSessionId);
      assert.equal(wrongValue.reason, null);

      const invalidSessionId = 'reviewer-verdict-gate-' + prefix + '-invalid';
      const invalidCreated = await ctx.agents.create({ sessionId: invalidSessionId });
      held.push(invalidCreated);
      const invalidAgent = invalidCreated?.agent;
      assert.ok(invalidAgent, 'invalid agent created');

      const invalidCallId = 'invalid-' + prefix;
      const invalidBatch = await ctx.tools.execute({
        agent: invalidAgent,
        signal: new AbortController().signal,
        calls: [
          {
            type: 'tool-call',
            id: invalidCallId,
            name: 'reviewer-verdict-gate',
            arguments: JSON.stringify({
              verdict: 'Reflect[maybe]',
              sessionId: invalidSessionId
            })
          }
        ]
      });
      const invalidHit = invalidBatch.results.find((entry) => entry.callId === invalidCallId);
      assert.ok(invalidHit, 'invalid tool result exists');
      const invalidItem = invalidHit.result;
      if (invalidItem.isError === true) {
        assert.ok(invalidItem.error, 'schema rejection error present');
      } else {
        assert.equal(invalidItem.isError, false, invalidItem.error?.message);
        const invalidValue = invalidItem.value;
        assert.equal(invalidValue.accepted, false);
        assert.equal(invalidValue.action, 'continue');
        assert.equal(invalidValue.stopRequested, false);
        assert.equal(invalidValue.gated, false);
      }
    } finally {
      for (const item of held) {
        try {
          if (item && typeof item.dispose === 'function') await item.dispose();
        } catch {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const prefix = globalThis.crypto.randomUUID();

    function unwrap(raw) {
      if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
        try { return JSON.parse(raw[0].text); } catch { return raw; }
      }
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch { return raw; }
      }
      if (raw && typeof raw.content === 'string') {
        try { return JSON.parse(raw.content); } catch { return raw; }
      }
      if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
        try { return JSON.parse(raw.content[0].text); } catch { return raw; }
      }
      if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
        try { return JSON.parse(raw.text); } catch { return raw; }
      }
      return raw;
    }

    const result = await runTask({
      prompt: '请完成一次复核门控测试，调用 reviewerverdict-gate 工具提交 Reflect[wrong] 复核结论，然后给出简短完成确认。',
      responses: [
        {
          tool: 'reviewer-verdict-gate',
          arguments: {
            verdict: 'Reflect[wrong]'
          }
        },
        '复核完成，继续运行。'
      ]
    });

    assert.ok(result.requests.length >= 2, 'turn issued tool call and completion response');
    const call = result.events.find(
      (event) => event.type === 'tool/call' && event.data.name === 'reviewer-verdict-gate'
    );
    assert.ok(call?.data?.callId, 'tool call id is present');
    const message = result.events.find(
      (event) =>
        event.type === 'tool/result' &&
        event.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'matching tool result message is present');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool payload decoded');
    assert.equal(payload.accepted, true);
    assert.equal(payload.kind, 'wrong');
    assert.equal(payload.action, 'continue');
    assert.equal(payload.stopRequested, false);
    assert.equal(payload.gated, true);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
