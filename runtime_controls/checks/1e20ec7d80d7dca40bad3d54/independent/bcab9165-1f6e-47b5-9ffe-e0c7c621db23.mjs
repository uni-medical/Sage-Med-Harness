// LOCKED: false
/**
 * 独立验收：ColaCare 风格滚动上下文包（contextMemory 机制扩展）。
 *
 * 论文依据（arXiv:2410.02551v2）：§4.2.1 buildPatientRecord/Prompt + Retriever top-K；
 * §4.2.2 MetaAgent 汇总全部医生评审；§4.2.3 第 j 轮 DoctorAgent 上下文 =
 * 上一轮自身评审 + 当前报告 + 当轮检索文档；Eq.(10) MetaAgent 上下文 = 上一轮报告 +
 * 全部医生表态；"only latest round retained" 即滚动不累积。本 Entry 声明的是
 * ctx.systemPrompt.context 注入（extend 原生 Agent，不替换 ReAct），因此验收：
 *   1) 真实服务 colacareContext 已注册；
 *   2) 每次 systemPrompt.assemble 从实时滚动状态生成 context 文本；
 *   3) 检索 top-K 按余弦相似度排序、K 受配置约束，且非法输入被拒；
 *   4) 滚动状态机只保留上一轮，非法 advance 不推进状态；
 *   5) 真实 Agent 回合的模型请求正文确实携带注入上下文，且第二轮状态更新替换第一轮内容。
 * 纯函数（buildPatientRecord/buildDoctorContext/buildMetaContext 的文本拼装）由安装自测覆盖，
 * 此处只通过已安装的真实服务与 prompt 组装结果验证其在线接线。
 */

const CONTEXT_PREFIX = 'colacare-context';

function getService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const reflected = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('colacareContext')
    : undefined;
  if (reflected !== undefined) return reflected;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get('colacareContext');
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function requireService(ctx, assert) {
  const service = getService(ctx);
  assert.ok(
    service && typeof service.advance === 'function' && typeof service.snapshot === 'function',
    '真实服务 colacareContext 未注册：插件未加载或未通过 ctx.provide 发布（加载失败时后续行为无法验收）',
  );
  return service;
}

/** 取本次真实 assemble 结果中由本插件注册的那一个 context。 */
function pickContext(assembled, assert) {
  assert.ok(assembled && Array.isArray(assembled.contexts), '真实 systemPrompt.assemble 必须返回 contexts 数组');
  const matching = assembled.contexts.filter(
    (c) => c && typeof c.name === 'string' && c.name.startsWith(CONTEXT_PREFIX),
  );
  assert.equal(
    matching.length,
    1,
    `真实提示中应恰好包含一个 ${CONTEXT_PREFIX}* context，实际 ${matching.length} 个`,
  );
  assert.equal(typeof matching[0].text, 'string', 'assemble 后 context.text 必须是已解析字符串');
  return matching[0];
}

function countIn(text, needle) {
  if (!needle) return 0;
  return text.split(needle).length - 1;
}

function nonce() {
  return Math.random().toString(36).slice(2, 10);
}

/** 只读取单个请求 messages[].content 的文本块，不递归整个对象。 */
function requestText(request) {
  const out = [];
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (typeof content === 'string') out.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
      }
    }
  }
  return out;
}

