export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
    const hasRouteTool = definitions.some((def) => {
      if (def === null || def === undefined) return false;
      if (typeof def === 'string') return def === 'crcRouter_route';
      if (typeof def !== 'object') return false;
      if (def.name === 'crcRouter_route') return true;
      if (def.tool !== null && typeof def.tool === 'object' && def.tool.name === 'crcRouter_route') return true;
      return false;
    });
    assert.ok(hasRouteTool, 'crcRouter_route tool from c benefitc-risk-router plugin must be registered');

    const uid = globalThis.crypto.randomUUID();
    const sessionId = 'crc-acceptance-' + uid;
    const created = await ctx.agents.create({ sessionId: sessionId });
    try {
      assert.ok(created && created.agent, 'agent with session must be created');

      const acceptCallId = globalThis.crypto.randomUUID();
      const acceptBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: acceptCallId,
          name: 'crcRouter_route',
          arguments: JSON.stringify({ findingId: 'finding-accept-' + uid, riskScore: 0 })
        }],
        signal: new AbortController().signal,
        agent: created.agent
      });
      const acceptHit = acceptBatch.results.find((item) => item.callId === acceptCallId);
      assert.ok(acceptHit, 'accept route result must be found by callId');
      assert.equal(acceptHit.result.isError, false, acceptHit.result.error?.message);
      const acceptValue = acceptHit.result.value;
      assert.equal(acceptValue.routed, true, 'valid finding must be routed');
      assert.equal(acceptValue.findingId, 'finding-accept-' + uid, 'finding id must be echoed');
      assert.equal(acceptValue.action, 'accept', 'riskScore 0 <= threshold must be accepted');
      assert.equal(acceptValue.autonomousAccepted, true, 'risk below threshold keeps autonomous prediction');
      assert.equal(acceptValue.reviewRequested, false, 'accept path must not append review request');

      const rejectCallId = globalThis.crypto.randomUUID();
      const rejectBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: rejectCallId,
          name: 'crcRouter_route',
          arguments: JSON.stringify({ findingId: 'finding-reject-' + uid, riskScore: 0.999 })
        }],
        signal: new AbortController().signal,
        agent: created.agent
      });
      const rejectHit = rejectBatch.results.find((item) => item.callId === rejectCallId);
      assert.ok(rejectHit, 'escalate route result must be found by callId');
      assert.equal(rejectHit.result.isError, false, rejectHit.result.error?.message);
      const rejectValue = rejectHit.result.value;
      assert.equal(rejectValue.routed, true, 'valid finding must be routed');
      assert.equal(rejectValue.findingId, 'finding-reject-' + uid, 'finding id must be echoed');
      assert.equal(rejectValue.action, 'escalate', 'riskScore 0.999 > threshold must escalate');
      assert.equal(rejectValue.autonomousAccepted, false, 'risk above threshold blocks autonomous acceptance');
      assert.equal(rejectValue.reviewRequested, true, 'escalation must append a review request');
      assert.ok(typeof rejectValue.reviewRouteId === 'string' && rejectValue.reviewRouteId.length > 0, 'review route id must be present');
      const history = await ctx.sessionQuery.readSession(sessionId);
      assert.ok(JSON.stringify(history).includes(rejectValue.reviewRouteId), 'review request must be observable in session history');

      const invalidCallId = globalThis.crypto.randomUUID();
      const invalidBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: invalidCallId,
          name: 'crcRouter_route',
          arguments: JSON.stringify({ findingId: '' })
        }],
        signal: new AbortController().signal,
        agent: created.agent
      });
      const invalidHit = invalidBatch.results.find((item) => item.callId === invalidCallId);
      assert.ok(invalidHit, 'invalid route result must be found by callId');
      assert.equal(invalidHit.result.isError, true, 'empty findingId must be rejected');
      assert.ok(invalidHit.result.error, 'rejection must carry error details');
    } finally {
      if (created !== null && created !== undefined && typeof created.dispose === 'function') {
        await created.dispose();
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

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
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const uid = globalThis.crypto.randomUUID();
    const findingId = 'agent-finding-' + uid;
    const result = await runTask({
      prompt: 'Use the crcRouter_route tool to evaluate the CRC risk route for finding ' + findingId + ' with riskScore 0.999, then confirm.',
      responses: [
        { tool: 'crcRouter_route', arguments: { findingId: findingId, riskScore: 0.999 } },
        'CRC routing check completed.'
      ]
    });
    assert.ok(result !== null && result !== undefined, 'runTask must return a result');
    assert.ok(Array.isArray(result.requests), 'result.requests must be an array');
    assert.ok(result.requests.length >= 2, 'tool turn must issue at least two requests');
    assert.ok(Array.isArray(result.events), 'result.events must be an array');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data?.name === 'crcRouter_route');
    assert.ok(call && call.data && call.data.callId, 'tool/call event for crcRouter_route must exist');
    const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result must match the tool/call callId');
    assert.notEqual(message.isError, true, 'tool call must not report an error');
    const payload = unwrap(message.content);
    assert.ok(payload !== null && typeof payload === 'object', 'decoded tool result must be an object');
    assert.equal(payload.routed, true, 'tool route must run inside the agent turn');
    assert.equal(payload.findingId, findingId, 'tool result must reference the requested finding');
    assert.equal(payload.action, 'escalate', 'riskScore 0.999 must route to escalate');
    assert.equal(payload.autonomousAccepted, false, 'escalate blocks autonomous acceptance');
    assert.equal(payload.reviewRequested, true, 'escalation must append a review request on the agent session');
    assert.ok(typeof payload.reviewRouteId === 'string' && payload.reviewRouteId.length > 0, 'review route id must be present');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
