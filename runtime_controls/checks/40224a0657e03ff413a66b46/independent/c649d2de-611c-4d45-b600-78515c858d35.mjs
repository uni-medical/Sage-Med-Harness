// LOCKED: false
/**
 * 独立验收：上下文记忆层（RVQ 单元码 + few-shot 提示构造 + 记忆状态注入真实 prompt）。
 * 只通过当前 Profile 已安装的真实服务验证行为，不导入旧源码、不复制自测。
 */

const SERVICE_NAME = 'vcRvqCtxMemory';

async function mustThrow(fn) {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

function tinyBooks() {
  return [
    [[1, 0], [0, 1]],
    [[0.5, 0], [0, 0.5]],
    [[0.25, 0], [0, 0.25]],
  ];
}

function deepCodebooks() {
  const books = [];
  for (let l = 0; l < 8; l += 1) {
    const book = [];
    for (let k = 0; k < 32; k += 1) {
      book.push([
        ((k + 1) / 33) * Math.cos(l + 1),
        ((k + 1) / 33) * Math.sin(l + 1),
        (l + 1) / 9 - k / 64,
        0.5 - (k % 7) / 10,
      ]);
    }
    books.push(book);
  }
  return books;
}

function assembledText(assembly) {
  const parts = [];
  for (const s of assembly.sections || []) parts.push(String(s.text ?? ''));
  for (const c of assembly.contexts || []) parts.push(String(c.text ?? ''));
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实 systemPrompt 服务必需');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '真实 reflect 服务必需');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `已安装插件必须提供 ${SERVICE_NAME} 记忆服务`);
  assert.ok(typeof service.encode === 'function', '记忆服务必须能编码 RVQ 码');
  assert.ok(typeof service.groupCodes === 'function', '记忆服务必须提供群体级码聚合');
  assert.ok(typeof service.retrieve === 'function', '记忆服务必须提供类别平衡示例检索');
  assert.ok(typeof service.buildPrompt === 'function', '记忆服务必须构造 few-shot 提示');
  assert.ok(typeof service.recordDecision === 'function', '记忆服务必须解析并记住模型决策');

  // 1) 确定性残差量化：逐级选最近码本项并扣减残差。
  const small = await service.encode([1.4, 0.2], tinyBooks());
  assert.ok(Array.isArray(small.codes) && small.codes.length === 3, '应按码本层数输出有序码序列');
  assert.equal(JSON.stringify(small.codes), JSON.stringify([0, 0, 1]), 'RVQ 应逐级选择最近项并扣减残差');
  assert.ok(Math.abs(small.residualNorm - Math.sqrt(0.0125)) < 1e-9, '末级残差范数应为扣减后的真实残差');
  assert.ok(Math.abs(small.reconstructionNorm - Math.sqrt(1.5 * 1.5 + 0.25 * 0.25)) < 1e-9, '重建范数应由各级码向量之和得出');

  // 2) 论文尺度：8 级码本 × 每级 32 项，输出 8 个有序码；重复调用稳定。
  const books = deepCodebooks();
  const vector = [0.3, -0.2, 0.4, 0.1];
  const first = await service.encode(vector, books);
  const second = await service.encode(vector, books);
  assert.equal(first.codes.length, 8, '单细胞应压缩为 8 个有序码');
  for (const code of first.codes) {
    assert.ok(Number.isInteger(code) && code >= 0 && code < 32, '每级码必须是 0..31 的整数');
  }
  assert.equal(JSON.stringify(first.codes), JSON.stringify(second.codes), '同一输入必须得到相同码序列');

  // 3) 群体级聚合：逐级多数投票并给出支持度。
  const repeated = [first.codes, first.codes, first.codes];
  const grouped = await service.groupCodes(repeated);
  assert.equal(grouped.codes.length, 8, '群体级码应保留 8 个层级');
  assert.equal(JSON.stringify(grouped.codes), JSON.stringify(first.codes), '全体一致的细胞群体应保持同一码序列');
  for (const s of grouped.support) assert.ok(Math.abs(s - 1) < 1e-9, '全一致群体每级支持度应为 1');

  const mixed = await service.groupCodes([
    [4, 1, 0, 0, 0, 0, 0, 0],
    [4, 1, 0, 0, 0, 0, 0, 0],
    [4, 2, 0, 0, 0, 0, 0, 0],
  ]);
  assert.equal(mixed.codes[0], 4, '多数级码应取多数投票结果');
  assert.equal(mixed.codes[1], 1, '少数票不应改写多数码');
  assert.ok(Math.abs(mixed.support[1] - 2 / 3) < 1e-9, '支持度应为同意细胞的比例');

  // 4) few-shot 示例检索：类别平衡（至少两个少数类）优先于纯相似度。
  const query = [1, 0, 0, 0];
  const candidates = [
    { name: 'bet-a', label: 'BETTER', vector: [1, 0, 0, 0] },
    { name: 'bet-b', label: 'BETTER', vector: [0.9, 0.1, 0, 0] },
    { name: 'bet-c', label: 'BETTER', vector: [0.8, 0, 0, 0.2] },
    { name: 'wor-a', label: 'WORSE', vector: [0, 1, 0, 0] },
    { name: 'wor-b', label: 'WORSE', vector: [0, 0, 0, 1] },
  ];
  const picked = await service.retrieve(query, candidates, { topK: 3, minMinority: 2 });
  assert.equal(picked.length, 3, '检索应返回 topK 条参考化合物');
  assert.equal(picked.filter((p) => p.label === 'WORSE').length, 2, '即使少数类相似度最低也必须至少取两个少数类');
  assert.equal(new Set(picked.map((p) => p.ref.name)).size, 3, '检索结果不得重复同一参考化合物');
  for (let i = 1; i < picked.length; i += 1) {
    assert.ok(picked[i - 1].similarity >= picked[i].similarity, '返回结果应按相似度降序排列');
  }
  assert.ok(picked.some((p) => p.ref.name === 'bet-a'), '最高相似度多数类仍应入选');

  const scarce = await service.retrieve(query, candidates.slice(0, 4), { topK: 3, minMinority: 2 });
  assert.equal(scarce.length, 3, '少数类不足时仍应返回 topK 条');
  assert.equal(new Set(scarce.map((p) => p.ref.name)).size, 3, '少数类不足时也不得重复填充');

  // 5) few-shot 提示骨架：包含基线群体码、示例、靶点/通路、情境、模块方向与平衡参考集。
  const parts = {
    baselineGroupCodes: [5, 0, 31, 7, 2, 9, 11, 13],
    perturbationExemplars: [{ name: 'metformin', effect: 'up' }],
    drugTargets: ['TNF'],
    drugPathways: ['NF-kB'],
    contextCue: 'in vitro PBMC 4-day culture',
    moduleGenes: ['CD3D', 'IL32'],
    moduleDirection: 'aged-up',
    referenceCompounds: [
      { name: 'rapamycin', label: 'WORSE' },
      { name: 'dasatinib', label: 'BETTER' },
    ],
  };
  const prompt = await service.buildPrompt(parts);
  assert.ok(typeof prompt === 'string' && prompt.length > 0, '应生成非空提示文本');
  for (const literal of ['TNF', 'NF-kB', 'in vitro PBMC 4-day culture', 'CD3D', 'IL32', 'aged-up', 'metformin', 'rapamycin', 'WORSE', 'dasatinib', 'BETTER']) {
    assert.ok(prompt.includes(literal), `提示必须包含 ${literal}`);
  }
  assert.ok(/decision/i.test(prompt) && /confidence/i.test(prompt), '提示必须要求决策与 1–10 置信度');
  assert.ok(/rationale|reason/i.test(prompt), '提示必须要求一句理由');
  assert.equal(await service.buildPrompt(parts), prompt, '相同上下文必须生成相同提示');
  const swapped = await service.buildPrompt({ ...parts, baselineGroupCodes: [0, 5, 31, 7, 2, 9, 11, 13] });
  assert.ok(swapped !== prompt, '基线码的顺序必须体现在提示中');
  assert.equal(await mustThrow(() => service.buildPrompt({ ...parts, moduleDirection: 'increased' })), true, '非法的老化方向必须被拒绝');

  // 6) 决策解析：BETTER/WORSE + 1–10 置信度 + 理由；越界与缺字段必须拒绝。
  const parsed = await service.recordDecision('DECISION: BETTER\nCONFIDENCE: 9\nRATIONALE: restores both aged-up and aged-down axes.');
  assert.equal(parsed.decision, 'BETTER', '应解析出决策');
  assert.equal(parsed.confidence, 9, '应解析出数值置信度');
  assert.ok(String(parsed.rationale || '').includes('restores both'), '应解析出理由文本');
  const one = await service.recordDecision('DECISION: WORSE\nCONFIDENCE: 1\nRATIONALE: no shift.');
  assert.equal(one.confidence, 1, '置信度下界 1 应可接受');
  const ten = await service.recordDecision('DECISION: WORSE\nCONFIDENCE: 10\nRATIONALE: saturated.');
  assert.equal(ten.confidence, 10, '置信度上界 10 应可接受');
  assert.equal(await mustThrow(() => service.recordDecision('DECISION: BETTER\nCONFIDENCE: 11\nRATIONALE: out of range')), true, '置信度越界必须被拒绝');
  assert.equal(await mustThrow(() => service.recordDecision('CONFIDENCE: 5\nRATIONALE: missing decision')), true, '缺少决策字段必须被拒绝');

  // 7) 真实 prompt 注入：每次 assemble 反映最新记忆状态（码本维度、示例池、最近提示骨架、最近判定）。
  const before = assembledText(await ctx.systemPrompt.assemble({}));
  await service.recordDecision('DECISION: WORSE\nCONFIDENCE: 6\nRATIONALE: aged-up axes not reversed.');
  const afterDecision = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterDecision !== before, '记录判定后真实 prompt 必须变化');
  assert.ok(/WORSE/.test(afterDecision), '真实 prompt 必须包含最新判定方向');
  assert.ok(/6/.test(afterDecision) && /32/.test(afterDecision), '真实 prompt 必须包含置信度与 8x32 码本摘要');
  assert.ok(/residu|quantiz/i.test(afterDecision), '真实 prompt 必须说明 RVQ 码作为词表扩展的协议');

  const afterRetrieve = await service.retrieve(query, candidates, { topK: 3, minMinority: 2 });
  assert.equal(afterRetrieve.length, 3, '再次检索应正常工作');
  const promptA = await service.buildPrompt(parts);
  const stateA = assembledText(await ctx.systemPrompt.assemble({}));
  await service.recordDecision('DECISION: BETTER\nCONFIDENCE: 8\nRATIONALE: balanced multi-axis restoration.');
  const promptB = await service.buildPrompt({ ...parts, perturbationExemplars: [{ name: 'rapamycin', effect: 'down' }, { name: 'metformin', effect: 'up' }] });
  const stateB = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(promptB !== promptA, '示例变化应改变提示骨架');
  assert.ok(stateB !== stateA, '提示骨架与示例池变化后真实 prompt 必须再次变化');
  assert.ok(/BETTER/.test(stateB) && /8/.test(stateB), '真实 prompt 必须反映最新判定与置信度');
  assert.ok(/exemplar|示例/i.test(stateB), '真实 prompt 应摘要示例池统计');

  if (typeof service.snapshot === 'function') {
    const snapshot = await service.snapshot();
    assert.ok(snapshot && typeof snapshot === 'object', '快照必须是对象');
    assert.equal(snapshot.lastDecision && snapshot.lastDecision.decision, 'BETTER', '快照必须与最近判定一致');
    assert.ok(snapshot.lastDecision && snapshot.lastDecision.confidence === 8, '快照必须与最近置信度一致');
  }
}

