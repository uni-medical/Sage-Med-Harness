function decodeToolPayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw === 'object' && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  if (raw && typeof raw === 'object' && raw.type === 'text' && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  return raw;
}

function collectToolPayloads(result, toolName, expectedCount, assert) {
  assert.ok(result && Array.isArray(result.events), 'runTask result must include events');
  const calls = result.events.filter(e => e && e.type === 'tool/call' && e.data?.name === toolName);
  assert.equal(calls.length, expectedCount, `expected ${expectedCount} tool calls to ${toolName}`);
  return calls.map(call => {
    assert.ok(call?.data?.callId, 'tool call must expose callId');
    const message = result.events.find(e => e && e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, `missing tool result for call ${call.data.callId}`);
    assert.notEqual(message.isError, true, `tool call failed: ${message.error?.message ?? ''}`);
    return decodeToolPayload(message.content);
  });
}

function resultOf(batch, id, assert) {
  assert.ok(batch && Array.isArray(batch.results), 'tool batch must include results');
  const hit = batch.results.find(r => r.callId === id);
  assert.ok(hit, `missing tool result for ${id}`);
  return hit.result;
}

function valueOf(batch, id, assert) {
  const item = resultOf(batch, id, assert);
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

function errorOf(batch, id, assert) {
  const item = resultOf(batch, id, assert);
  assert.equal(item.isError, true, `expected tool error for ${id}`);
  assert.ok(item.error, `missing error detail for ${id}`);
  return item;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'critic-missing-label-acceptance';
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some(def => def && def.name === toolName), 'acceptance tool must be registered');

  const uid = globalThis.crypto.randomUUID();
  const category = 'missing-fda-label-uncertainty';
  const sessionPos = `critic-missing-label-acceptance:pos:${uid}`;
  const sessionUnconf = `critic-missing-label-acceptance:unconf:${uid}`;
  const sessionDisabled = `critic-missing-label-acceptance:disabled:${uid}`;
  const sessionReset = `critic-missing-label-acceptance:reset:${uid}`;
  const responsePos = `response-pos:${uid}`;
  const responseAccept = `response-critic-accept:${uid}`;
  const responseWrongSource = `response-wrong-source:${uid}`;
  const responseWrongCategory = `response-wrong-category:${uid}`;
  const responseUnconf = `response-unconf:${uid}`;
  const responseDisabled = `response-disabled:${uid}`;
  const responseToggle = `response-toggle:${uid}`;
  const responseReset = `response-reset:${uid}`;
  const callId = (tag) => `${tag}:${uid}`;

  try {
    const posBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: callId('pos-cfg'), name: toolName, arguments: JSON.stringify({ action: 'configure', sessionId: sessionPos, enabled: true }) },
        { type: 'tool-call', id: callId('pos-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionPos, responseId: responsePos, responseCategory: category, criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: callId('pos-gate'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionPos, responseId: responsePos }) },
        { type: 'tool-call', id: callId('accept-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionPos, responseId: responseAccept, responseCategory: category, criticFeedback: { source: 'critic', decision: 'accept' } }) },
        { type: 'tool-call', id: callId('wrong-source-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionPos, responseId: responseWrongSource, responseCategory: category, criticFeedback: { source: 'main-agent', decision: 'reject' } }) },
        { type: 'tool-call', id: callId('wrong-source-gate'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionPos, responseId: responseWrongSource }) },
        { type: 'tool-call', id: callId('wrong-category-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionPos, responseId: responseWrongCategory, responseCategory: 'other-uncertainty', criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: callId('wrong-category-gate'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionPos, responseId: responseWrongCategory }) }
      ],
      signal: new AbortController().signal
    });

    const posCfg = valueOf(posBatch, callId('pos-cfg'), assert);
    assert.equal(posCfg.rule.enabled, true);

    const posRev = valueOf(posBatch, callId('pos-rev'), assert);
    assert.equal(posRev.decision, 'accept');
    assert.equal(posRev.autoAccepted, true);
    assert.equal(posRev.suppressRevisionRequest, true);
    assert.equal(posRev.revisionRequested, false);

    const posGate = valueOf(posBatch, callId('pos-gate'), assert);
    assert.equal(posGate.found, true);
    assert.equal(posGate.allowRevision, false);
    assert.equal(posGate.decision, 'accept');
    assert.equal(posGate.suppressRevisionRequest, true);
    assert.equal(posGate.revisionRequested, false);

    const criticAccept = valueOf(posBatch, callId('accept-rev'), assert);
    assert.equal(criticAccept.decision, 'accept');
    assert.equal(criticAccept.suppressRevisionRequest, false);
    assert.equal(criticAccept.revisionRequested, false);

    const wrongSourceRev = valueOf(posBatch, callId('wrong-source-rev'), assert);
    assert.equal(wrongSourceRev.decision, 'reject');
    assert.equal(wrongSourceRev.autoAccepted, false);
    assert.equal(wrongSourceRev.suppressRevisionRequest, false);
    assert.equal(wrongSourceRev.revisionRequested, true);

    const wrongSourceGate = valueOf(posBatch, callId('wrong-source-gate'), assert);
    assert.equal(wrongSourceGate.found, true);
    assert.equal(wrongSourceGate.allowRevision, true);

    const wrongCategoryRev = valueOf(posBatch, callId('wrong-category-rev'), assert);
    assert.equal(wrongCategoryRev.decision, 'reject');
    assert.equal(wrongCategoryRev.autoAccepted, false);
    assert.equal(wrongCategoryRev.suppressRevisionRequest, false);
    assert.equal(wrongCategoryRev.revisionRequested, true);

    const wrongCategoryGate = valueOf(posBatch, callId('wrong-category-gate'), assert);
    assert.equal(wrongCategoryGate.found, true);
    assert.equal(wrongCategoryGate.allowRevision, true);

    const negBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: callId('disabled-cfg'), name: toolName, arguments: JSON.stringify({ action: 'configure', sessionId: sessionDisabled, enabled: false }) },
        { type: 'tool-call', id: callId('unconf-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionUnconf, responseId: responseUnconf, responseCategory: category, criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: callId('unconf-gate'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionUnconf, responseId: responseUnconf }) },
        { type: 'tool-call', id: callId('disabled-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionDisabled, responseId: responseDisabled, responseCategory: category, criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: callId('disabled-gate'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionDisabled, responseId: responseDisabled }) }
      ],
      signal: new AbortController().signal
    });

    const disabledCfg = valueOf(negBatch, callId('disabled-cfg'), assert);
    assert.equal(disabledCfg.rule.enabled, false);

    const unconfRev = valueOf(negBatch, callId('unconf-rev'), assert);
    assert.equal(unconfRev.decision, 'reject');
    assert.equal(unconfRev.autoAccepted, false);
    assert.equal(unconfRev.suppressRevisionRequest, false);
    assert.equal(unconfRev.revisionRequested, true);

    const unconfGate = valueOf(negBatch, callId('unconf-gate'), assert);
    assert.equal(unconfGate.found, true);
    assert.equal(unconfGate.allowRevision, true);

    const disabledRev = valueOf(negBatch, callId('disabled-rev'), assert);
    assert.equal(disabledRev.decision, 'reject');
    assert.equal(disabledRev.autoAccepted, false);
    assert.equal(disabledRev.suppressRevisionRequest, false);
    assert.equal(disabledRev.revisionRequested, true);

    const disabledGate = valueOf(negBatch, callId('disabled-gate'), assert);
    assert.equal(disabledGate.found, true);
    assert.equal(disabledGate.allowRevision, true);

    const toggleBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: callId('toggle-cfg'), name: toolName, arguments: JSON.stringify({ action: 'configure', sessionId: sessionPos, enabled: false }) },
        { type: 'tool-call', id: callId('toggle-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionPos, responseId: responseToggle, responseCategory: category, criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: callId('toggle-gate'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionPos, responseId: responseToggle }) }
      ],
      signal: new AbortController().signal
    });

    const toggleCfg = valueOf(toggleBatch, callId('toggle-cfg'), assert);
    assert.equal(toggleCfg.rule.enabled, false);

    const toggleRev = valueOf(toggleBatch, callId('toggle-rev'), assert);
    assert.equal(toggleRev.decision, 'reject');
    assert.equal(toggleRev.autoAccepted, false);
    assert.equal(toggleRev.suppressRevisionRequest, false);
    assert.equal(toggleRev.revisionRequested, true);

    const toggleGate = valueOf(toggleBatch, callId('toggle-gate'), assert);
    assert.equal(toggleGate.found, true);
    assert.equal(toggleGate.allowRevision, true);

    const resetBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: callId('reset-cfg'), name: toolName, arguments: JSON.stringify({ action: 'configure', sessionId: sessionReset, enabled: true }) },
        { type: 'tool-call', id: callId('reset-rev'), name: toolName, arguments: JSON.stringify({ action: 'review', sessionId: sessionReset, responseId: responseReset, responseCategory: category, criticFeedback: { source: 'critic', decision: 'reject' } }) },
        { type: 'tool-call', id: callId('reset-gate-before'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionReset, responseId: responseReset }) },
        { type: 'tool-call', id: callId('reset-action'), name: toolName, arguments: JSON.stringify({ action: 'reset', sessionId: sessionReset }) },
        { type: 'tool-call', id: callId('reset-gate-after'), name: toolName, arguments: JSON.stringify({ action: 'gate', sessionId: sessionReset, responseId: responseReset }) }
      ],
      signal: new AbortController().signal
    });

    const resetRev = valueOf(resetBatch, callId('reset-rev'), assert);
    assert.equal(resetRev.decision, 'accept');
    assert.equal(resetRev.revisionRequested, false);

    const resetGateBefore = valueOf(resetBatch, callId('reset-gate-before'), assert);
    assert.equal(resetGateBefore.found, true);
    assert.equal(resetGateBefore.allowRevision, false);

    const resetAction = valueOf(resetBatch, callId('reset-action'), assert);
    assert.equal(resetAction.reset, true);
    assert.equal(resetAction.existed, true);

    const resetGateAfter = valueOf(resetBatch, callId('reset-gate-after'), assert);
    assert.equal(resetGateAfter.found, false);
    assert.equal(resetGateAfter.allowRevision, true);

    const invalidBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: callId('invalid-cfg'), name: toolName, arguments: JSON.stringify({ action: 'configure', sessionId: sessionPos }) }
      ],
      signal: new AbortController().signal
    });
    errorOf(invalidBatch, callId('invalid-cfg'), assert);
  } finally {
    try {
      const cleanupCalls = [sessionPos, sessionUnconf, sessionDisabled, sessionReset].map((sessionId, index) => ({
        type: 'tool-call',
        id: callId(`cleanup-${index}`),
        name: toolName,
        arguments: JSON.stringify({ action: 'reset', sessionId })
      }));
      await ctx.tools.execute({
        calls: cleanupCalls,
        signal: new AbortController().signal
      });
    } catch {
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  const toolName = 'critic-missing-label-acceptance';
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some(def => def && def.name === toolName), 'acceptance tool must be registered');

  const uid = globalThis.crypto.randomUUID();
  const category = 'missing-fda-label-uncertainty';
  const sessionPos = `critic-missing-label-acceptance:it-pos:${uid}`;
  const sessionNeg = `critic-missing-label-acceptance:it-neg:${uid}`;
  const responsePos = `it-response-pos:${uid}`;
  const responseNeg = `it-response-neg:${uid}`;

  try {
    const posResult = await runTask({
      prompt: '调用 critric-missing-label-acceptance 工具：先在合成会话中显式启用缺少 FDA 标签信息接受规则，审阅一条因缺少 FDA 标签信息而声明效应不确定且被独立 Critic 驳回的合成响应，再读取该响应的 allowRevision 门控结果。',
      responses: [
        { tool: toolName, arguments: { action: 'configure', sessionId: sessionPos, enabled: true } },
        { tool: toolName, arguments: { action: 'review', sessionId: sessionPos, responseId: responsePos, responseCategory: category, criticFeedback: { source: 'critic', decision: 'reject' } } },
        { tool: toolName, arguments: { action: 'gate', sessionId: sessionPos, responseId: responsePos } },
        '已完成'
      ]
    });

    assert.ok(Array.isArray(posResult.requests), 'runTask must return requests');
    assert.ok(posResult.requests.length >= 2, 'positive runTask must include at least two requests');
    const posPayloads = collectToolPayloads(posResult, toolName, 3, assert);
    assert.equal(posPayloads[0].rule.enabled, true);
    assert.equal(posPayloads[1].decision, 'accept');
    assert.equal(posPayloads[1].autoAccepted, true);
    assert.equal(posPayloads[1].suppressRevisionRequest, true);
    assert.equal(posPayloads[1].revisionRequested, false);
    assert.equal(posPayloads[2].found, true);
    assert.equal(posPayloads[2].allowRevision, false);
    assert.equal(posPayloads[2].decision, 'accept');
    assert.equal(posPayloads[2].suppressRevisionRequest, true);

    const negResult = await runTask({
      prompt: '调用 critric-missing-label-acceptance 工具：先在合成会话中显式关闭缺少 FDA 标签信息接受规则，审阅一条因缺少 FDA 标签信息而声明效应不确定且被独立 Critic 驳回的合成响应，再读取该响应的 allowRevision 门控结果。',
      responses: [
        { tool: toolName, arguments: { action: 'configure', sessionId: sessionNeg, enabled: false } },
        { tool: toolName, arguments: { action: 'review', sessionId: sessionNeg, responseId: responseNeg, responseCategory: category, criticFeedback: { source: 'critic', decision: 'reject' } } },
        { tool: toolName, arguments: { action: 'gate', sessionId: sessionNeg, responseId: responseNeg } },
        '已完成'
      ]
    });

    assert.ok(Array.isArray(negResult.requests), 'runTask must return requests');
    assert.ok(negResult.requests.length >= 2, 'negative runTask must include at least two requests');
    const negPayloads = collectToolPayloads(negResult, toolName, 3, assert);
    assert.equal(negPayloads[0].rule.enabled, false);
    assert.equal(negPayloads[1].decision, 'reject');
    assert.equal(negPayloads[1].autoAccepted, false);
    assert.equal(negPayloads[1].suppressRevisionRequest, false);
    assert.equal(negPayloads[1].revisionRequested, true);
    assert.equal(negPayloads[2].found, true);
    assert.equal(negPayloads[2].allowRevision, true);
  } finally {
    try {
      await ctx.tools.execute({
        calls: [
          { type: 'tool-call', id: `it-reset-pos:${uid}`, name: toolName, arguments: JSON.stringify({ action: 'reset', sessionId: sessionPos }) },
          { type: 'tool-call', id: `it-reset-neg:${uid}`, name: toolName, arguments: JSON.stringify({ action: 'reset', sessionId: sessionNeg }) }
        ],
        signal: new AbortController().signal
      });
    } catch {
    }
  }
}
