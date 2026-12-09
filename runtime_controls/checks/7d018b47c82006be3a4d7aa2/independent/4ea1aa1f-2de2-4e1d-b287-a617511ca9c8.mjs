// LOCKED: false
/**
 * 独立验收：LPT 文献记忆层（contextMemory 扩展）。
 *
 * 论文依据：LPT 用策展文献库（fingerprint + 768 维向量 + 互作图）为 LLM 阶段提供可溯源的
 * 定量证据，并把检索命中作为该阶段的上下文。本 Entry 只实现确定性部分：文献记忆库、
 * 语义检索、互作图查询、fingerprint 校验-纠错轮次控制，以及通过 systemPrompt 注入的
 * 动态上下文；不调用模型，也不替换原生 Agent。
 *
 * 运行时检查通过 ctx.reflect.get('lptMemoryService') 取已安装插件的真实服务，改变输入并
 * 观察状态/提示输出变化；纯函数（priorityScore 等）由安装自测负责，不在此重复。
 * 集成检查在另一个全新真实 Profile 中，用 runTask 的确定性模型响应驱动两个真实 Agent
 * 回合：空记忆回合与写入记忆+检索后的回合，核对模型实际收到的上下文发生了对应变化。
 */

const DIM = 768;

function unit(index) {
  const v = new Array(DIM).fill(0);
  v[index % DIM] = 1;
  return v;
}

function fingerprint(doi, {title, hook, pairs, pdbIds} = {}) {
  return {
    doi,
    title: title || `Paper ${doi}`,
    keyFindings: [{finding: `Finding for ${doi}`, evidence: ['SPR']}],
    proteinPairs: pairs || [],
    pdbIds: pdbIds || ['3N7S'],
    contextHook: hook || `Context hook for ${doi}`,
  };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 只读取一个请求 messages[].content 内的文本块，不递归收集整个对象。 */
function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map((message) => contentText(message && message.content)).join('\n');
}

