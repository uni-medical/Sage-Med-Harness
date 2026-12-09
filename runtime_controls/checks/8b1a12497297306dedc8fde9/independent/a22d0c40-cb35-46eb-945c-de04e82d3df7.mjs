// LOCKED: false
/**
 * Independent acceptance checks for the BioLab hierarchical memory mechanism.
 *
 * These checks use only the real installed DSH host surface: the registered
 * system-prompt section and the memory service published by the plugin. They
 * do not import the entry source or its self-tests, and they use no fake ctx.
 *
 * Paper basis (BioLab, Memory Agent): STM is a fixed-length FIFO rolling window
 * whose records are timestamped and annotated with source agent/artifact type and
 * summarised into salient facts and decisions; LTM has a user-profile KV store and
 * a factual store with top-k similarity retrieval; consolidation classifies a
 * candidate as ADD/UPDATE/DELETE/NOOP and writes an audit record with pre/post
 * states and a rationale; user feedback becomes factual entries and adjusts
 * retrieval weight and tool confidence. The declared DSH integration is the
 * contextMemory mechanism: the current STM summary, LTM profile, top-k facts and
 * feedback-derived weights must appear in the real assembled prompt.
 */

const SECTION_NAME = 'biolabMemory.state';
const SERVICE_NAME = 'biolabMemoryService';
const EPS = 1e-9;

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      typeof block.text === 'string' &&
      (block.type === 'text' || block.type === undefined)
    ) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** Only messages[].content text blocks are model-visible text; never recurse the whole object. */
function messagesText(messages) {
  const parts = [];
  for (const message of messages || []) parts.push(blocksText(message && message.content));
  return parts.filter((part) => part !== '').join('\n\n');
}

/** assistant/message keeps its body under data.message.content, unlike user/message. */
function assistantText(events) {
  const parts = [];
  for (const event of events || []) {
    if (!event || event.type !== 'assistant/message') continue;
    const message = event.data && event.data.message;
    if (message) parts.push(blocksText(message.content));
  }
  return parts.filter((part) => part !== '').join('\n');
}

