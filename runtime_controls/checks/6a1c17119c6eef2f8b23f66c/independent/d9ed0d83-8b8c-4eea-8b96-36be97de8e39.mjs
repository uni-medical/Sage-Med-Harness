// LOCKED: false
/**
 * 独立验收：BioDiscoveryAgent 式闭环实验设计编排扩展（role: orchestration）。
 *
 * 论文依据（Algorithm 1）：每轮 t 依次 literature → geneSearch → propose →
 * validate(while invalid: 重新提示 LLM 选基因) → critique → observe → (context 过大) summarize。
 * 本 Entry 声明为「orchestration 扩展服务，不替换 AgentFactory」：bdaOrchestrator 服务负责
 * 阶段推进、基因列表确定性校验、重试指令、重试耗尽降级、critic 修订、观测回填与压缩预算判定，
 * 并把每轮阶段/重试/拒绝原因/压缩次数记录为轨迹。
 *
 * 因此验收分两层：
 * 1) runtimeCheck：对已安装服务的真实调用，验证状态机输入变化 → 状态/输出变化，并含反例。
 * 2) integrationCheck：在全新真实 Profile 中跑真实 Agent 回合，验证该机制真的驱动 DSH 执行
 *    （模型给出无效基因列表时，确定性校验必须产生真实的下一次模型请求/持久事件）。
 */

const SERVICE = 'bdaOrchestrator';
const SECTION = 'bdaOrchestrator.plan';

function proposalText(genes) {
  return [
    '1. Reflection: 依据上轮观测调整。',
    '2. Research Plan: 聚焦通路后补足批次。',
    `3. Solution: ${genes.map((g, i) => `${i + 1}. ${g}`).join(', ')}`,
  ].join('\n');
}

function fullBatch(size, prefix) {
  return Array.from({ length: size }, (_, i) => `${prefix}${i + 1}`);
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集对象字符串。 */
function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') parts.push(block);
        else if (block && typeof block.text === 'string' && (block.type === 'text' || block.type === undefined)) {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join('\n');
}

/** user/message 的正文在 event.data.content；assistant/message 在 event.data.message.content。 */
function eventText(event) {
  const data = event?.data ?? {};
  if (event?.type === 'assistant/message') {
    const content = data?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
        .join('\n');
    }
    return '';
  }
  const content = data?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
      .join('\n');
  }
  return '';
}

async function runCompactionBudgetCases(svc, assert) {
  const rows = Array.from({ length: 400 }, (_, i) => ({ gene: `G${i}`, score: 0.1 }));
  const tight = svc.shouldCompact(rows, 100);
  const loose = svc.shouldCompact([], 100000);
  assert.equal(tight.required, true, '收紧预算时必须要求压缩');
  assert.equal(loose.required, false, '空观测 + 宽预算时不得要求压缩（反例）');
  assert.ok(tight.used > loose.used, 'token 估算必须随观测内容增长');
}