function countOf(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

/** 真实宿主行为：状态变化驱动服务输出与提示组装；含反例和边界。 */
export async function runtimeCheck(ctx, assert, {role} = {}) {
  assert.equal(role, 'contextMemory', '本 Entry 的 harness role 必须是 contextMemory');

  const service = ctx.reflect.get('lptMemoryService');
  assert.ok(service && typeof service === 'object', '真实 Profile 必须注册 lptMemoryService');
  for (const method of ['addFingerprint', 'curate', 'search', 'getFingerprint', 'getInteractionFor', 'findQuantitativeEvidence', 'shortestInteractionPath', 'stats']) {
    assert.equal(typeof service[method], 'function', `lptMemoryService.${method} 必须是可调用的真实服务方法`);
  }

  const initial = service.stats();
  assert.ok(Number.isInteger(initial.entries) && initial.entries >= 0, 'stats.entries 必须是非负整数');
  assert.ok(Number.isInteger(initial.edges) && initial.edges >= 0, 'stats.edges 必须是非负整数');

  // ---- 反例：非法 fingerprint 被结构化拒绝，且不改变记忆库状态 ----
  const badShape = service.addFingerprint({doi: '', title: '', keyFindings: [], proteinPairs: [], contextHook: '', pdbIds: ['bad']}, unit(0));
  assert.equal(badShape.ok, false, '非法 fingerprint 必须被拒绝');
  assert.ok(Array.isArray(badShape.errors) && badShape.errors.length >= 3, '拒绝必须返回结构化错误列表');
  assert.ok(badShape.errors.every((e) => e && typeof e.path === 'string' && typeof e.message === 'string'), '错误项必须含 path 与 message');
  assert.ok(badShape.errors.some((e) => e.path === 'doi'), '空 doi 必须报 doi 错误');
  assert.ok(badShape.errors.some((e) => e.path === 'pdbIds[0]'), '非法 PDB 号必须按路径报错');
  assert.equal(service.stats().entries, initial.entries, '被拒绝的 fingerprint 不得写入记忆库');

  const badAffinity = service.addFingerprint(fingerprint('10.5555/lpt.runtime.bad', {
    pairs: [{a: 'X', b: 'Y', affinities: [{kind: 'IC50', value: -1, unit: 'nM'}]}],
  }), unit(0));
  assert.equal(badAffinity.ok, false, '非法亲和数据必须被拒绝');
  assert.ok(badAffinity.errors.some((e) => e.path.endsWith('.kind')), '错误 kind 必须报路径');
  assert.ok(badAffinity.errors.some((e) => e.path.endsWith('.value')), '非正亲和张量必须报路径');
  assert.equal(service.addFingerprint(null, unit(0)).ok, false, 'null fingerprint 必须被拒绝');

  // ---- 反例：向量维度和数值边界，拒绝后状态不变 ----
  assert.throws(() => service.addFingerprint(fingerprint('10.5555/lpt.runtime.dim'), new Array(DIM - 1).fill(1)), RangeError, '767 维向量必须被拒绝');
  assert.throws(() => service.addFingerprint(fingerprint('10.5555/lpt.runtime.zero'), new Array(DIM).fill(0)), RangeError, '零向量不可归一化，必须被拒绝');
  const nonFinite = new Array(DIM).fill(1);
  nonFinite[5] = Number.NaN;
  assert.throws(() => service.addFingerprint(fingerprint('10.5555/lpt.runtime.nan'), nonFinite), TypeError, '非有限分量必须被拒绝');
  assert.equal(service.stats().entries, initial.entries, '被拒绝的向量不得写入记忆库');

  // ---- 索引：写入三条文献；互作图按文献对聚合 ----
  const DOI_A = '10.5555/lpt.runtime.a';
  const DOI_B = '10.5555/lpt.runtime.b';
  const DOI_C = '10.5555/lpt.runtime.c';
  const HOOK_A = 'CALCRL 与 RAMP1 形成异二聚体，SPR 测得 72 nM Kd。';
  const entriesBeforeAdd = service.stats().entries;
  const edgesBeforeAdd = service.stats().edges;

  const addedA = service.addFingerprint(fingerprint(DOI_A, {
    title: 'Runtime paper A',
    hook: HOOK_A,
    pairs: [{a: 'CALCRL', b: 'RAMP1', affinities: [{kind: 'Kd', value: 72, unit: 'nM'}]}],
    pdbIds: ['3N7S'],
  }), unit(1));
  const addedB = service.addFingerprint(fingerprint(DOI_B, {
    title: 'Runtime paper B',
    hook: 'RAMP1 与 CALCRL 的 Ki 为 3.2 nM，并报告 RAMP1 与 PD1 结合。',
    pairs: [
      {a: 'RAMP1', b: 'CALCRL', affinities: [{kind: 'Ki', value: 3.2, unit: 'nM'}]},
      {a: 'RAMP1', b: 'PD1', affinities: [{kind: 'Kd', value: 5, unit: 'uM'}]},
    ],
  }), unit(2));
  const addedC = service.addFingerprint(fingerprint(DOI_C, {
    title: 'Runtime paper C',
    hook: 'PD1 与 PDL1 结合的 Kd 为 5 uM。',
    pairs: [{a: 'PD1', b: 'PDL1', affinities: [{kind: 'Kd', value: 5, unit: 'uM'}]}],
  }), unit(3));
  assert.equal(addedA.ok, true, '合法 fingerprint A 必须写入');
  assert.equal(addedB.ok, true, '合法 fingerprint B 必须写入');
  assert.equal(addedC.ok, true, '合法 fingerprint C 必须写入');

  const afterAdd = service.stats();
  assert.equal(afterAdd.entries, entriesBeforeAdd + 3, '条目数必须按成功写入数增长 3');
  assert.equal(afterAdd.edges, edgesBeforeAdd + 3, '互作边数必须按新增互作对增长 3');

  const stored = service.getFingerprint(DOI_A);
  assert.ok(stored && stored.doi === DOI_A && stored.contextHook === HOOK_A, 'getFingerprint 必须返回写入的完整 fingerprint');
  assert.equal(service.getFingerprint('10.5555/lpt.runtime.missing'), null, '不存在的 DOI 必须返回 null（反例）');

  // ---- 互作图查询：聚合提及次数/DOI/Kd/Ki，BFS 最短路及深度边界 ----
  const partnersOfCalcrl = service.getInteractionFor('CALCRL');
  const ramp1Edge = partnersOfCalcrl.find((p) => p.partner === 'RAMP1');
  assert.ok(ramp1Edge, 'CALCRL 必须能查到 RAMP1 互作');
  assert.equal(ramp1Edge.mentionCount, 2, '两篇文献提及 CALCRL–RAMP1，mentionCount 必须为 2');
  assert.deepEqual([...ramp1Edge.dois].sort(), [DOI_A, DOI_B].sort(), '聚合 DOI 必须覆盖两篇文献');

  const quantitative = service.findQuantitativeEvidence('RAMP1', 'CALCRL');
  assert.equal(quantitative.length, 2, 'CALCRL–RAMP1 必须返回两条定量证据');
  assert.ok(quantitative.some((q) => q.kind === 'Kd' && q.value === 72 && q.unit === 'nM' && q.doi === DOI_A), '必须保留 Kd 72 nM 及来源 DOI');
  assert.ok(quantitative.some((q) => q.kind === 'Ki' && q.value === 3.2 && q.unit === 'nM' && q.doi === DOI_B), '必须保留 Ki 3.2 nM 及来源 DOI');

  const path = service.shortestInteractionPath('CALCRL', 'PDL1');
  assert.ok(path && Array.isArray(path.nodes) && path.nodes.length === 4, 'CALCRL 到 PDL1 必须是 3 跳路径');
  assert.deepEqual(path.nodes, ['CALCRL', 'RAMP1', 'PD1', 'PDL1'], 'BFS 必须返回实际最短节点序列');
  assert.equal(path.edges.length, 3, '路径边数必须等于节点数减一');
  assert.equal(path.edges[0].mentionCount, 2, '首条边必须带聚合提及次数 2');
  assert.equal(path.edges[1].mentionCount, 1, 'RAMP1–PD1 边提及次数必须为 1');
  assert.equal(service.shortestInteractionPath('CALCRL', 'PDL1', {maxDepth: 2}), null, '深度 2 不足 3 跳，必须返回 null（边界）');
  assert.equal(service.shortestInteractionPath('CALCRL', 'UNKNOWN_PROTEIN'), null, '不可达目标必须返回 null（反例）');
  assert.equal(service.getInteractionFor('UNKNOWN_PROTEIN').length, 0, '未知蛋白必须返回空列表（反例）');

  // ---- 语义检索：查询向量决定排序与 top-k ----
  const hitsA = service.search(unit(1), {topK: 1});
  assert.equal(hitsA.length, 1, 'topK=1 必须只返回一条');
  assert.equal(hitsA[0].doi, DOI_A, '查询向量 A 必须命中文献 A');
  assert.ok(hitsA[0].score > 0.999, '同向向量余弦相似度必须接近 1');
  assert.equal(hitsA[0].contextHook, HOOK_A, '检索结果必须携带 fingerprint 的 contextHook');

  const hitsC = service.search(unit(3), {topK: 1});
  assert.equal(hitsC[0].doi, DOI_C, '改变查询向量必须改变首条命中（输入→输出变化）');
  assert.ok(service.search(unit(1)).length >= 3, '默认 top-k 必须覆盖已写入的三条记忆');

  // ---- 动态提示：条目摘要与最近检索命中进入真实 assemble 结果 ----
  const assembledBefore = await ctx.systemPrompt.assemble({});
  const knowledgeBefore = assembledBefore.sections.find((s) => typeof s.text === 'string' && s.text.includes('External literature memory'));
  assert.ok(knowledgeBefore, '真实系统提示必须包含文献记忆段落');
  assert.ok(knowledgeBefore.name.startsWith('lptMemory'), 'prompt section 名必须带 lptMemory 前缀');
  assert.ok(knowledgeBefore.text.includes(`${entriesBeforeAdd + 3} curated fingerprints`), '段落必须渲染当前条目数');
  assert.ok(knowledgeBefore.text.includes(`${edgesBeforeAdd + 3} protein interaction edges`), '段落必须渲染当前互作边数');

  const retrievalBefore = assembledBefore.contexts.filter((c) => c.name.startsWith('lptMemory'));
  assert.ok(retrievalBefore.length >= 1, '必须注册带 lptMemory 前缀的动态 context');
  assert.equal(retrievalBefore.map((c) => c.text).join(''), '', '尚未检索时动态 context 必须为空字符串');

  const assembledAfter = await ctx.systemPrompt.assemble({});
  const knowledgeAfter = assembledAfter.sections.find((s) => s.name === knowledgeBefore.name);
  assert.ok(knowledgeAfter, '检索后仍必须存在文献记忆段落');
  assert.ok(knowledgeAfter.text.includes(DOI_A), '最近检索命中 DOI 必须进入系统提示');
  assert.ok(knowledgeAfter.text.includes('Runtime paper A'), '最近检索命中标题必须进入系统提示');
  assert.ok(!knowledgeAfter.text.includes('No retrieval has been performed'), '检索后不得再声称未检索');

  const retrievalText = assembledAfter.contexts
    .filter((c) => c.name.startsWith('lptMemory'))
    .map((c) => c.text)
    .join('\n\n');
  assert.ok(retrievalText.includes(HOOK_A), 'contextHook 必须进入动态 context');
  assert.equal(countOf(retrievalText, HOOK_A), 1, '同一次组装中 contextHook 不得重复注入');
  const retrievalSection = assembledAfter.contexts
    .filter((c) => c.name.startsWith('lptMemory') && c.text.includes(HOOK_A));
  assert.ok(retrievalSection.length >= 1, '承载检索命中的 context 必须带 lptMemory 前缀');
  assert.ok(assembledAfter.contexts.every((c) => typeof c.text === 'string'), '所有 context 文本必须是字符串而非 undefined');

  // ---- 校验-纠错循环：错误回灌、单轮修复成功、超轮终止 ----
  let repairCalls = 0;
  let fedBack = null;
  const repaired = await service.curate({doi: '', title: 'Broken'}, async (_current, errors) => {
    repairCalls += 1;
    fedBack = errors;
    return fingerprint('10.5555/lpt.runtime.repaired', {title: 'Repaired paper'});
  });
  assert.equal(repaired.ok, true, '一次修复应使 fingerprint 通过校验');
  assert.equal(repaired.rounds, 1, '单轮修复成功后轮次必须为 1');
  assert.equal(repairCalls, 1, '修复回调必须恰好被调用一次');
  assert.ok(Array.isArray(fedBack) && fedBack.some((e) => e.path === 'doi'), '结构化错误必须回灌给修复回调');

  let stuckCalls = 0;
  const stuck = await service.curate({doi: '', title: ''}, async (current) => {
    stuckCalls += 1;
    return current;
  });
  assert.equal(stuck.ok, false, '修复始终无效时必须判定失败');
  assert.ok(Array.isArray(stuck.errors) && stuck.errors.length > 0, '放弃时必须返回最后一轮错误');
  assert.ok(stuckCalls >= 1, '必须在轮次预算内实际尝试修复');
  assert.equal(stuck.rounds, stuckCalls, '轮次必须与修复尝试次数一致，即轮次预算被严格执行');
  assert.equal(service.stats().curationRounds, stuck.rounds, 'stats.curationRounds 必须反映最近一次循环的轮次');
  await assert.rejects(() => service.curate(fingerprint('10.5555/lpt.runtime.ok'), null), TypeError, '非函数修复回调必须被拒绝');
}

/** 集成：两个真实 Agent 回合，记忆状态变化必须改变模型实际收到的上下文。 */
export async function integrationCheck(ctx, assert, {role, runTask} = {}) {
  assert.equal(role, 'contextMemory', '本 Entry 的 harness role 必须是 contextMemory');
  const service = ctx.reflect.get('lptMemoryService');
  assert.ok(service && typeof service.addFingerprint === 'function', '全新 Profile 必须注册可用的 lptMemoryService');

  const DOI_A = '10.5555/lpt.integration.a';
  const DOI_B = '10.5555/lpt.integration.b';
  const TITLE_A = 'Integration memory paper A';
  const HOOK_A = 'CALCRL–RAMP1 界面由 RAMP1 色氨酸锚定，SPR 测得 72 nM Kd。';

  // 阶段 1：空记忆 —— 真实服务组装 + 真实 Agent 回合，提示中不得出现尚未写入的记忆。
  const assembledEmpty = await ctx.systemPrompt.assemble({});
  const emptySection = assembledEmpty.sections.find((s) => typeof s.text === 'string' && s.text.includes('External literature memory'));
  assert.ok(emptySection, '空记忆时也必须存在文献记忆段落（本轮空库只是还没有写入）');
  assert.ok(emptySection.name.startsWith('lptMemory'), 'systemPrompt.section 名必须带 lptMemory 前缀');
  assert.ok(emptySection.text.includes('No retrieval has been performed'), '尚未检索时段落必须明确说明没有检索命中');

  const first = await runTask({
    prompt: '当前会话有哪些外部文献记忆可用？',
    responses: ['当前没有可用的文献检索命中。'],
  });
  assert.ok(first.requests.length > 0, '空记忆回合必须真实请求模型');
  const firstBody = requestText(first.requests[first.requests.length - 1]);
  assert.ok(firstBody.includes('External literature memory'), '空记忆回合的模型请求必须带文献记忆段落');
  assert.ok(firstBody.includes('No retrieval has been performed'), '空记忆回合必须把「未检索」状态暴露给模型');
  assert.ok(!firstBody.includes(DOI_A), '尚未写入的记忆不得静态出现在模型请求中（动态注入反例）');

  // 阶段 2：写入记忆、检索、查图、驱动一轮纠错，再跑真实回合。
  const beforeEntries = service.stats().entries;
  const second = await runTask({
    prompt: '请依据文献记忆回答：CALCRL 与 RAMP1 有哪些定量结合证据？',
    responses: ['记忆库给出 CALCRL–RAMP1 的 Kd 72 nM（SPR）。'],
    before: async () => {
      const addedA = service.addFingerprint(fingerprint(DOI_A, {
        title: TITLE_A,
        hook: HOOK_A,
        pairs: [{a: 'CALCRL', b: 'RAMP1', affinities: [{kind: 'Kd', value: 72, unit: 'nM'}]}],
        pdbIds: ['3N7S'],
      }), unit(10));
      const addedB = service.addFingerprint(fingerprint(DOI_B, {
        title: 'Integration memory paper B',
        hook: 'RAMP1 与 CALCRL 的 Ki 为 3.2 nM；RAMP1 与 PD1 结合。',
        pairs: [
          {a: 'RAMP1', b: 'CALCRL', affinities: [{kind: 'Ki', value: 3.2, unit: 'nM'}]},
          {a: 'RAMP1', b: 'PD1', affinities: [{kind: 'Kd', value: 5, unit: 'uM'}]},
        ],
      }), unit(11));
      assert.equal(addedA.ok, true, '集成阶段写入 fingerprint A 必须成功');
      assert.equal(addedB.ok, true, '集成阶段写入 fingerprint B 必须成功');
      assert.equal(service.stats().entries, beforeEntries + 2, '写库后条目数必须精确增加 2');

      const hits = service.search(unit(10), {topK: 1});
      assert.equal(hits.length, 1, '检索 topK=1 必须只返回一条');
      assert.equal(hits[0].doi, DOI_A, '检索必须命中刚写入并查询的文献');
      assert.ok(hits[0].score > 0.999, '同向向量必须得到接近 1 的余弦相似度');

      const partners = service.getInteractionFor('CALCRL');
      assert.ok(partners.some((p) => p.partner === 'RAMP1' && p.mentionCount === 2), '互作图必须聚合两篇文献对 CALCRL–RAMP1 的提及');
      assert.equal(service.findQuantitativeEvidence('RAMP1', 'CALCRL').length, 2, '定量证据必须聚合 Kd 与 Ki 两条');
      const path = service.shortestInteractionPath('CALCRL', 'PD1');
      assert.ok(path && path.nodes.length === 3 && path.nodes[1] === 'RAMP1', 'BFS 必须经 RAMP1 连接 CALCRL 与 PD1');

      let repairCalls = 0;
      const repaired = await service.curate({doi: '', title: ''}, async (_current, errors) => {
        repairCalls += 1;
        assert.ok(Array.isArray(errors) && errors.some((e) => e.path === 'doi'), '纠错回调必须收到结构化 doi 错误');
        return fingerprint('10.5555/lpt.integration.repaired', {title: 'Integration repaired paper'});
      });
      assert.equal(repaired.ok, true, '集成阶段的单轮纠错必须成功');
      assert.equal(repaired.rounds, 1, '集成阶段纠错轮次必须为 1');
      assert.equal(repairCalls, 1, '集成阶段修复回调必须被调用一次');
    },
    after: async (_agent, {requests, events}) => {
      const body = requestText(requests[requests.length - 1]);
      assert.ok(body.includes('External literature memory'), '写入记忆后的回合仍必须带文献记忆段落');
      assert.ok(!body.includes('No retrieval has been performed'), '检索后不得再向模型声明未检索');
      assert.ok(body.includes(DOI_A), '刚检索的 DOI 必须出现在模型请求正文中');
      assert.ok(body.includes(TITLE_A), '刚检索的标题必须出现在模型请求正文中');
      assert.ok(body.includes(HOOK_A), 'contextHook 必须进入模型请求正文');
      assert.equal(countOf(body, HOOK_A), 1, '单个请求正文中 contextHook 必须只出现一次');
      assert.ok(body.includes(`${service.stats().entries} curated fingerprints`), '段落中的条目数必须与真实服务状态一致');
      assert.ok(service.stats().entries >= beforeEntries + 2, '任务结束后记忆库必须保留写入的条目');

      const contextEvents = events.filter((e) => e && e.type === 'user/message' && e.data && e.data.source && e.data.source.kind === 'runtime-context');
      assert.ok(contextEvents.length >= 1, '真实 Agent 回合必须产生 runtime-context 快照事件');
      const admitted = contextEvents.map((e) => contentText(e.data.content)).join('\n');
      assert.ok(admitted.includes(HOOK_A), 'runtime-context 事件必须持久化检索命中的 contextHook');
    },
  });
  assert.ok(second.requests.length > 0, '写入记忆后的回合必须真实请求模型');
}