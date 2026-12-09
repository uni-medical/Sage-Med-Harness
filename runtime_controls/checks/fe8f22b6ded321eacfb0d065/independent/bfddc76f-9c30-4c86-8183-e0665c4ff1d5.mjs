// LOCKED: false
/**
 * 独立验收：contextMemory 产品仓库与上下文装配器。
 * 只通过当前 Profile 中已安装插件的真实服务与真实宿主服务检查，不导入插件源码或自测。
 */
const SERVICE = 'dshMedProductRepo:repository';

function nonce(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function promptText(assembly) {
  const parts = [];
  for (const section of assembly?.sections || []) parts.push(String(section?.text ?? ''));
  for (const context of assembly?.contexts || []) parts.push(String(context?.text ?? ''));
  return parts.join('\n');
}

function blockTexts(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
  return out;
}

function messageText(message) {
  return blockTexts(message?.content).join('\n');
}

function assistantEventText(event) {
  const data = event?.data;
  if (!data || !data.message) return '';
  return messageText(data.message);
}

async function getRepository(ctx, assert) {
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '宿主 ctx.reflect.get 不可用');
  const repo = ctx.reflect.get(SERVICE);
  assert.ok(repo && typeof repo.addProduct === 'function' && typeof repo.declareStep === 'function',
    `真实插件服务 ${SERVICE} 未注册：插件未加载或未通过 ctx.provide 发布仓库服务`);
  return repo;
}

