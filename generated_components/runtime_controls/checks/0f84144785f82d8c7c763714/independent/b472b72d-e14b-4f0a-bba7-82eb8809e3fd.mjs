export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'med-disagree-finalize';
  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() 应返回数组');
  assert.ok(
    definitions.some((definition) => definition && definition.name === TOOL_NAME),
    '最终诊断覆盖工具未注册'
  );

  const runTool = async (callId, input) => {
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute 应返回 results 数组');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, '未找到对应 callId 的工具结果');
    const item = hit.result;
    assert.ok(item, '工具结果项缺失');
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const tag = globalThis.crypto.randomUUID();
  const y1 = { label: `y1-${tag}` };
  const y2 = { label: `y2-${tag}` };
  const reason = `reason-${tag}`;
  const bound = { x1: 11, y1: 22, x2: 33, y2: 44 };

  const positive = await runTool(`${tag}-positive`, {
    d: 'disagree',
    y1,
    y2,
    r: reason,
    b: bound
  });
  assert.equal(positive.gap, undefined);
  assert.equal(positive.finalDiagnosis.label, y2.label);
  assert.equal(positive.reviewableEvidence.reason, reason);
  assert.equal(positive.reviewableEvidence.boundingBox.x1, bound.x1);
  assert.equal(positive.reviewableEvidence.boundingBox.y2, bound.y2);

  const agreed = await runTool(`${tag}-agree`, {
    d: 'agree',
    y1,
    y2,
    r: reason,
    b: bound
  });
  assert.equal(agreed.gap, undefined);
  assert.equal(agreed.finalDiagnosis.label, y1.label);
  assert.equal(agreed.reviewableEvidence, undefined);

  const noBox = await runTool(`${tag}-no-box`, {
    d: 'disagree',
    y1,
    y2,
    r: reason
  });
  assert.equal(noBox.gap, undefined);
  assert.equal(noBox.finalDiagnosis.label, y2.label);
  assert.equal(noBox.reviewableEvidence.reason, reason);
  assert.equal('boundingBox' in noBox.reviewableEvidence, false);

  const unknown = await runTool(`${tag}-unknown`, {
    d: 'uncertain',
    y1,
    y2,
    r: reason,
    b: bound
  });
  assert.equal(unknown.finalDiagnosis.label, y1.label);
  assert.equal(unknown.reviewableEvidence, undefined);
  assert.ok(typeof unknown.gap === 'string' && unknown.gap.length > 0);

  const missingReason = await runTool(`${tag}-missing-reason`, {
    d: 'disagree',
    y1,
    y2,
    b: bound
  });
  assert.equal(missingReason.finalDiagnosis.label, y1.label);
  assert.equal(missingReason.reviewableEvidence, undefined);
  assert.ok(typeof missingReason.gap === 'string' && missingReason.gap.length > 0);

  const noFields = await runTool(`${tag}-no-fields`, {});
  assert.ok(typeof noFields.gap === 'string' && noFields.gap.length > 0);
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
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'med-disagree-finalize';

  const runAndDecode = async (prompt, toolArgs) => {
    const result = await runTask({
      prompt: prompt,
      responses: [
        { tool: TOOL_NAME, arguments: toolArgs },
        '已完成最终诊断交付。'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask 应返回 requests 数组');
    assert.ok(result.requests.length >= 2, '应至少包含工具调用与完成回合');
    assert.ok(Array.isArray(result.events), 'runTask 应返回 events 数组');

    const call = result.events.find(
      (event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME
    );
    assert.ok(call && call.data.callId, '未找到 med-disagree-finalize 的 tool/call 事件');

    const message = result.events.find(
      (event) =>
        event.type === 'tool/result' &&
        event.data &&
        event.data.message &&
        event.data.message.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, '未找到按 toolCallId 关联的 tool/result 事件');
    assert.notEqual(message.isError, true, '工具调用不应报错');
    return unwrap(message.content);
  };

  const tag = globalThis.crypto.randomUUID();
  const y1 = { label: `y1-${tag}` };
  const y2 = { label: `y2-${tag}` };
  const reason = `reason-${tag}`;
  const bound = { x1: 11, y1: 22, x2: 33, y2: 44 };

  const disagreed = await runAndDecode(
    '请按上游审计裁决交付最终诊断，不要重新计算候选。',
    { d: 'disagree', y1, y2, r: reason, b: bound }
  );
  assert.equal(disagreed.gap, undefined);
  assert.equal(disagreed.finalDiagnosis.label, y2.label);
  assert.equal(disagreed.reviewableEvidence.reason, reason);
  assert.equal(disagreed.reviewableEvidence.boundingBox.x1, bound.x1);

  const tagAgree = globalThis.crypto.randomUUID();
  const y1Agree = { label: `y1-agree-${tagAgree}` };
  const y2Agree = { label: `y2-agree-${tagAgree}` };
  const reasonAgree = `reason-agree-${tagAgree}`;
  const boundAgree = { x1: 5, y1: 6, x2: 7, y2: 8 };

  const agreed = await runAndDecode(
    '请按上游审计裁决交付最终诊断，并保持同意分支。',
    { d: 'agree', y1: y1Agree, y2: y2Agree, r: reasonAgree, b: boundAgree }
  );
  assert.equal(agreed.gap, undefined);
  assert.equal(agreed.finalDiagnosis.label, y1Agree.label);
  assert.equal(agreed.reviewableEvidence, undefined);
}
