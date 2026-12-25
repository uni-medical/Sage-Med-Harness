export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // 1. 系统提示注入：evaluation-feedback 区块必须存在，并包含共享状态 Dk/L/Qk 的可观察摘要
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && typeof assembled === 'object', 'systemPrompt.assemble 返回对象');
  const promptText = typeof assembled === 'string' ? assembled : JSON.stringify(assembled);
  assert.ok(promptText.includes('evaluation-feedback'), '注入 evaluation-feedback 区块');
  assert.ok(promptText.includes('死路登记表 Dk'), '共享状态摘要含死路登记表 Dk');
  assert.ok(promptText.includes('实验日志 L'), '共享状态摘要含实验日志 L');
  assert.ok(promptText.includes('队列 Qk'), '共享状态摘要含队列 Qk');

  // 2. 再次组装仍应稳定（确定性）
  const assembledAgain = await ctx.systemPrompt.assemble({});
  const promptAgain = typeof assembledAgain === 'string' ? assembledAgain : JSON.stringify(assembledAgain);
  assert.ok(promptAgain.includes('evaluation-feedback'), '重复组装仍注入该区块');

  // 3. 该角色不注册工具：工具定义列表可读且有效
  let defs = null;
  try {
    defs = ctx.tools.definitions();
  } catch (err) {
    assert.fail('ctx.tools.definitions 调用失败: ' + (err && err.message));
  }
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() 返回数组');
  assert.ok(!defs.some(d => {
    const n = (d && (d.name || (d.function && d.function.name))) || '';
    return n === 'evaluation-feedback';
  }), 'evaluation-feedback 不注册工具');
}

// 独立解析工具结果信封（不借用插件内部函数）
function unwrapPayload(raw) {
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

  // 4.3 纯机制角色：不注册工具，responses 为简短完成确认
  const result = await runTask({
    prompt: '请复述当前共享实验状态摘要中的死路登记表与待执行队列，并回答是否仍有未测试方向需要尝试。',
    responses: ['已确认共享状态摘要，并依据评测反馈继续执行。']
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask 返回 requests 数组');
  assert.ok(result.requests.length >= 1, '至少产生 1 次请求');
  assert.ok(Array.isArray(result.events), 'runTask 返回 events 数组');

  const firstReq = result.requests[0];
  assert.ok(firstReq && Array.isArray(firstReq.messages), '首个请求包含 messages');

  const messagesText = firstReq.messages.map(m => {
    if (typeof m === 'string') return m;
    if (m && typeof m.content === 'string') return m.content;
    if (m && Array.isArray(m.content)) {
      return m.content.map(c => typeof c === 'string' ? c : (c && (c.text || c.content) || '')).join('\n');
    }
    return '';
  }).join('\n');

  // 机制在真实回合中必须生效：动态注入的 evaluation-feedback 摘要出现在回合消息里
  assert.ok(messagesText.includes('evaluation-feedback'), '回合消息注入 evaluation-feedback 区块');
  assert.ok(messagesText.includes('死路登记表 Dk'), '回合消息包含死路登记表 Dk');
  assert.ok(messagesText.includes('队列 Qk'), '回合消息包含待执行队列 Qk');

  // 边界/非法路径：空方向 / 越界工具事件不得破坏状态，也不产生该角色未注册工具的调用
  const toolCalls = result.events.filter(e => e.type === 'tool/call');
  assert.ok(!toolCalls.some(e => (e.data && e.data.name) === 'evaluation-feedback'), '未错误调用 evaluation-feedback 工具');

  // 该插件不提供自行注册的服务（不排查非自有服务），只确认未注册工具的机制可继续运行
  const second = await runTask({
    prompt: '请根据当前死路登记表与按效应量排序的队列，决定下一轮应优先尝试哪个未测试方向，并说明是否避免已登记的死路。',
    responses: ['下一轮优先尝试未测试方向，避免已登记死路。']
  });
  assert.ok(second.requests.length >= 1, '第二轮仍可正常产生请求');
  assert.ok(second.requests[0].messages.some(m => {
    const t = typeof m === 'string' ? m : (m && (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(c => typeof c === 'string' ? c : (c && (c.text || c.content) || '')).join('\n') : ''));
    return t.includes('evaluation-feedback');
  }), '第二轮消息仍注入 evaluation-feedback 阶段提示');
}
