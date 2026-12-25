const TOOL_NAME = 'med_eval_feedback';

function promptText(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.prompt === 'string') return v.prompt;
  }
  try { return JSON.stringify(v); } catch { return String(v); }
}

async function callFeedback(ctx, assert, args) {
  const callId = 'medEvalFeedback-check-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), '工具执行未返回 results');
  const hit = batch.results.find(r => r && r.callId === callId);
  assert.ok(hit, '未找到工具返回项: ' + callId);
  return hit.result;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function findToolMessage(events, callId) {
  if (!Array.isArray(events)) return null;
  const hit = events.find(e => e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callId);
  return hit && hit.data ? hit.data.message : null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), '工具定义应为数组');
  assert.ok(defs.find(d => d && d.name === TOOL_NAME), '未注册工具 ' + TOOL_NAME);

  const suffix = globalThis.crypto.randomUUID();
  const posCtx = 'evaluation-feedback acceptance patient positive ' + suffix;
  const posTool = 'check_tool_' + suffix;
  const posAnswer = 'synthetic answer ' + suffix;

  const beforePrompt = promptText(await ctx.systemPrompt.assemble({}));
  let item = await callFeedback(ctx, assert, { action: 'inspect' });
  assert.equal(item.isError, false, item.error?.message);
  const bank0 = item.value.bankSize;

  item = await callFeedback(ctx, assert, {
    action: 'evaluate',
    patientContext: posCtx,
    HK: [{ tool: posTool, isError: false }],
    Sfinal: 'synthetic retrospective summary ' + suffix,
    Y: [posAnswer],
    Ystar: [posAnswer]
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.ok, true);
  assert.equal(item.value.wrote, true, '提供 Ystar 参考结果时应写入经验库');
  assert.ok(item.value.bankSize >= bank0 + 1, '写入后经验库应增长');

  item = await callFeedback(ctx, assert, { action: 'retrieve', patientContext: posCtx });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.ok, true);
  assert.equal(item.value.injected, true, '同一患者上下文应检索并激活刚写入经验');
  assert.ok(item.value.active && typeof item.value.active === 'object', '应返回激活经验对象');
  assert.ok(typeof item.value.active.Eact === 'string' && item.value.active.Eact.includes(posTool), '激活的 Actor 经验应包含轨迹工具名');
  assert.ok(typeof item.value.active.Esum === 'string' && item.value.active.Esum.length > 0, '应返回 Summarizer 经验');

  const afterPrompt = promptText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterPrompt !== beforePrompt, '检索后应改变系统提示');
  assert.ok(afterPrompt.includes(posTool), '注入后的系统提示应包含 Actor 经验中的工具启发式');
  assert.ok(afterPrompt.includes('Summarizer调用条件'), '注入后的系统提示应包含 Summarizer 经验条件');

  const scoreCtx = 'evaluation-feedback acceptance patient score-zero ' + suffix;
  item = await callFeedback(ctx, assert, { action: 'inspect' });
  assert.equal(item.isError, false, item.error?.message);
  const bankBeforeScore = item.value.bankSize;

  item = await callFeedback(ctx, assert, {
    action: 'evaluate',
    patientContext: scoreCtx,
    HK: [{ tool: 'score_tool_' + suffix, isError: false }],
    Sfinal: 'synthetic zero score summary ' + suffix,
    Y: ['synthetic zero score answer ' + suffix],
    score: 0
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.wrote, true, 'score=0 是等价外部评价信号，应触发写入');
  assert.ok(item.value.bankSize >= bankBeforeScore + 1, 'score=0 写入后经验库应增长');

  const negCtx = 'evaluation-feedback acceptance patient negative ' + suffix;
  const negTool = 'neg_tool_' + suffix;
  item = await callFeedback(ctx, assert, { action: 'inspect' });
  assert.equal(item.isError, false, item.error?.message);
  const bankBeforeNeg = item.value.bankSize;

  item = await callFeedback(ctx, assert, {
    action: 'evaluate',
    patientContext: negCtx,
    HK: [{ tool: negTool, isError: true }],
    Sfinal: 'synthetic negative summary ' + suffix,
    Y: ['synthetic negative answer ' + suffix]
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.wrote, false, '无参考评价信号时不得写入');
  assert.equal(item.value.bankSize, bankBeforeNeg, '无参考评价信号时经验库不应增长');

  item = await callFeedback(ctx, assert, { action: 'inspect' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.bankSize, bankBeforeNeg, '无参考评价信号后经验库大小应保持不变');

  item = await callFeedback(ctx, assert, { action: 'retrieve', patientContext: negCtx });
  assert.equal(item.isError, false, item.error?.message);
  const afterNegPrompt = promptText(await ctx.systemPrompt.assemble({}));
  assert.equal(afterNegPrompt.includes(negTool), false, '未写入的负例轨迹内容不应出现在后续系统提示');

  item = await callFeedback(ctx, assert, { action: 'inspect' });
  assert.equal(item.isError, false, item.error?.message);
  const bankBeforeMiss = item.value.bankSize;

  item = await callFeedback(ctx, assert, {
    action: 'evaluate',
    Y: ['synthetic miss ' + suffix],
    Ystar: ['synthetic miss ' + suffix]
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.ok, false, '缺少患者上下文时应业务拒绝');
  assert.equal(item.value.wrote, false, '缺少患者上下文时不得写入');
  assert.equal(item.value.bankSize, bankBeforeMiss, '缺少患者上下文时经验库不应增长');

  item = await callFeedback(ctx, assert, { action: 'not_a_real_action' });
  assert.equal(item.isError, true, '非法 action 应以协议级错误拒绝');
  assert.ok(item.error, '非法 action 应返回错误信息');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const patientCtx = 'evaluation-feedback integration patient ' + suffix;
  const positiveTool = 'integration_tool_' + suffix;

  const result = await runTask({
    prompt: '请对当前合成患者上下文先调用 ' + TOOL_NAME + ' 的 evaluate 操作写入评价反馈经验，再调用 retrieve 操作检索并注入该经验。',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          action: 'evaluate',
          patientContext: patientCtx,
          HK: [{ tool: positiveTool, isError: false }],
          Sfinal: 'synthetic integration summary ' + suffix,
          Y: ['synthetic integration answer ' + suffix],
          Ystar: ['synthetic integration answer ' + suffix]
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          action: 'retrieve',
          patientContext: patientCtx
        }
      },
      '评价反馈经验已写入、检索并注入完成。'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask 应返回 requests 数组');
  assert.ok(Array.isArray(result.events), 'runTask 应返回 events 数组');
  assert.ok(result.requests.length >= 2, '工具回合应产生至少两次模型请求');
  assert.ok(result.requests.length >= 3, '写入并检索工具回合应产生至少三次模型请求');

  const calls = result.events.filter(e => e.type === 'tool/call' && e.data && e.data.name === TOOL_NAME);
  assert.ok(calls.length >= 2, '应记录到两次 med_eval_feedback 工具调用');
  const evalCall = calls[0];
  const retrieveCall = calls[1];
  assert.ok(evalCall && evalCall.data && evalCall.data.callId, '未找到 evaluate 工具调用事件');
  assert.ok(retrieveCall && retrieveCall.data && retrieveCall.data.callId, '未找到 retrieve 工具调用事件');

  const evalMessage = findToolMessage(result.events, evalCall.data.callId);
  assert.ok(evalMessage, '未找到 evaluate 工具返回事件');
  assert.notEqual(evalMessage.isError, true, 'evaluate 工具不应返回协议错误');
  const evalPayload = unwrap(evalMessage.content);
  assert.ok(evalPayload && typeof evalPayload === 'object', 'evaluate 返回应为业务对象');
  assert.equal(evalPayload.ok, true);
  assert.equal(evalPayload.wrote, true, '含 Ystar 参考结果时应写入经验库');
  assert.ok(typeof evalPayload.bankSize === 'number' && evalPayload.bankSize >= 1, '经验库应包含新写入项');

  const retrieveMessage = findToolMessage(result.events, retrieveCall.data.callId);
  assert.ok(retrieveMessage, '未找到 retrieve 工具返回事件');
  assert.notEqual(retrieveMessage.isError, true, 'retrieve 工具不应返回协议错误');
  const retrievePayload = unwrap(retrieveMessage.content);
  assert.ok(retrievePayload && typeof retrievePayload === 'object', 'retrieve 返回应为业务对象');
  assert.equal(retrievePayload.ok, true);
  assert.equal(retrievePayload.injected, true, '同一患者上下文应检索并注入经验');
  assert.ok(retrievePayload.active && typeof retrievePayload.active.Eact === 'string' && retrievePayload.active.Eact.includes(positiveTool), '注入的 Actor 经验应包含本次轨迹工具名');
  assert.ok(retrievePayload.active && typeof retrievePayload.active.Esum === 'string' && retrievePayload.active.Esum.length > 0, '注入的 Summarizer 经验应非空');

  const finalRequest = result.requests[result.requests.length - 1];
  const requestText = JSON.stringify(finalRequest && finalRequest.messages);
  assert.ok(typeof requestText === 'string' && requestText.includes(positiveTool), '真实回合后续请求应包含注入的 Actor 经验');
  assert.ok(requestText.includes('Summarizer调用条件'), '真实回合后续请求应包含注入的 Summarizer 经验条件');
}