function eventText(event) {
  if (event && event.type === 'assistant/message') {
    return requestText({ messages: [event.data && event.data.message] }).join('\n');
  }
  if (event && event.type === 'user/message') {
    const data = event.data;
    if (!data) return '';
    if (typeof data.content === 'string') return data.content;
    if (Array.isArray(data.content)) {
      return data.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
    }
  }
  return '';
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', '本 Entry 的 harness.role 必须是 contextMemory');
  assert.ok(entryId === undefined || typeof entryId === 'string');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', '真实 ctx.systemPrompt.assemble 必须可用');

  const service = requireService(ctx, assert);

  // 基准：真实 prompt 组装结果
  const baseSnapshot = service.snapshot();
  assert.equal(typeof baseSnapshot.round, 'number', 'snapshot().round 必须是数字');
  assert.equal(typeof baseSnapshot.topK, 'number', 'snapshot().topK 必须是数字');
  assert.ok(baseSnapshot.topK > 0, 'topK 必须是正整数');
  assert.ok(Array.isArray(baseSnapshot.lastDocuments), 'snapshot().lastDocuments 必须是数组');

  const baseAssembly = await ctx.systemPrompt.assemble({});
  const baseContext = pickContext(baseAssembly, assert);
  const baseText = baseContext.text;
  const repeatText = pickContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.equal(repeatText, baseText, '状态不变时 assemble 输出必须是确定性的');

  const n = nonce();
  const markPatient = `RUNTIME-PATIENT-${n}`;
  const markReview1 = `RUNTIME-REVIEW1-${n}`;
  const markMeta1 = `RUNTIME-META1-${n}`;
  const markDoc1 = `RUNTIME-DOC1-${n}`;
  const markReview2 = `RUNTIME-REVIEW2-${n}`;
  const markMeta2 = `RUNTIME-META2-${n}`;
  const markDoc2 = `RUNTIME-DOC2-${n}`;

  // (1) 第 1 轮：患者记录 + 医生评审 + Meta 报告 + 当轮检索文档
  service.setPatientRecord(`患者记录 ${markPatient}`);
  const round1 = service.advance({
    doctorReview: `医生评审 ${markReview1}`,
    metaReport: `会诊报告 ${markMeta1}`,
    documents: [{ title: 'CKD', text: `文档正文 ${markDoc1}` }],
  });
  assert.equal(round1, baseSnapshot.round + 1, 'advance 必须把轮次推进 1');

  const afterFirst = pickContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.notEqual(afterFirst, baseText, '状态更新后真实 prompt 组装结果必须变化');
  for (const [label, mark] of [
    ['患者记录', markPatient],
    ['上一轮评审', markReview1],
    ['MetaAgent 报告', markMeta1],
    ['当轮检索文档', markDoc1],
  ]) {
    assert.equal(countIn(afterFirst, mark), 1, `${label}标记在单次 assemble 正文中应恰好出现一次`);
  }
  assert.ok(
    afterFirst.indexOf(markPatient) < afterFirst.indexOf(markReview1),
    '滚动上下文包中患者记录应排在评审/报告之前（固定顺序）',
  );

  const snap1 = service.snapshot();
  assert.equal(snap1.lastDoctorReview, `医生评审 ${markReview1}`);
  assert.equal(snap1.lastMetaReport, `会诊报告 ${markMeta1}`);
  assert.equal(snap1.lastDocuments.length, 1);
  assert.match(snap1.lastDocuments[0].text, new RegExp(markDoc1));

  // (2) 滚动语义：第 2 轮只保留上一轮，不累积完整历史
  const round2 = service.advance({
    doctorReview: `医生评审 ${markReview2}`,
    metaReport: `会诊报告 ${markMeta2}`,
    documents: [{ title: 'HD', text: `文档正文 ${markDoc2}` }],
  });
  assert.equal(round2, round1 + 1);
  const afterSecond = pickContext(await ctx.systemPrompt.assemble({}), assert).text;
  for (const [label, mark] of [
    ['第 2 轮评审', markReview2],
    ['第 2 轮报告', markMeta2],
    ['第 2 轮文档', markDoc2],
  ]) {
    assert.equal(countIn(afterSecond, mark), 1, `${label}标记应恰好出现一次`);
  }
  for (const [label, mark] of [
    ['第 1 轮评审', markReview1],
    ['第 1 轮报告', markMeta1],
    ['第 1 轮文档', markDoc1],
  ]) {
    assert.equal(
      countIn(afterSecond, mark),
      0,
      `滚动上下文不应保留${label}（历史只保留最近一轮），实际仍在 assemble 正文中`,
    );
  }
  const snap2 = service.snapshot();
  assert.equal(snap2.lastDocuments.length, 1);
  assert.match(snap2.lastDocuments[0].text, new RegExp(markDoc2));

  // (3) 通过服务做 top-K 余弦检索，独立验算分数与并列次序
  const query = [1, 0];
  const corpus = [[1, 0], [0, 1], [1, 1], [1, 0]];
  const ranked = service.retrieve(query, corpus);
  const k = snap2.topK;
  const expectedLen = Math.min(k, corpus.length);
  assert.equal(ranked.length, expectedLen, `检索结果数应等于 min(topK=${k}, 文档数)`);
  assert.equal(ranked[0].index, 0, 'cos=1 的文档应排第一，并列时取较小下标');
  assert.ok(Math.abs(ranked[0].score - 1) < 1e-9, '完全同向向量余弦相似度应为 1');
  if (expectedLen > 1) {
    assert.equal(ranked[1].index, 3, '并列最高分的第二个文档应按下标升序排第二');
    assert.ok(Math.abs(ranked[1].score - 1) < 1e-9, '并列项分数应同为 1');
  }
  if (expectedLen > 2) {
    assert.equal(ranked[2].index, 2, '分数 1/sqrt(2) 的文档排第三');
    assert.ok(Math.abs(ranked[2].score - Math.SQRT1_2) < 1e-9, '对角向量余弦应为 1/sqrt(2)');
  }
  const rankedAgain = service.retrieve(query, corpus);
  assert.deepEqual(
    rankedAgain.map((r) => [r.index, r.score]),
    ranked.map((r) => [r.index, r.score]),
    '相同输入的检索必须完全确定',
  );

  // (4) 反例与边界：非法输入必须抛出明确错误，且不得推进状态
  const roundBeforeErrors = service.snapshot().round;
  assert.throws(() => service.retrieve([1], [[1, 2]]), RangeError, '维度不匹配必须抛 RangeError');
  assert.throws(() => service.retrieve([1, 'a'], [[1, 2]]), TypeError, '非有限数向量元素必须抛 TypeError');
  assert.throws(() => service.advance({ doctorReview: '', metaReport: 'r' }), TypeError, '空评审必须抛 TypeError');
  assert.throws(() => service.setPatientRecord('   '), TypeError, '空患者记录必须抛 TypeError');
  const snapAfterErrors = service.snapshot();
  assert.equal(snapAfterErrors.round, roundBeforeErrors, '失败的 advance 不得推进滚动状态');
  assert.equal(snapAfterErrors.lastMetaReport, `会诊报告 ${markMeta2}`, '失败输入不得改写上一轮报告');

  // 状态仍可实时反映到组装结果
  const stillFresh = pickContext(await ctx.systemPrompt.assemble({}), assert).text;
  assert.equal(stillFresh, afterSecond, '拒绝非法输入后状态与组装结果应保持一致');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask');
  const service = requireService(ctx, assert);

  // 本任务不发起工具调用，只验证上下文注入如何改变模型实际收到的请求。
  const n = nonce();
  const markPatient = `IT-PATIENT-${n}`;
  const markReview1 = `IT-REVIEW1-${n}`;
  const markMeta1 = `IT-META1-${n}`;
  const markDoc1 = `IT-DOC1-${n}`;
  const markReview2 = `IT-REVIEW2-${n}`;
  const markMeta2 = `IT-META2-${n}`;
  const markDoc2 = `IT-DOC2-${n}`;

  const answer1 = '第一轮结论：已读取滚动会诊上下文。';
  const first = await runTask({
    prompt: '给出第 1 轮会诊结论。',
    responses: [answer1],
    before: (agent) => {
      assert.ok(agent, 'runTask.before 应收到真实 Agent');
      service.setPatientRecord(`患者记录 ${markPatient}`);
      const round = service.advance({
        doctorReview: `医生评审 ${markReview1}`,
        metaReport: `会诊报告 ${markMeta1}`,
        documents: [{ title: 'CKD', text: `文档正文 ${markDoc1}` }],
      });
      assert.equal(typeof round, 'number', '真实服务 advance 必须返回轮次');
      assert.equal(service.snapshot().lastDoctorReview, `医生评审 ${markReview1}`);
    },
  });

  assert.ok(Array.isArray(first.requests) && first.requests.length >= 1, '第一轮应产生真实模型请求');
  const firstRequest = first.requests[first.requests.length - 1];
  const firstText = requestText(firstRequest).join('\n');
  assert.match(firstText, /给出第 1 轮会诊结论。/, '真实请求应携带本回合用户提示');
  for (const [label, mark] of [
    ['患者记录', markPatient],
    ['医生评审', markReview1],
    ['MetaAgent 报告', markMeta1],
    ['检索文档', markDoc1],
  ]) {
    assert.equal(countIn(firstText, mark), 1, `模型实际请求正文应包含${label}，且在单请求中只出现一次`);
  }
  const assistantText1 = (first.events || []).map(eventText).join('\n');
  assert.match(assistantText1, /第一轮结论/, '真实会话事件应记录确定性模型的回复');

  // 第二轮：滚动状态更新后，真实请求正文应出现新内容并丢弃上一轮内容
  const answer2 = '第二轮结论：滚动上下文已替换上一轮内容。';
  const second = await runTask({
    prompt: '给出第 2 轮会诊结论。',
    responses: [answer2],
    before: () => {
      service.advance({
        doctorReview: `医生评审 ${markReview2}`,
        metaReport: `会诊报告 ${markMeta2}`,
        documents: [{ title: 'HD', text: `文档正文 ${markDoc2}` }],
      });
    },
  });
  assert.ok(second.requests.length >= 1, '第二轮应产生真实模型请求');
  const secondRequest = second.requests[second.requests.length - 1];
  const secondText = requestText(secondRequest).join('\n');
  assert.match(secondText, /给出第 2 轮会诊结论。/, '第二轮请求应携带本回合用户提示');
  assert.equal(countIn(secondText, markReview2), 1, '第二轮模型请求中应出现且只出现一次新评审');
  const newContextBlock = requestText(secondRequest).find((block) => block.includes(markReview2));
  assert.ok(newContextBlock, '第二轮请求应包含承载最新滚动上下文的文本块');
  for (const [label, mark] of [
    ['患者记录', markPatient],
    ['第 2 轮报告', markMeta2],
    ['第 2 轮文档', markDoc2],
  ]) {
    assert.match(newContextBlock, new RegExp(mark), `最新上下文块应包含${label}`);
  }
  for (const [label, mark] of [
    ['第 1 轮评审', markReview1],
    ['第 1 轮报告', markMeta1],
    ['第 1 轮文档', markDoc1],
  ]) {
    assert.equal(
      countIn(newContextBlock, mark),
      0,
      `最新上下文块不应保留${label}（滚动丢弃历史）`,
    );
  }
  const snap = service.snapshot();
  assert.equal(snap.round, 2, '两个真实回合后滚动轮次应为 2');
  assert.equal(snap.lastMetaReport, `会诊报告 ${markMeta2}`);
  assert.match((second.events || []).map(eventText).join('\n'), /第二轮结论/, '真实会话事件应记录第二轮回复');
}