function requestText(request) {
  const parts = [];
  for (const message of request.messages || []) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof runTask === 'function', '真实 runTask 必需');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '真实 reflect 服务必需');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `已安装插件必须提供 ${SERVICE_NAME} 记忆服务`);

  const baselineAssembly = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(typeof baselineAssembly === 'string' && baselineAssembly.length > 0, '真实 prompt 组装必须返回文本');

  let firstText = '';
  const first = await runTask({
    prompt: '仅回复“基线已记录”。',
    responses: ['基线已记录。'],
    after(agent, { requests, events } = {}) {
      assert.ok(agent, 'after 必须收到真实 agent 句柄');
      assert.ok(Array.isArray(requests) && requests.length > 0, '真实回合必须产生模型请求');
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件');
      for (const request of requests) {
        assert.ok(Array.isArray(request.messages) && request.messages.length > 0, '模型请求必须带真实消息数组');
      }
      firstText = requestText(requests[requests.length - 1]);
      assert.ok(firstText.includes('仅回复“基线已记录”'), '首个回合必须把用户提示送入模型可见正文');
    },
  });
  assert.ok(first && Array.isArray(first.requests), 'runTask 必须返回真实请求记录');
  assert.ok(firstText.length > 0, '首个回合必须向模型发出用户提示');
  assert.ok(!/WORSE[\s\S]{0,48}9/.test(firstText), '首个回合（尚未记录判定）不得携带后续记忆状态');

  let stateText = '';
  const second = await runTask({
    prompt: '按当前记忆状态给出下一次判定摘要，只回复“摘要已生成”。',
    responses: ['摘要已生成。'],
    async before(agent) {
      assert.ok(agent, 'before 必须收到真实 agent 句柄');
      const memory = ctx.reflect.get(SERVICE_NAME);
      assert.ok(memory, 'before 阶段必须能读到真实记忆服务');
      const picked = await memory.retrieve(
        [1, 0, 0, 0],
        [
          { name: 'bet-a', label: 'BETTER', vector: [1, 0, 0, 0] },
          { name: 'bet-b', label: 'BETTER', vector: [0.9, 0.1, 0, 0] },
          { name: 'wor-a', label: 'WORSE', vector: [0, 1, 0, 0] },
          { name: 'wor-b', label: 'WORSE', vector: [0, 0, 1, 0] },
        ],
        { topK: 3, minMinority: 2 },
      );
      assert.equal(picked.length, 3, '真实回合前应按平衡策略取到 3 条参考');
      await memory.buildPrompt({
        baselineGroupCodes: [5, 0, 31, 7, 2, 9, 11, 13],
        perturbationExemplars: [{ name: 'metformin', effect: 'up' }],
        drugTargets: ['TNF'],
        drugPathways: ['NF-kB'],
        contextCue: 'in vitro PBMC culture',
        moduleGenes: ['CD3D', 'IL32'],
        moduleDirection: 'aged-up',
        referenceCompounds: picked.map((p) => ({ name: p.ref.name, label: p.label })),
      });
      await memory.recordDecision('DECISION: WORSE\nCONFIDENCE: 9\nRATIONALE: aged-up axes remain unreversed.');
    },
    after(agent, { requests, events } = {}) {
      assert.ok(agent, 'after 必须收到真实 agent 句柄');
      assert.ok(Array.isArray(requests) && requests.length > 0, '真实回合必须产生模型请求');
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件');
      stateText = requestText(requests[requests.length - 1]);
    },
  });
  assert.ok(second && Array.isArray(second.requests) && second.requests.length > 0, '第二回合必须返回真实请求');
  assert.ok(stateText.length > 0, '第二回合模型可见正文必须非空');
  assert.ok(stateText.includes('按当前记忆状态给出下一次判定摘要'), '第二回合必须真实送入本回合用户提示');
  assert.ok(/WORSE[\s\S]{0,48}9/.test(stateText), '真实 prompt 必须携带记忆层最新判定状态（WORSE@9）');
  assert.ok(stateText !== firstText, '记忆状态变化必须改变真实模型可见上下文');
  assert.ok(/residu|quantiz/i.test(stateText), '真实 prompt 必须携带 RVQ 码表协议上下文');

  const afterAssembly = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterAssembly !== baselineAssembly, '任务后真实 prompt 组装必须反映新的记忆状态');
  assert.ok(/WORSE/.test(afterAssembly), '任务后真实 prompt 必须包含最新判定');
}