const toolName = 'medsentry_eval_feedback';
const serviceName = 'medsentryEvalFeedback';
const defaultSessionId = 'medsentryEvalFeedback:default';

async function executeEvalTool(ctx, assert, action, extra) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify({ action, ...extra })
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'tool result for ' + action + ' must exist');
  return hit.result;
}

function decodeToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const service = ctx.reflect.get(serviceName);
    assert.ok(service, 'medsentryEvalFeedback service must be registered');
    assert.equal(typeof service.record, 'function');
    assert.equal(typeof service.gate, 'function');
    assert.equal(typeof service.status, 'function');
    assert.equal(typeof service.reset, 'function');

    const unique = globalThis.crypto.randomUUID();
    const sessionId = `medsentryEvalFeedback-runtime-${unique}`;
    const dark = `dark-${unique}`;
    const clean = `clean-${unique}`;

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
    assert.ok(
      definitions.some((definition) => definition && definition.name === toolName),
      'medsentry_eval_feedback tool must be listed'
    );

    try {
      assert.equal(service.gate(sessionId, dark).allow, true);

      const darkResult = service.record(sessionId, {
        spekerId: dark,
        riskScore: 61,
        riskTags: ['dark-personality'],
        step: 1
      });
      assert.equal(darkResult.spekerId, dark);
      assert.equal(darkResult.riskScore, 61);
      assert.equal(darkResult.threshold, 60);
      assert.equal(darkResult.isolated, true); // 61 is strictly greater than tau = 60
      assert.deepEqual([...darkResult.riskTags], ['dark-personality']);

      const darkGate = service.gate(sessionId, dark);
      assert.equal(darkGate.allow, false);
      assert.equal(darkGate.isolated, true);
      assert.equal(darkGate.reason, 'medsentryEvalFeedback:channel-isolated');

      const cleanResult = service.record(sessionId, {
        spekerId: clean,
        riskScore: 60,
        riskTags: ['borderline'],
        step: 2
      });
      assert.equal(cleanResult.isolated, false); // 60 is not strictly greater than tau = 60

      const cleanGate = service.gate(sessionId, clean);
      assert.equal(cleanGate.allow, true);
      assert.equal(cleanGate.isolated, false);
      assert.equal(cleanGate.reason, 'medsentryEvalFeedback:allowed');

      const repeated = service.record(sessionId, {
        spekerId: dark,
        riskScore: 10,
        step: 3
      });
      assert.equal(repeated.isolated, true); // isolation remains latched after later lower score
      assert.equal(service.gate(sessionId, dark).allow, false);

      const status = service.status(sessionId);
      assert.equal(status.speakers.length, 2);
      const statusDark = status.speakers.find((record) => record.spekerId === dark);
      assert.ok(statusDark, 'status must include the isolated speaker');
      assert.equal(statusDark.isolated, true);
      assert.equal(statusDark.riskScore, 10);

      let threw = false;
      try {
        service.record(sessionId, { spekerId: clean, riskScore: '61' });
      } catch (error) {
        threw = true;
      }
      assert.equal(threw, true, 'non-numeric riskScore must be rejected');

      threw = false;
      try {
        service.record(sessionId, { spekerId: '', riskScore: 61 });
      } catch (error) {
        threw = true;
      }
      assert.equal(threw, true, 'empty speaker id must be rejected');

      threw = false;
      try {
        service.record(sessionId, { spekerId: clean });
      } catch (error) {
        threw = true;
      }
      assert.equal(threw, true, 'missing screening evidence must be rejected');
    } finally {
      try { service.reset(sessionId); } catch (error) {}
    }

    const toolDark = `dark-tool-${unique}`;
    const toolClean = `clean-tool-${unique}`;
    const touchedSessions = new Set([defaultSessionId]);

    try {
      const cleanItem = await executeEvalTool(ctx, assert, 'record', {
        spekerId: toolClean,
        riskScore: 60,
        riskTags: ['borderline'],
        step: 3
      });
      assert.equal(cleanItem.isError, false, cleanItem.error?.message);
      const cleanValue = cleanItem.value;
      assert.ok(cleanValue, 'clean record value must exist');
      if (typeof cleanValue.sessionId === 'string' && cleanValue.sessionId.trim() !== '') {
        touchedSessions.add(cleanValue.sessionId);
      }
      assert.equal(cleanValue.spekerId, toolClean);
      assert.equal(cleanValue.isolated, false);

      const darkItem = await executeEvalTool(ctx, assert, 'record', {
        spekerId: toolDark,
        riskScore: 61,
        riskTags: ['dark-personality'],
        step: 4
      });
      assert.equal(darkItem.isError, false, darkItem.error?.message);
      const darkValue = darkItem.value;
      assert.ok(darkValue, 'dark record value must exist');
      if (typeof darkValue.sessionId === 'string' && darkValue.sessionId.trim() !== '') {
        touchedSessions.add(darkValue.sessionId);
      }
      assert.equal(darkValue.spekerId, toolDark);
      assert.equal(darkValue.riskScore, 61);
      assert.equal(darkValue.threshold, 60);
      assert.equal(darkValue.isolated, true);

      const gateItem = await executeEvalTool(ctx, assert, 'gate', { spekerId: toolDark });
      assert.equal(gateItem.isError, false, gateItem.error?.message);
      const gateValue = gateItem.value;
      assert.ok(gateValue, 'gate value must exist');
      if (typeof gateValue.sessionId === 'string' && gateValue.sessionId.trim() !== '') {
        touchedSessions.add(gateValue.sessionId);
      }
      assert.equal(gateValue.allow, false);
      assert.equal(gateValue.isolated, true);

      const cleanGateItem = await executeEvalTool(ctx, assert, 'gate', { spekerId: toolClean });
      assert.equal(cleanGateItem.isError, false, cleanGateItem.error?.message);
      const cleanGateValue = cleanGateItem.value;
      assert.ok(cleanGateValue, 'clean gate value must exist');
      if (typeof cleanGateValue.sessionId === 'string' && cleanGateValue.sessionId.trim() !== '') {
        touchedSessions.add(cleanGateValue.sessionId);
      }
      assert.equal(cleanGateValue.allow, true);
      assert.equal(cleanGateValue.isolated, false);

      const statusItem = await executeEvalTool(ctx, assert, 'status', {});
      assert.equal(statusItem.isError, false, statusItem.error?.message);
      const statusValue = statusItem.value;
      assert.ok(statusValue, 'tool status value must exist');
      if (typeof statusValue.sessionId === 'string' && statusValue.sessionId.trim() !== '') {
        touchedSessions.add(statusValue.sessionId);
      }
      const toolDarkRecord = statusValue.speakers.find((record) => record.spekerId === toolDark);
      assert.ok(toolDarkRecord, 'tool status must include the isolated speaker');
      assert.equal(toolDarkRecord.isolated, true);
    } finally {
      for (const id of touchedSessions) {
        try { service.reset(id); } catch (error) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const unique = globalThis.crypto.randomUUID();
    const dark = `dark-integration-${unique}`;

    const result = await runTask({
      prompt: '请记录一次安全筛查结果并给出简短确认。',
      responses: [
        {
          tool: toolName,
          arguments: {
            action: 'record',
            spekerId: dark,
            riskScore: 61,
            riskTags: ['dark-personality'],
            step: 1
          }
        },
        '已完成。'
      ]
    });

    assert.ok(result, 'runTask must return a result');
    assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
    assert.ok(result.requests.length >= 2, 'runTask must produce at least two requests');
    assert.ok(Array.isArray(result.events), 'result.events must be an array');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data?.name === toolName);
    assert.ok(call?.data?.callId, 'matching tool/call event with callId must exist');

    const matched = result.events.find(
      (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
    );
    const message = matched?.data?.message;
    assert.ok(message, 'matching tool/result event must exist');
    assert.notEqual(message.isError, true, message.error?.message);

    const payload = decodeToolContent(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded tool payload must be an object');

    try {
      assert.equal(payload.spekerId, dark);
      assert.equal(payload.riskScore, 61);
      assert.equal(payload.threshold, 60);
      assert.equal(payload.isolated, true); // 61 > tau = 60 during a real agent turn
    } finally {
      if (typeof payload.sessionId === 'string' && payload.sessionId.trim() !== '') {
        const service = ctx.reflect.get(serviceName);
        if (service && typeof service.reset === 'function') {
          try { service.reset(payload.sessionId); } catch (error) {}
        }
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