/** 接受一个完整批次；critic 开启时走真实的 critique 阶段。 */
function acceptBatch(svc, assert, genes) {
  const proposal = svc.submitProposal(proposalText(genes));
  assert.equal(proposal.status, 'accepted', `完整合法批次必须被接受: ${JSON.stringify(proposal.status)}`);
  assert.equal(proposal.validation.shortfall, 0, '完整批次不应有缺口');
  let accepted = proposal.accepted;
  if (svc.snapshot().phase === 'critique') {
    const critique = svc.submitCritique(proposalText(genes));
    assert.equal(critique.accepted.length, genes.length, 'critic 启用时修订列表须经同样校验后保持批次');
    accepted = critique.accepted;
  }
  assert.equal(svc.snapshot().phase, 'observe', '接受批次后应进入 observe');
  return accepted;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration');

  // —— 真实服务注册（按源码声明的服务名读取，不枚举 store）——
  const svc = await ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `真实服务 ${SERVICE} 必须已注册（entry=${entryId}）`);
  for (const method of [
    'startRound',
    'submitProposal',
    'submitCritique',
    'submitObservations',
    'endRound',
    'snapshot',
    'renderPromptSection',
    'shouldCompact',
  ]) {
    assert.equal(typeof svc[method], 'function', `服务必须暴露 ${method}()`);
  }

  const snap0 = svc.snapshot();
  const batchSize = snap0.batchSize;
  const maxRetries = snap0.maxRetries;
  const totalRounds = snap0.totalRounds;
  assert.ok(Number.isInteger(batchSize) && batchSize > 0, 'snapshot 必须给出真实 batchSize');
  assert.ok(Number.isInteger(totalRounds) && totalRounds > 0, 'snapshot 必须给出真实 totalRounds');

  // —— 提示接入：真实 systemPrompt 中该 section 反映活状态（输入变化→输出变化）——
  const assembled0 = await ctx.systemPrompt.assemble({});
  const section0 = assembled0.sections.find((s) => s.name === SECTION);
  assert.ok(section0, `真实提示装配必须包含 ${SECTION}`);
  assert.ok(
    String(section0.text).includes(`round ${snap0.round}/${totalRounds}`),
    `提示必须渲染真实轮次: ${section0.text}`,
  );
  assert.equal(svc.renderPromptSection(), section0.text, '提示文本必须由服务当前状态渲染');
  assert.ok(
    (assembled0.contexts ?? []).some((c) => String(c.name).startsWith(SERVICE)),
    '服务状态应作为动态 context 暴露',
  );

  // —— 阶段机：出相位调用必须被拒绝（反例）——
  let outOfPhaseRefused = false;
  try {
    const r = svc.submitProposal(proposalText(['JAK1']));
    outOfPhaseRefused = !(r && r.status === 'accepted');
  } catch {
    outOfPhaseRefused = true;
  }
  assert.ok(outOfPhaseRefused, 'idle 相位提交提案必须被拒绝');
  assert.equal(svc.snapshot().round, 0, '被拒绝的调用不得推进轮次');

  // —— 第 1 轮：启动 → 提案校验/重试 → 接受 → 观测回填 ——
  const started = svc.startRound();
  assert.equal(started.done, false);
  assert.equal(started.round, 1);
  assert.equal(svc.snapshot().phase, 'propose', '无工具阶段时首相位必须是 propose');

  const assembled1 = await ctx.systemPrompt.assemble({});
  const section1 = assembled1.sections.find((s) => s.name === SECTION);
  assert.ok(
    String(section1.text).includes(`round 1/${totalRounds}`) && String(section1.text).includes('propose'),
    `状态推进后真实提示必须随之变化: ${section1.text}`,
  );

  // 反例 1：批次不足 → 重试指令必须带具体原因（缺口数量）
  const shortBatch = svc.submitProposal(proposalText(['JAK1']));
  assert.equal(shortBatch.status, 'retry', '不足批大小的提案必须要求重试');
  assert.ok(
    new RegExp(`Retry 1/${maxRetries}`).test(String(shortBatch.instruction)),
    `重试指令必须写明第几次/上限: ${shortBatch.instruction}`,
  );
  assert.ok(
    String(shortBatch.instruction).includes(String(batchSize - 1)),
    `重试指令必须写明具体缺口 ${batchSize - 1}: ${shortBatch.instruction}`,
  );
  assert.equal(svc.snapshot().retries, 1, '重试次数必须被记录');

  // 反例 2：重复 + 非法符号 + 超批大小裁剪在同一次校验中生效
  const mixed = ['TP53', 'TP53', 'BAD GENE', ...fullBatch(batchSize + 3, 'X')];
  const mixedResult = svc.submitProposal(proposalText(mixed));
  const reasons = new Set(mixedResult.validation.rejected.map((r) => r.reason));
  for (const expected of ['duplicate', 'invalid-symbol', 'over-batch-size']) {
    assert.ok(reasons.has(expected), `拒绝原因必须包含 ${expected}，实际: ${[...reasons].join(',')}`);
  }
  assert.equal(mixedResult.validation.accepted.length, batchSize, '批大小必须被裁剪到 batchSize');
  assert.equal(mixedResult.validation.accepted[0], 'TP53', '去重后首个合法基因保留');
  assert.equal(
    mixedResult.validation.accepted[batchSize - 1],
    `X${batchSize - 1}`,
    '裁剪必须保留输入顺序，止于第 batchSize 个合法基因',
  );
  assert.equal(mixedResult.status, 'retry', '含无效项的批次整体必须要求重试');

  // 正例：完整合法批次被接受
  const round1Genes = fullBatch(batchSize, 'Y');
  const accepted1 = acceptBatch(svc, assert, round1Genes);
  assert.equal(accepted1.length, batchSize);
  const traceAfterAccept = svc.snapshot().traceLength;
  assert.ok(traceAfterAccept > snap0.traceLength, '每轮阶段轨迹必须被记录');

  // 观测回填：批外基因必须被拒，命中计数只按真实分数累计
  const obs1 = svc.submitObservations([
    { gene: round1Genes[0], score: 9.5 },
    { gene: round1Genes[1], score: -9.5 },
    { gene: round1Genes[2], score: 0.05 },
    { gene: 'ZZNOTINBATCH', score: 5 },
  ]);
  assert.equal(obs1.recorded.length, 3, '仅批次内基因的观测可被回填');
  const afterObs1 = svc.snapshot();
  assert.equal(afterObs1.testedCount, 3, '批外观测不得计入已测基因');
  assert.equal(afterObs1.hitCount, 1, '仅高于命中阈值的分数计入 hits');
  assert.equal(afterObs1.phase, 'round-end', '观测回填后应进入 round-end');
  assert.equal(svc.endRound().finished, false, `第 1 轮（共 ${totalRounds} 轮）不得结束实验`);

  // —— 第 2 轮：重试上限后降级为「部分有效 + 记录缺口」——
  svc.startRound();
  assert.equal(svc.snapshot().retries, 0, '新轮次必须重置每轮重试计数');
  let terminal = null;
  let retryCount = 0;
  for (let attempt = 0; attempt < maxRetries + 3; attempt += 1) {
    const r = svc.submitProposal(proposalText(['STAT3']));
    if (r.status === 'retry') retryCount += 1;
    else {
      terminal = r;
      break;
    }
  }
  assert.ok(terminal, '重试必须在上限后有终态，不得无限重试');
  assert.equal(retryCount, maxRetries, `重试次数必须恰为上限 ${maxRetries}`);
  assert.equal(terminal.status, 'accepted-partial', '超过重试上限必须降级为允许部分有效');
  assert.equal(terminal.accepted.length, 1, '降级时必须保留有效子集');
  assert.equal(terminal.shortfall, batchSize - 1, '降级时必须记录缺口');
  assert.equal(svc.snapshot().phase, 'observe', '降级后同样进入 observe');
  const obs2 = svc.submitObservations([{ gene: 'STAT3', score: 0.2 }]);
  assert.equal(obs2.recorded.length, 1);
  assert.equal(svc.snapshot().testedCount, 4, '已测基因必须累计到 4');
  assert.equal(svc.snapshot().hitCount, 1, '低于阈值的分数不得计为命中');
  svc.endRound();

  // —— 第 3 轮：已测基因必须被剔除 ——
  svc.startRound();
  const withTested = svc.submitProposal(proposalText([round1Genes[0], 'STAT3', ...fullBatch(batchSize - 2, 'Z')]));
  const alreadyTested = withTested.validation.rejected.filter((r) => r.reason === 'already-tested');
  assert.equal(alreadyTested.length, 2, '两个已测基因都必须以 already-tested 被剔除');
  assert.ok(
    withTested.validation.accepted.every((g) => g !== round1Genes[0] && g !== 'STAT3'),
    '接受列表不得包含已测基因',
  );
  const round3Genes = acceptBatch(svc, assert, fullBatch(batchSize, 'W'));
  assert.equal(svc.submitObservations([{ gene: round3Genes[0], score: 0.5 }]).recorded.length, 1);
  svc.endRound();

  // —— 剩余轮次推进到终止，验证轮次上限真实生效 ——
  for (let round = 4; round <= totalRounds; round += 1) {
    const r = svc.startRound();
    assert.equal(r.done, false);
    const genes = acceptBatch(svc, assert, fullBatch(batchSize, `R${round}`));
    assert.equal(svc.submitObservations([{ gene: genes[0], score: 0.5 }]).recorded.length, 1);
    const ended = svc.endRound();
    assert.equal(ended.finished, round === totalRounds, `第 ${round} 轮的结束状态必须符合总轮次`);
  }
  const finalSnap = svc.snapshot();
  assert.equal(finalSnap.finished, true, '达到总轮次后实验必须结束');
  assert.equal(finalSnap.phase, 'done');
  assert.equal(finalSnap.round, totalRounds, '轮次不得越过上限');
  let refusedAfterFinish = false;
  try {
    refusedAfterFinish = svc.startRound().done === true;
  } catch {
    refusedAfterFinish = true;
  }
  assert.ok(refusedAfterFinish, '已结束的实验不得再开新一轮（反例）');
  assert.equal(svc.snapshot().round, totalRounds, '拒绝启动后轮次不得变化');

  const assembledEnd = await ctx.systemPrompt.assemble({});
  const sectionEnd = assembledEnd.sections.find((s) => s.name === SECTION);
  assert.ok(String(sectionEnd.text).includes('done'), `结束态必须反映到真实提示: ${sectionEnd.text}`);
  assert.ok(finalSnap.traceLength > traceAfterAccept, '轨迹必须随轮次增长');

  // 压缩预算判定（观测回填后按 token 预算估算）：输入变化 → 决策变化 + 反例
  await runCompactionBudgetCases(svc, assert);
  assert.equal(finalSnap.compactions, 0, '未超预算时不得记录压缩次数');
  // critic 路径：安装配置未启用时，critique 相位不得被静默进入
  if (!finalSnap.tools.critic) {
    let critiqueRefused = false;
    try {
      const r = svc.submitCritique(proposalText(['JAK1']));
      critiqueRefused = !(r && Array.isArray(r.accepted));
    } catch {
      critiqueRefused = true;
    }
    assert.ok(critiqueRefused, 'critic 未启用时 critique 调用必须被拒绝（相位守卫）');
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');

  const svc = await ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.snapshot === 'function', `真实服务 ${SERVICE} 必须已注册（entry=${entryId}）`);
  const snap0 = svc.snapshot();
  const batchSize = snap0.batchSize;

  // 真实提示装配：取一条与轮次无关的稳定文本行作为该机制的模型可见指纹
  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((s) => s.name === SECTION);
  assert.ok(section, `真实提示装配必须包含 ${SECTION}`);
  const lines = String(section.text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const marker =
    lines.find((l) => l.length >= 20 && !/round|phase|tested genes|observations|hits/i.test(l)) ??
    lines.find((l) => l.length >= 8) ??
    '';
  assert.ok(marker.length > 0, '编排 section 必须含有可核对的指引文本');

  const responses = [
    // 第 1 次：故意给不足批大小的合法基因列表 → 确定性校验必须判无效
    proposalText(['JAK1']),
    // 第 2 次：仍不足 → 再次重试
    proposalText(['STAT3']),
    // 第 3 次：仍不足 → 达到重试上限前最后一次
    proposalText(['PTPN2']),
    // 收尾：非 Solution 文本，避免超出声明响应序列
    '本轮设计已结束。',
  ];

  const result = await runTask({
    prompt: '为本轮 CRISPR 扰动筛选设计下一批要测试的基因，并按 Reflection / Research Plan / Solution 格式回答。',
    responses,
  });
  const requests = result.requests ?? [];
  const events = result.events ?? [];
  assert.ok(requests.length >= 1, '真实回合必须产生模型请求');
  const texts = requests.map(requestText);

  // 1) 机制进入真实模型可见提示
  assert.ok(
    texts[0].includes(marker),
    `编排指引必须进入真实模型提示。期望包含: ${marker}\n实际首请求正文前 2000 字: ${texts[0].slice(0, 2000)}`,
  );
  assert.ok(!/Retry 1\//.test(texts[0]), '首个请求不应已经是重试指令（反例基线）');

  // 2) 论文 Algorithm 1 的回环必须真实驱动 DSH：无效基因列表 → 真实后续模型请求
  assert.ok(
    requests.length >= 2,
    `模型给出不足批大小的基因列表后，确定性校验必须驱动一次真实后续请求（实际请求数 ${requests.length}）。` +
      `首个请求含 Solution 但未触发重试，说明校验没有驱动执行。`,
  );
  assert.ok(requests.length <= responses.length, '重试不得产生超出声明响应序列的额外模型请求');

  const followUpTexts = texts.slice(1);
  const retryText = followUpTexts.join('\n');
  assert.ok(/retry/i.test(retryText), `后续请求必须携带重试指令: ${retryText.slice(0, 1500)}`);
  assert.ok(
    new RegExp(`\\b${batchSize - 1}\\b`).test(retryText) || /shortfall|invalid|duplicate|short|缺|不足/i.test(retryText),
    '重试指令必须含具体原因（缺口/非法/重复），不能只是泛泛要求重来',
  );

  // 3) 决定必须落成持久事件（user/message 正文在 event.data.content）
  const userEvents = events.filter((e) => e.type === 'user/message');
  const durableRetry = userEvents.some((e) => /retry/i.test(eventText(e)));
  assert.ok(durableRetry, '重试指令必须作为真实 user/message 事件持久化，而非仅存在于内存');

  // 4) 机制状态必须由真实模型输出推动（不是静态提示）
  const after = svc.snapshot();
  assert.ok(
    after.traceLength > snap0.traceLength,
    '真实回合后编排轨迹必须增长，说明模型输出进入了确定性校验流程',
  );
  assert.ok(
    after.retries >= 1 || after.round >= 1,
    `真实回合后必须记录重试/轮次状态（round=${after.round}, retries=${after.retries}）`,
  );
  assert.ok(
    after.phase !== 'idle' || after.round >= 1,
    '编排不得在整个真实回合中停留在 idle 相位',
  );
}