export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const submitTool = 'carenliEvalFeedbackSubmit';
    const gateTool = 'carenliEvalFeedbackGate';

    const definitions = await ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
    assert.ok(definitions.some((item) => item.name === submitTool), 'submit tool is not registered');
    assert.ok(definitions.some((item) => item.name === gateTool), 'gate tool is not registered');

    const callTool = async (toolName, input) => {
      const callId = globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
        signal: new AbortController().signal
      });
      const hit = batch.results.find((item) => item.callId === callId);
      assert.ok(hit, 'tool result missing');
      return hit.result;
    };

    const flaggedId = 'eval-fb-flag-' + globalThis.crypto.randomUUID();
    const flaggedCandidate = {
      label: 'unknown',
      trace: ['premise A checked', 'style P applied', 'stale note']
    };
    const flaggedSubmit = await callTool(submitTool, {
      candidateId: flaggedId,
      candidate: flaggedCandidate,
      v: true,
      cf: [
        { op: 'set-label', text: 'entailed' },
        { op: 'replace', index: 0, text: 'premise A verified' }
      ],
      cp: [
        { op: 'append', text: 'missing check added' },
        { op: 'remove', index: 2 }
      ]
    });
    assert.equal(flaggedSubmit.isError, false, flaggedSubmit.error?.message);
    assert.equal(flaggedSubmit.value.accepted, true);
    assert.equal(flaggedSubmit.value.candidateId, flaggedId);
    assert.equal(flaggedSubmit.value.status, 'flagged');

    const flaggedGate = await callTool(gateTool, { candidateId: flaggedId });
    assert.equal(flaggedGate.isError, false, flaggedGate.error?.message);
    assert.equal(flaggedGate.value.allowed, true);
    assert.equal(flaggedGate.value.action, 'refined');
    assert.equal(flaggedGate.value.changed, true);
    // 独立推导：先按 cf 改 label 并替换 index 0，再按 cp 追加，随后移除原始 index 2。
    assert.deepEqual(flaggedGate.value.candidate, {
      label: 'entailed',
      trace: ['premise A verified', 'style P applied', 'missing check added']
    });
    assert.deepEqual(flaggedCandidate, {
      label: 'unknown',
      trace: ['premise A checked', 'style P applied', 'stale note']
    });

    const consumedGate = await callTool(gateTool, { candidateId: flaggedId });
    assert.equal(consumedGate.isError, false, consumedGate.error?.message);
    assert.equal(consumedGate.value.allowed, false);
    assert.equal(consumedGate.value.reason, 'no-evaluation');

    const clearId = 'eval-fb-pass-' + globalThis.crypto.randomUUID();
    const clearCandidate = {
      label: 'unknown',
      trace: ['premise A checked', 'style P applied']
    };
    const clearSubmit = await callTool(submitTool, {
      candidateId: clearId,
      candidate: clearCandidate,
      v: false,
      cf: [{ op: 'set-label', text: 'entailed' }],
      cp: [{ op: 'append', text: 'missing check added' }]
    });
    assert.equal(clearSubmit.isError, false, clearSubmit.error?.message);
    assert.equal(clearSubmit.value.accepted, true);
    assert.equal(clearSubmit.value.candidateId, clearId);
    assert.equal(clearSubmit.value.status, 'clear');

    const clearGate = await callTool(gateTool, { candidateId: clearId });
    assert.equal(clearGate.isError, false, clearGate.error?.message);
    assert.equal(clearGate.value.allowed, true);
    assert.equal(clearGate.value.action, 'pass');
    assert.equal(clearGate.value.changed, false);
    assert.deepEqual(clearGate.value.candidate, clearCandidate);

    const unknownId = 'eval-fb-unknown-' + globalThis.crypto.randomUUID();
    const unknownGate = await callTool(gateTool, { candidateId: unknownId });
    assert.equal(unknownGate.isError, false, unknownGate.error?.message);
    assert.equal(unknownGate.value.allowed, false);
    assert.equal(unknownGate.value.reason, 'no-evaluation');

    const malformed = await callTool(submitTool, {
      candidateId: 'eval-fb-bad-' + globalThis.crypto.randomUUID(),
      candidate: clearCandidate,
      v: 'yes',
      cf: [],
      cp: []
    });
    assert.equal(malformed.isError, true);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const submitTool = 'carenliEvalFeedbackSubmit';
    const gateTool = 'carenliEvalFeedbackGate';

    const flaggedId = 'eval-fb-int-flag-' + globalThis.crypto.randomUUID();
    const clearId = 'eval-fb-int-clear-' + globalThis.crypto.randomUUID();
    const flaggedCandidate = {
      label: 'unknown',
      trace: ['premise A checked', 'style P applied', 'stale note']
    };
    const clearCandidate = {
      label: 'unknown',
      trace: ['premise A checked', 'style P applied']
    };

    const result = await runTask({
      prompt: '请依次为两个候选提交核查记录并通过放行门读取最终交付，然后简短确认。',
      responses: [
        {
          tool: submitTool,
          arguments: {
            candidateId: flaggedId,
            candidate: flaggedCandidate,
            v: true,
            cf: [
              { op: 'set-label', text: 'entailed' },
              { op: 'replace', index: 0, text: 'premise A verified' }
            ],
            cp: [
              { op: 'append', text: 'missing check added' },
              { op: 'remove', index: 2 }
            ]
          }
        },
        { tool: gateTool, arguments: { candidateId: flaggedId } },
        {
          tool: submitTool,
          arguments: {
            candidateId: clearId,
            candidate: clearCandidate,
            v: false,
            cf: [{ op: 'set-label', text: 'entailed' }],
            cp: [{ op: 'append', text: 'missing check added' }]
          }
        },
        { tool: gateTool, arguments: { candidateId: clearId } },
        '核查与交付已完成。'
      ]
    });

    assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
    assert.ok(result.requests.length >= 2, 'expected at least two requests');
    assert.ok(Array.isArray(result.events), 'result.events must be an array');

    const unwrap = (raw) => {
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
      return raw;
    };

    const payloadForCall = (call, expectedName) => {
      assert.ok(call?.data?.callId, 'missing tool call id for ' + expectedName);
      const message = result.events.find((event) =>
        event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId
      )?.data?.message;
      assert.ok(message, 'missing tool result for ' + expectedName);
      assert.notEqual(message.isError, true, 'tool ' + expectedName + ' returned isError');
      return unwrap(message.content);
    };

    const submitCalls = result.events.filter((event) =>
      event.type === 'tool/call' && event.data.name === submitTool
    );
    const gateCalls = result.events.filter((event) =>
      event.type === 'tool/call' && event.data.name === gateTool
    );
    assert.equal(submitCalls.length, 2, 'expected two submit tool calls');
    assert.equal(gateCalls.length, 2, 'expected two gate tool calls');

    const flaggedSubmitPayload = payloadForCall(submitCalls[0], submitTool);
    assert.equal(flaggedSubmitPayload.accepted, true);
    assert.equal(flaggedSubmitPayload.candidateId, flaggedId);
    assert.equal(flaggedSubmitPayload.status, 'flagged');

    const flaggedGatePayload = payloadForCall(gateCalls[0], gateTool);
    assert.equal(flaggedGatePayload.allowed, true);
    assert.equal(flaggedGatePayload.candidateId, flaggedId);
    assert.equal(flaggedGatePayload.action, 'refined');
    assert.equal(flaggedGatePayload.changed, true);
    // 同一候选按 cf 后 cp 顺序应用最小结构编辑。
    assert.deepEqual(flaggedGatePayload.candidate, {
      label: 'entailed',
      trace: ['premise A verified', 'style P applied', 'missing check added']
    });

    const clearSubmitPayload = payloadForCall(submitCalls[1], submitTool);
    assert.equal(clearSubmitPayload.accepted, true);
    assert.equal(clearSubmitPayload.candidateId, clearId);
    assert.equal(clearSubmitPayload.status, 'clear');

    const clearGatePayload = payloadForCall(gateCalls[1], gateTool);
    assert.equal(clearGatePayload.allowed, true);
    assert.equal(clearGatePayload.candidateId, clearId);
    assert.equal(clearGatePayload.action, 'pass');
    assert.equal(clearGatePayload.changed, false);
    assert.deepEqual(clearGatePayload.candidate, clearCandidate);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