/** 数据：真实 Profile 与真实插件服务；算法：用不同依赖子集、代码输入标记与来源链触发可观测变化。 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory');
  const repo = await getRepository(ctx, assert);

  const baselineAssembly = await ctx.systemPrompt.assemble({});
  const baselineText = promptText(baselineAssembly);

  const ns = nonce('rc');
  const step0 = `${ns}-s0`;
  const goal = repo.addProduct({
    id: `${ns}-goal`,
    stepId: step0,
    kind: 'free-text',
    label: `Research Goal ${ns}`,
    value: `TOKEN-GOAL-${ns}: assess association.`,
  });
  const code = repo.addProduct({
    id: `${ns}-code`,
    stepId: `${ns}-s1`,
    kind: 'python-code',
    label: `Analysis Code ${ns}`,
    value: 'result = 42\nprint(result)',
  });
  const num = repo.addProduct({
    id: `${ns}-num`,
    stepId: `${ns}-s1`,
    kind: 'numeric',
    label: `Result Table ${ns}`,
    value: { estimate: 42, n: 7 },
    asCodeInput: true,
    sources: [{ codeProductId: code.id, sourceLines: { start: 1, end: 2 } }],
  });
  const plainNumeric = repo.addProduct({
    id: `${ns}-plain`,
    stepId: `${ns}-s1`,
    kind: 'numeric',
    label: `Context Only Numeric ${ns}`,
    value: 3,
  });
  const unused = repo.addProduct({
    id: `${ns}-unused`,
    stepId: `${ns}-s9`,
    kind: 'free-text',
    label: `Unused ${ns}`,
    value: `TOKEN-UNUSED-${ns}`,
  });
  const derived = repo.addProduct({
    id: `${ns}-derived`,
    stepId: `${ns}-s2`,
    kind: 'numeric',
    label: `Derived Numeric ${ns}`,
    value: 84,
    sources: [{ productId: num.id, note: `derived from ${ns}` }],
  });

  // 持久化与读取：真实服务状态必须保留输入值。
  assert.equal(repo.getProduct(goal.id).value, goal.value);
  assert.deepEqual(repo.getProduct(num.id).value, { estimate: 42, n: 7 });
  assert.ok(repo.listProducts({ stepId: `${ns}-s1` }).some((p) => p.id === num.id), '按步骤列举产品失败');

  const stepId = `${ns}-s2-target`;
  const identity = `You are a scientist ${ns} writing the results.`;
  const mission = `Write the ${ns} results using only the provided products.`;
  repo.declareStep({ stepId, identity, mission, dependsOn: [goal.id, num.id] });

  const messages = repo.assembleMessages(stepId);
  assert.deepEqual(messages.map((m) => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'user'],
    '装配顺序必须是 身份 system → 每个被选产品 USER+ASSISTANT → 任务提示 USER');
  assert.equal(messages[0].content, identity);
  assert.ok(messages[1].content.includes(`[free-text] ${goal.label}`), '被选 free-text 产品未作为 USER 内容注入');
  assert.ok(messages[1].content.includes(goal.value), '被选产品正文缺失');
  assert.equal(messages[2].content, `Acknowledged: ${goal.label}.`);
  assert.ok(messages[3].content.includes(`[numeric] ${num.label}`), '被选 numeric 产品未作为 USER 内容注入');
  assert.ok(messages[3].content.includes('42'), 'numeric 产品值缺失');
  assert.equal(messages[4].content, `Acknowledged: ${num.label}.`);
  assert.equal(messages[5].content, mission);
  const assembledJson = JSON.stringify(messages);
  assert.ok(!assembledJson.includes(unused.label) && !assembledJson.includes(`TOKEN-UNUSED-${ns}`),
    '未声明依赖的产品泄漏进当前步骤上下文');

  // 变更依赖子集必须改变装配结果（反例：排除 goal，仍保留 numeric）。
  const stepOnlyNumeric = `${ns}-only-numeric`;
  repo.declareStep({
    stepId: stepOnlyNumeric,
    identity: `You are a scientist ${ns} v2.`,
    mission: `Summarize ${ns} numeric only.`,
    dependsOn: [num.id],
  });
  const narrow = repo.assembleMessages(stepOnlyNumeric);
  assert.deepEqual(narrow.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.ok(!JSON.stringify(narrow).includes(goal.label), '缩小依赖子集后仍注入了未声明产品');

  // 空依赖是合法边界：只有身份与任务提示。
  const stepEmpty = `${ns}-empty`;
  repo.declareStep({ stepId: stepEmpty, identity: `You are a scientist ${ns} empty.`, mission: `Do ${ns} nothing.` });
  const empty = repo.assembleMessages(stepEmpty);
  assert.deepEqual(empty.map((m) => m.role), ['system', 'user']);
  assert.equal(empty[1].content, `Do ${ns} nothing.`);

  // 数值产品可登记为代码输入：只返回 asCodeInput=true 的依赖。
  const codeStep = `${ns}-code-step`;
  repo.declareStep({ stepId: codeStep, identity: 'You are a coding agent.', mission: 'Run the analysis.', dependsOn: [num.id, plainNumeric.id] });
  const files = repo.codeInputFiles(codeStep);
  assert.equal(files.length, 1, '代码输入文件必须只包含显式标记的数值产品');
  assert.equal(files[0].productId, num.id);
  assert.deepEqual(JSON.parse(files[0].content), { estimate: 42, n: 7 });

  // 来源链回溯：下游数值 → 上游数值 → 代码产品及其行号。
  const chain = repo.traceProduct(derived.id);
  assert.equal(chain.length, 3, '来源链应回溯 derived → numeric → code');
  assert.deepEqual(chain.map((item) => item.id), [derived.id, num.id, code.id]);
  assert.deepEqual(chain[1].sources[0].sourceLines, { start: 1, end: 2 },
    '来源链必须保留上游代码行范围');

  // 反例：未知依赖与倒置行范围必须被拒绝，不能让悬空引用进入上下文。
  assert.throws(() => repo.declareStep({ stepId: `${ns}-bad-dep`, identity: 'i', mission: 'm', dependsOn: [`${ns}-missing`] }),
    /unknown product/);
  assert.throws(() => repo.addProduct({
    stepId: `${ns}-bad-lines`, kind: 'numeric', label: 'bad', value: 1,
    sources: [{ sourceLines: { start: 5, end: 2 } }],
  }), /sourceLines/);

  // 真实提示装配：仓库状态变化必须反映到宿主可物化的 systemPrompt 贡献中。
  const afterAssembly = await ctx.systemPrompt.assemble({});
  const afterText = promptText(afterAssembly);
  assert.notEqual(afterText, baselineText, '新增产品与步骤后 systemPrompt 装配文本没有变化');
  assert.ok(afterText.includes(stepId) || afterText.includes(goal.label),
    '声明的步骤/产品未进入真实 systemPrompt 装配结果');
  assert.ok(afterText.includes(num.id) || afterText.includes(num.label),
    '被选 numeric 依赖未进入真实 systemPrompt 装配结果');
}

/**
 * 数据：真实 Agent 回合、确定性响应、真实插件服务；算法：先经服务建立带来源的产品与步骤，
 * 再核对真实模型请求中的身份、被选产品、确认与任务提示是否按序出现且排除未选产品。
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  const repo = await getRepository(ctx, assert);

  const ns = nonce('ig');
  const stepId = `${ns}-step`;
  const identity = `You are scientist ${ns}; use only supplied prior products.`;
  const mission = `Write the ${ns} focused results from the supplied products.`;
  const ids = {};

  const result = await runTask({
    prompt: `Continue research step ${ns}.`,
    responses: ['Step completed.'],
    before(agent) {
      assert.ok(agent && agent.session && agent.session.header, 'before 必须收到真实完整 Agent');
      assert.equal(typeof agent.session.header.cwd, 'string', '真实 Agent 会话缺少 header.cwd');

      const goal = repo.addProduct({
        id: `${ns}-goal`,
        stepId: `${ns}-s0`,
        kind: 'free-text',
        label: `Goal ${ns}`,
        value: `TOKEN-GOAL-${ns}: compare activity with outcome.`,
      });
      const code = repo.addProduct({
        id: `${ns}-code`,
        stepId: `${ns}-s1`,
        kind: 'python-code',
        label: `Code ${ns}`,
        value: 'value = 42',
      });
      const table = repo.addProduct({
        id: `${ns}-table`,
        stepId: `${ns}-s1`,
        kind: 'numeric',
        label: `Table ${ns}`,
        value: 42,
        asCodeInput: true,
        sources: [{ codeProductId: code.id, sourceLines: { start: 1, end: 1 } }],
      });
      const unused = repo.addProduct({
        id: `${ns}-unused`,
        stepId: `${ns}-s9`,
        kind: 'free-text',
        label: `Unused ${ns}`,
        value: `TOKEN-UNUSED-${ns}`,
      });
      Object.assign(ids, { goal, code, table, unused });
      repo.declareStep({ stepId, identity, mission, dependsOn: [goal.id, table.id] });

      const built = repo.assembleMessages(stepId);
      assert.equal(built[0].content, identity, '真实服务装配的系统身份与声明不一致');
      assert.equal(built[built.length - 1].content, mission, '真实服务装配的任务提示不在末尾');
      const files = repo.codeInputFiles(stepId);
      assert.equal(files.length, 1, '数值产品未登记为代码输入文件');
      assert.equal(files[0].productId, table.id);
    },
    after(agent, { requests, events } = {}) {
      assert.ok(agent && agent.session, 'after 必须收到真实完整 Agent');
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合没有模型请求');
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合没有会话事件');
      assert.ok(ids.goal && ids.table, 'before 未执行，无法核对机制状态');

      const request = requests[0];
      const transcript = (request.messages || []).map((message) => ({
        role: String(message?.role || ''),
        text: messageText(message),
      }));
      const systemText = transcript.filter((m) => m.role === 'system').map((m) => m.text).join('\n');
      const userTexts = transcript.filter((m) => m.role === 'user').map((m) => m.text);
      const allText = transcript.map((m) => m.text).join('\n');

      assert.ok(systemText.includes(identity), '真实模型请求的 system 角色中缺少声明的研究者身份');
      assert.ok(userTexts.some((text) => text.includes(ids.goal.label) && text.includes(`TOKEN-GOAL-${ns}`)),
        '真实模型请求中没有把被选 free-text 产品包装成 USER 消息');
      assert.ok(userTexts.some((text) => text.includes(ids.table.label) && text.includes('42')),
        '真实模型请求中没有把被选 numeric 产品包装成 USER 消息');
      assert.ok(userTexts.some((text) => text.includes(mission)),
        '真实模型请求中没有步骤任务提示 USER 消息');

      const goalIndex = allText.indexOf(`TOKEN-GOAL-${ns}`);
      const goalAckIndex = allText.indexOf(`Acknowledged: ${ids.goal.label}.`);
      const tableIndex = allText.indexOf(ids.table.label);
      const tableAckIndex = allText.indexOf(`Acknowledged: ${ids.table.label}.`);
      const missionIndex = allText.indexOf(mission);
      assert.ok(goalIndex >= 0 && tableIndex >= 0 && missionIndex >= 0, '真实请求缺少产品正文或任务提示');
      assert.ok(goalAckIndex > goalIndex, '被选产品后缺少简短确认消息');
      assert.ok(tableAckIndex > tableIndex, 'numeric 产品后缺少简短确认消息');
      assert.ok(goalIndex < tableIndex && tableIndex < missionIndex, '身份/产品/任务提示未按固定顺序注入');
      assert.ok(missionIndex > goalAckIndex && missionIndex > tableAckIndex, '任务提示必须先于任何后续确认之后才出现');

      assert.ok(!allText.includes(`TOKEN-UNUSED-${ns}`) && !allText.includes(ids.unused.label),
        '未声明依赖的产品进入了真实模型请求上下文');

      const files = repo.codeInputFiles(stepId);
      assert.equal(files.length, 1, 'after 阶段真实服务的代码输入文件丢失');
      assert.equal(files[0].productId, ids.table.id);

      const trace = repo.traceProduct(ids.table.id);
      assert.deepEqual(trace.map((item) => item.id), [ids.table.id, ids.code.id],
        '下游数值必须能回溯到上游代码产品');
      assert.deepEqual(trace[0].sources[0].sourceLines, { start: 1, end: 1 },
        '下游引用必须保留上游代码行范围');

      const assistantSeen = events
        .filter((event) => String(event?.type || '').startsWith('assistant'))
        .map(assistantEventText)
        .join('\n');
      assert.ok(assistantSeen.includes('Step completed.'), '真实回合未记录确定性模型响应');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回请求与事件');
}