function countOccurrences(text, needle) {
  if (!text || !needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

async function memorySectionText(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, '需要真实的 systemPrompt 服务');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble 必须返回 sections');
  const sections = assembled.sections.filter((section) => section && section.name === SECTION_NAME);
  assert.equal(sections.length, 1, `记忆段落 ${SECTION_NAME} 必须恰好注册一次`);
  assert.equal(typeof sections[0].text, 'string', '记忆段落 text 必须是字符串');
  return sections[0].text;
}

function memoryService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实的 ctx.reflect');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `插件必须在真实宿主提供 ${SERVICE_NAME}`);
  assert.equal(typeof service.record, 'function', '服务必须提供 record');
  assert.equal(typeof service.consolidate, 'function', '服务必须提供 consolidate');
  assert.equal(typeof service.feedback, 'function', '服务必须提供 feedback');
  assert.equal(typeof service.setProfile, 'function', '服务必须提供 setProfile');
  assert.ok(service.stm && typeof service.stm.snapshot === 'function', '服务必须暴露真实 STM 实例');
  assert.ok(service.ltm && typeof service.ltm.retrieve === 'function', '服务必须暴露真实 LTM 实例');
  return service;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', '本 Entry 必须按 contextMemory 角色检查');
  const service = memoryService(ctx, assert);
  const stm = service.stm;
  const ltm = service.ltm;

  // The registered section must be present before any mutation.
  const baselineText = await memorySectionText(ctx, assert);
  assert.ok(baselineText.includes('Hierarchical agent memory'), '提示必须包含层次化记忆段落');

  // ---- STM: annotated records, summary of salient facts and decisions ----
  const planContent = 'runtimeSTMplan01 macrophage target screen';
  const decisionContent = 'runtimeSTMdecision01 accept screen';
  service.record({ sourceAgent: 'planner', artifactType: 'plan', content: planContent });
  service.record({ sourceAgent: 'critic', artifactType: 'decision', content: decisionContent });
  const snapshot = stm.snapshot();
  assert.equal(stm.size(), snapshot.length, 'STM size 必须与快照条数一致');
  const newest = snapshot[snapshot.length - 1];
  assert.ok(newest && typeof newest.timestamp === 'number', 'STM 记录必须带数值时间戳');
  assert.equal(newest.sourceAgent, 'critic', 'STM 记录必须保留来源 Agent');
  assert.equal(newest.artifactType, 'decision', 'STM 记录必须保留产物类型');

  const summary = service.summarize();
  assert.equal(summary.recordCount, snapshot.length, '摘要条数必须等于缓冲条数');
  assert.ok(summary.agents.includes('planner') && summary.agents.includes('critic'), '摘要必须列出参与的 Agent');
  assert.ok(summary.decisions.includes(decisionContent), '摘要必须输出决策');
  assert.ok(summary.facts.some((fact) => fact.content === planContent), '摘要必须输出显著事实');
  assert.throws(() => service.record({ sourceAgent: '', artifactType: 'plan', content: 'x' }), TypeError, '空来源 Agent 必须被拒绝');

  // ---- STM: fixed capacity FIFO eviction, observable in the real prompt ----
  const capacity = stm.capacity;
  assert.ok(Number.isInteger(capacity) && capacity > 0, 'STM 必须声明固定正容量');
  const cleared = stm.clear();
  assert.ok(cleared >= 2, '先前的两条记录必须可观测');
  const evictedBefore = stm.evicted;
  for (let i = 1; i <= capacity + 1; i += 1) {
    service.record({
      sourceAgent: 'planner',
      artifactType: `fifo-slot-${i}`,
      content: `fifo-marker-${i}-end rolling window`,
    });
  }
  assert.equal(stm.size(), capacity, 'STM 长度必须被固定容量限制');
  assert.equal(stm.evicted, evictedBefore + 1, '容量溢出一次必须淘汰最旧一条记录');
  const fifoText = await memorySectionText(ctx, assert);
  assert.ok(fifoText.includes(`STM records: ${capacity}`), '提示必须反映真实缓冲长度');
  assert.ok(fifoText.includes(`(evicted ${evictedBefore + 1})`), '提示必须反映真实淘汰计数');
  assert.ok(fifoText.includes(`fifo-marker-${capacity + 1}-end`), '提示必须包含最新记录');
  assert.ok(!fifoText.includes('fifo-marker-1-end'), '提示必须不再包含被 FIFO 淘汰的最旧记录');
  assert.equal(countOccurrences(fifoText, `fifo-marker-${capacity + 1}-end`), 1, '最新记录在单个提示中只能出现一次');

  // ---- LTM: user-profile KV store keyed by the configured user id ----
  const profileValue = 'runtime-project-24';
  service.setProfile('project', profileValue);
  assert.equal(service.getProfile('project'), profileValue, '画像必须按用户 id 读取回相同值');
  assert.equal(service.getProfile('missing-key'), undefined, '缺失画像键必须返回 undefined');
  assert.throws(() => service.setProfile('', 'value'), TypeError, '空画像键必须被拒绝');

  // ---- LTM: factual store + top-k retrieval + ADD/UPDATE/DELETE/NOOP audit ----
  const factContent = 'memory runtime fact qzxmem01 calibration';
  const addRecord = service.consolidate({ content: factContent });
  assert.equal(addRecord.operation, 'ADD', '新事实必须记录为 ADD');
  assert.equal(addRecord.pre, null, 'ADD 的前状态必须为空');
  assert.ok(addRecord.post && addRecord.post.content === factContent, 'ADD 的后状态必须是新事实');

  const injected = await memorySectionText(ctx, assert);
  assert.ok(injected.includes(`project: ${profileValue}`), 'LTM 画像必须进入真实提示组装');
  assert.ok(injected.includes(factContent), 'LTM 检索事实必须进入真实提示组装');

  const updateThreshold = ltm.updateThreshold;
  const deleteThreshold = ltm.deleteThreshold;
  assert.ok(deleteThreshold >= updateThreshold, '删除阈值必须不低于更新阈值');
  let shape = null;
  for (let n = 2; n <= 12 && !shape; n += 1) {
    for (let k = 1; k <= 30; k += 1) {
      const score = n / (n + k);
      if (score >= updateThreshold && score < deleteThreshold) {
        shape = { n, k };
        break;
      }
    }
  }
  assert.ok(shape, '按已配置阈值必须存在能触发 UPDATE 的候选形状');
  const baseTokens = [];
  for (let i = 0; i < shape.n; i += 1) baseTokens.push(`qzxbase${i}`);
  const baseContent = baseTokens.join(' ');
  assert.equal(service.consolidate({ content: baseContent }).operation, 'ADD', '基准事实必须先 ADD');
  const extraTokens = [];
  for (let i = 0; i < shape.k; i += 1) extraTokens.push(`qzxextra${i}`);
  const updateContent = [baseContent, ...extraTokens].join(' ');
  const updateRecord = service.consolidate({ content: updateContent });
  assert.equal(updateRecord.operation, 'UPDATE', '阈值区间内的近邻必须触发 UPDATE');
  assert.ok(updateRecord.pre && updateRecord.pre.content === baseContent, 'UPDATE 前状态必须是旧事实');
  assert.ok(updateRecord.post && updateRecord.post.content === updateContent, 'UPDATE 后状态必须是新内容');
  assert.equal(updateRecord.post.revisions, 1, 'UPDATE 必须递增修订号');
  assert.ok(updateRecord.neighbours.length > 0, 'UPDATE 必须记录近邻');
  const updateScore = updateRecord.neighbours[0].score;
  assert.ok(updateScore >= updateThreshold && updateScore < deleteThreshold, 'UPDATE 分数必须落在阈值区间内');

  const deleteRecord = service.consolidate({ content: updateContent });
  assert.equal(deleteRecord.operation, 'DELETE', '完全重复候选必须触发 DELETE');
  assert.ok(deleteRecord.pre && deleteRecord.pre.id === updateRecord.post.id, 'DELETE 前状态必须是该事实');
  assert.equal(deleteRecord.post, null, 'DELETE 后状态必须为空');
  assert.ok(!ltm.facts.some((fact) => fact.id === deleteRecord.pre.id), 'DELETE 必须移除该事实');

  const keeperContent = 'qzzkeeper keeperalpha keeperbeta keepergamma';
  assert.equal(service.consolidate({ content: keeperContent }).operation, 'ADD', '保留事实必须先 ADD');
  const factsBeforeNoop = ltm.facts.length;
  const noopTokens = ['qzzkeeper'];
  for (let i = 0; i < 12; i += 1) noopTokens.push(`qzzfar${i}`);
  const noopRecord = service.consolidate({ content: noopTokens.join(' ') });
  assert.equal(noopRecord.operation, 'NOOP', '低于更新阈值的近邻必须触发 NOOP');
  assert.equal(noopRecord.pre, null);
  assert.equal(noopRecord.post, null);
  assert.equal(ltm.facts.length, factsBeforeNoop, 'NOOP 不得改变事实存储');

  const audit = service.auditLog();
  for (const operation of ['ADD', 'UPDATE', 'DELETE', 'NOOP']) {
    assert.ok(audit.some((record) => record.operation === operation), `审计必须包含 ${operation}`);
  }
  for (const record of audit) {
    assert.equal(typeof record.id, 'string', '审计记录必须有 id');
    assert.equal(typeof record.timestamp, 'number', '审计记录必须有时间戳');
    assert.ok(typeof record.rationale === 'string' && record.rationale.length > 0, '审计记录必须有理由');
    assert.ok(Array.isArray(record.neighbours), '审计记录必须保存近邻');
  }
  const auditUpdate = audit.find((record) => record.operation === 'UPDATE');
  assert.ok(auditUpdate.pre && auditUpdate.post, 'UPDATE 审计必须包含前后状态');
  const auditDelete = audit.find((record) => record.operation === 'DELETE');
  assert.ok(auditDelete.pre && auditDelete.post === null, 'DELETE 审计必须包含前状态且后状态为空');

  service.consolidate({ content: 'qzy qzyone' });
  service.consolidate({ content: 'qzy qzytwo qzythree' });
  service.consolidate({ content: 'qzy qzyfour qzyfive qzysix' });
  const top2 = service.retrieve('qzy', 2);
  assert.equal(top2.length, 2, 'top-k 查询必须限制返回条数');
  assert.ok(top2[0].score >= top2[1].score, '检索结果必须按相似度降序');
  assert.ok(top2[0].content.includes('qzyone'), '与查询重叠最多的事实必须排首位');
  const recalled = service.retrieve('qzy', 10);
  assert.equal(recalled.length, 3, '三条相关事实必须全部召回');
  assert.equal(new Set(recalled.map((fact) => fact.id)).size, 3, '检索不得重复返回同一事实');

  // ---- Feedback: factual entry + retrieval weight + tool confidence ----
  assert.ok(Math.abs(ltm.getRetrievalWeight() - 1) < EPS, '初始检索权重应为 1');
  const auditBeforeFeedback = service.auditLog().length;
  service.feedback({ kind: 'retrieval', target: 'doc-search', score: 1 });
  assert.ok(Math.abs(ltm.getRetrievalWeight() - 1.1) < EPS, '检索反馈必须提高检索权重');
  assert.equal(service.auditLog().length, auditBeforeFeedback + 1, '反馈必须写入一条审计事实');
  const scaledTop = service.retrieve('qzy', 1)[0];
  assert.ok(Math.abs(scaledTop.score - 0.55) < EPS, '检索权重必须真实作用于相似度分数');

  const toolName = 'runtimeToolAlpha';
  assert.equal(ltm.getToolConfidence(toolName), 0.5, '未反馈工具必须使用默认置信度');
  service.feedback({ kind: 'tool', target: toolName, score: 1 });
  assert.ok(Math.abs(ltm.getToolConfidence(toolName) - 0.65) < EPS, '工具反馈必须提高工具置信度');
  service.feedback({ kind: 'tool', target: toolName, score: 0 });
  assert.ok(Math.abs(ltm.getToolConfidence(toolName) - 0.455) < EPS, '低分反馈必须降低工具置信度');
  const feedbackFact = service.retrieve(toolName, 1)[0];
  assert.ok(feedbackFact && feedbackFact.content.includes(toolName), '反馈必须作为事实条目写入并可检索');

  const finalText = await memorySectionText(ctx, assert);
  assert.ok(finalText.includes('Retrieval weight: 1.100'), '更新后的检索权重必须进入真实提示');
  assert.ok(finalText.includes(`${toolName}: 0.455`), '工具置信度必须进入真实提示');
  assert.ok(finalText.includes(factContent), 'LTM 事实必须持续出现在真实提示中');

  // ---- Negative / boundary inputs ----
  assert.throws(() => service.record({ sourceAgent: 'planner', artifactType: 'plan', content: '' }), TypeError);
  assert.throws(() => service.consolidate({ content: '   ' }), TypeError);
  assert.throws(() => service.feedback({ kind: 'bogus', target: 'x', score: 0.5 }), TypeError);
  assert.throws(() => service.feedback({ kind: 'tool', target: 'x', score: 2 }), TypeError);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', '本 Entry 必须按 contextMemory 角色检查');
  const service = memoryService(ctx, assert);

  const phaseOnePrompt = 'Use the current hierarchical memory state to plan the next step.';
  const phaseOneResponse = 'Memory state acknowledged.';
  const profileValue = 'turn1-project-77';

  const first = await runTask({
    prompt: phaseOnePrompt,
    responses: [phaseOneResponse],
    before: async () => {
      service.record({
        sourceAgent: 'planner',
        artifactType: 'plan-turn1',
        content: 'turn1stm plan marker ALPHA77 macrophage screen',
      });
      service.record({
        sourceAgent: 'critic',
        artifactType: 'decision-turn1',
        content: 'turn1decision ACCEPT77 continue',
      });
      service.setProfile('project', profileValue);
      service.consolidate({ content: 'memory turn1 fact BETA77 antibody target' });
      service.feedback({ kind: 'retrieval', target: 'turn1-retrieval', score: 1 });
    },
  });

  assert.ok(first && Array.isArray(first.requests) && first.requests.length >= 1, '真实 Agent 回合必须产生模型请求');
  const firstRequestText = messagesText(first.requests[0].messages);
  assert.ok(firstRequestText.includes('turn1stm plan marker ALPHA77 macrophage screen'), 'STM 记录必须进入任务真实提示');
  assert.ok(firstRequestText.includes('turn1decision ACCEPT77 continue'), 'STM 决策必须进入任务真实提示');
  assert.ok(firstRequestText.includes(`project: ${profileValue}`), 'LTM 画像必须进入任务真实提示');
  assert.ok(firstRequestText.includes('memory turn1 fact BETA77 antibody target'), 'top-k 事实必须进入任务真实提示');
  assert.ok(firstRequestText.includes('Retrieval weight: 1.100'), '反馈调整的检索权重必须进入任务真实提示');
  assert.equal(countOccurrences(firstRequestText, 'ALPHA77'), 1, '同一请求内不得重复注入同一 STM 记录');
  assert.ok(Array.isArray(first.events), 'runTask 必须返回会话事件');
  assert.ok(assistantText(first.events).includes(phaseOneResponse), '确定性模型响应必须出现在真实 assistant/message 事件中');

  let phaseTwo = null;
  const second = await runTask({
    prompt: 'Continue with the updated memory state.',
    responses: ['Continuing with the updated memory state.'],
    before: async () => {
      const capacity = service.stm.capacity;
      assert.ok(Number.isInteger(capacity) && capacity > 0, 'STM 必须声明固定正容量');
      for (let i = 1; i <= capacity + 1; i += 1) {
        service.record({
          sourceAgent: 'planner',
          artifactType: `plan-fifo-${i}`,
          content: `turn2fifo marker C${i}`,
        });
      }
      service.feedback({ kind: 'retrieval', target: 'turn2-retrieval', score: 0 });
      phaseTwo = {
        capacity,
        size: service.stm.size(),
        evicted: service.stm.evicted,
        newest: `turn2fifo marker C${capacity + 1}`,
        oldest: 'turn2fifo marker C1',
      };
    },
  });

  assert.ok(second && Array.isArray(second.requests) && second.requests.length >= 1, '第二回合必须产生真实模型请求');
  assert.ok(phaseTwo, '第二回合的 before 必须实际执行');
  const secondRequestText = messagesText(second.requests[0].messages);
  assert.ok(secondRequestText.includes(`STM records: ${phaseTwo.size}`), '提示必须反映 FIFO 之后的真实缓冲长度');
  assert.ok(secondRequestText.includes(`(evicted ${phaseTwo.evicted})`), '提示必须反映真实淘汰计数');
  assert.ok(secondRequestText.includes(phaseTwo.newest), '最新 STM 记录必须进入第二回合提示');
  assert.ok(!secondRequestText.includes(phaseTwo.oldest), '被 FIFO 淘汰的记录不得再进入第二回合提示');
  assert.equal(countOccurrences(secondRequestText, phaseTwo.newest), 1, '第二回合单个请求内不得重复注入最新记录');
  assert.ok(secondRequestText.includes('Retrieval weight: 1.000'), '第二次低分检索反馈必须改变任务真实提示中的权重');
  assert.ok(secondRequestText.includes(`project: ${profileValue}`), 'LTM 画像必须跨任务保留在真实提示中');
  assert.equal(service.stm.capacity, phaseTwo.capacity, 'STM 固定容量不得自行变化');
}