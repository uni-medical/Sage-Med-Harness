// LOCKED: false
/**
 * 独立验收：Co-Scientist 持久上下文记忆层（role: contextMemory）。
 *
 * 论文对应机制（Methods "Context memory"）：跨长时程推理持久保存 agent 状态、假设、
 * 评审、锦标赛状态与 Supervisor 统计快照，并把相关状态与全局反馈注入下一次 prompt；
 * Supervisor 周期性写状态，使系统可从最近快照重启；存储受容量上限约束并淘汰。
 *
 * 接入形式判定：本 Entry 只扩展原生 systemPrompt（注入节与上下文），通过
 * ctx.provide("coScientistMemory") 暴露记忆服务；不声明 AgentFactory 替换，
 * 也不替换原生 contextMemory。因此验收不要求 agent-loop 工厂契约，但要求
 * 原生 agents 服务仍可用，且状态确实改变真实模型请求的正文。
 *
 * 本文件不导入插件自测、不构造假 ctx、不发起外部模型请求：runtimeCheck 通过
 * ctx.reflect.get 读取真实注册服务；integrationCheck 通过 runTask 运行真实 Agent 回合。
 */

const SERVICE_NAME = 'coScientistMemory';
const SECTION_NAME = 'coScientistMemory.state';
const CONTEXT_NAME = 'coScientistMemory.feedback';

function uniqueTag() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function findSection(assembled, name) {
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  return sections.find((section) => section && section.name === name);
}

function sectionsText(assembled) {
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  return sections.map((section) => (section && typeof section.text === 'string' ? section.text : '')).join('\n\n');
}

function contextsText(assembled) {
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
  return contexts.map((context) => (context && typeof context.text === 'string' ? context.text : '')).join('\n\n');
}

function assembledText(assembled) {
  return `${sectionsText(assembled)}\n${contextsText(assembled)}`;
}

/** 只收集模型可见的文本块；不递归整个请求对象，避免把来源元数据当作注入内容。 */
function requestBodyText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text !== 'string') continue;
      if (block.type === undefined || block.type === 'text' || block.type === 'input_text' || block.type === 'output_text') {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = 0;
  while (needle.length > 0 && (index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function resolveService(ctx, assert) {
  const viaReflect = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE_NAME)
    : undefined;
  const service = viaReflect === undefined || viaReflect === null ? ctx && ctx[SERVICE_NAME] : viaReflect;
  assert.ok(service && typeof service === 'object', `插件必须通过 ctx.provide("${SERVICE_NAME}") 注册记忆服务，并可由 ctx.reflect.get("${SERVICE_NAME}") 读取`);
  return service;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', '此 Entry 登记的宿主角色必须是 contextMemory');
  const service = resolveService(ctx, assert);

  for (const method of ['setGoal', 'getGoal', 'put', 'get', 'remove', 'list', 'addFeedback', 'listFeedback', 'snapshot', 'latestSnapshot', 'restore', 'stats', 'clear']) {
    assert.equal(typeof service[method], 'function', `记忆服务必须暴露 ${method}()`);
  }

  const tag = uniqueTag();
  const goalA = `research-goal-${tag}-aml-repurposing`;
  const goalB = `research-goal-${tag}-liver-fibrosis`;
  const hypothesisKey = `hyp-${tag}`;
  const valueMarker = `hypothesis-value-${tag}`;
  const revisedMarker = `hypothesis-revised-${tag}`;
  const feedbackMarker = `meta-review-feedback-${tag}`;
  const otherGoalMarker = `other-goal-value-${tag}`;

  // 基线：任何目标都未写入时，记忆节自身不得凭空产生内容。
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(baseline && Array.isArray(baseline.sections), 'systemPrompt.assemble({}) 必须返回 sections');
  const baselineSection = findSection(baseline, SECTION_NAME);
  if (baselineSection) {
    assert.equal(baselineSection.text, '', '未设定研究目标时记忆节必须为空，不能注入无归属状态');
  }
  const baselineText = assembledText(baseline);

  // 其他研究目标的记忆在未选中时不得出现。
  service.put(goalB, `other-${tag}`, { text: otherGoalMarker }, 'hypothesis');
  service.setGoal(goalA);
  assert.equal(service.getGoal(), goalA, 'setGoal 后 getGoal 必须返回当前研究目标');

  // 写入状态与全局反馈，下一次 prompt 组装必须体现输入变化。
  const record = service.put(goalA, hypothesisKey, { text: valueMarker }, 'hypothesis');
  assert.equal(record.kind, 'hypothesis', '写入记录必须保留声明的 kind');
  const feedback = service.addFeedback(goalA, feedbackMarker, 'meta-review');
  assert.equal(feedback.text, feedbackMarker, '全局反馈必须按原文保存');

  const assembled = await ctx.systemPrompt.assemble({});
  const injected = assembledText(assembled);
  const injectedSections = sectionsText(assembled);
  assert.ok(injected.includes(valueMarker), '保存的研究目标状态必须注入下一次 prompt 组装');
  assert.ok(injected.includes(feedbackMarker), '全局反馈必须注入下一次 prompt 组装');
  assert.ok(!injected.includes(otherGoalMarker), '不得把其他研究目标的记忆注入当前 prompt');
  assert.ok(injectedSections.includes(goalA), '注入内容必须标明当前研究目标，以便跨目标区分');
  assert.notEqual(injected, baselineText, '写入状态后 prompt 正文必须相对基线发生变化');
  assert.equal(countOccurrences(injected, valueMarker), 1, '同一次 prompt 组装中同一条状态只能出现一次');

  // 覆盖论文列出的五类状态与普通笔记。
  for (const kind of ['agent-state', 'hypothesis', 'review', 'tournament', 'supervisor-stats', 'note']) {
    const kindKey = `kind-${kind}-${tag}`;
    const kindRecord = service.put(goalA, kindKey, { kind }, kind);
    assert.equal(kindRecord.kind, kind, `状态类别 ${kind} 必须被接受并保留`);
    const readBack = service.get(goalA, kindKey);
    assert.ok(readBack, `状态类别 ${kind} 写入后必须可读取`);
    assert.equal(readBack.kind, kind, `状态类别 ${kind} 读取后不得改变`);
  }

  // 反例与边界：非法输入必须被拒绝，未知键与未知 kind 不得伪造数据。
  assert.throws(() => service.put('', 'key', 1), TypeError, '空 goalId 必须被拒绝');
  assert.throws(() => service.put(goalA, '', 1), TypeError, '空 key 必须被拒绝');
  assert.throws(() => service.put(goalA, `bad-kind-${tag}`, 1, 'bogus-kind'), TypeError, '未知 kind 必须被拒绝');
  assert.throws(() => service.addFeedback(goalA, ''), TypeError, '空反馈文本必须被拒绝');
  assert.throws(() => service.list(goalA, { limit: 0 }), TypeError, '非正数 limit 必须被拒绝');
  assert.equal(service.get(goalA, `missing-${tag}`), undefined, '未知 key 必须返回 undefined');

  // 目标命名空间隔离：同一服务内不同研究目标互不可见。
  assert.equal(service.get(goalB, hypothesisKey), undefined, '研究目标之间必须隔离状态');
  assert.ok(service.get(goalB, `other-${tag}`), '各自目标内写入的数据必须可读');
  assert.deepEqual(service.list(goalB, { kind: 'review' }), [], '按 kind 过滤不得跨目标或跨类别返回数据');
  assert.equal(service.stats(goalB).entries, 1, '目标统计必须只统计自身条目');

  // 单次注入受 injectLimit 上限约束：写入 25 条时只注入最新 20 条，旧条目被裁掉。
  const goalC = `research-goal-${tag}-inject-cap`;
  service.setGoal(goalC);
  for (let i = 1; i <= 25; i += 1) {
    service.put(goalC, `cap-entry-${i}`, { text: `cap-value-${i}-${tag}` }, 'note');
  }
  const capped = await ctx.systemPrompt.assemble({});
  const cappedText = sectionsText(capped);
  assert.equal(countOccurrences(cappedText, 'cap-value-'), 20, '单次注入的条目数必须被上限约束（默认 injectLimit=20），实际计数不符');
  for (let i = 21; i <= 25; i += 1) {
    assert.ok(cappedText.includes(`cap-value-${i}-${tag}`), `最新的第 ${i} 条状态必须被注入`);
  }
  for (let i = 1; i <= 5; i += 1) {
    assert.ok(!cappedText.includes(`cap-value-${i}-${tag}`), `超出注入上限的最旧第 ${i} 条状态不应被注入`);
  }

  // 容量上限与淘汰：写入 505 条时最早写入的条目必须被淘汰，最新条目保留。
  const goalD = `research-goal-${tag}-capacity`;
  service.setGoal(goalD);
  for (let i = 1; i <= 505; i += 1) {
    service.put(goalD, `evict-${i}`, { i }, 'note');
  }
  const statsD = service.stats(goalD);
  assert.ok(statsD.entries < 505, `超出容量上限时必须淘汰旧条目（声明默认 maxEntries=500），实际保留 ${statsD.entries} 条`);
  assert.equal(service.get(goalD, 'evict-1'), undefined, '容量淘汰必须优先丢弃最旧条目');
  assert.ok(service.get(goalD, 'evict-505'), '容量淘汰不得丢弃最新写入的条目');
  const evictedList = service.list(goalD, { limit: 3 });
  assert.deepEqual(evictedList.map((entry) => entry.key), ['evict-505', 'evict-504', 'evict-503'], '列表必须按最新优先排序');

  // 快照恢复：可从指定快照与最近快照回滚，未知快照返回 false。
  const goalE = `research-goal-${tag}-snapshot`;
  service.setGoal(goalE);
  service.put(goalE, 'before-snap', { text: `snap-before-${tag}` }, 'agent-state');
  const snap = service.snapshot(goalE, 'checkpoint-1');
  assert.equal(snap.label, 'checkpoint-1', '快照必须保存标签');
  service.put(goalE, 'after-snap', { text: `snap-after-${tag}` }, 'review');
  const latest = service.latestSnapshot(goalE);
  assert.ok(latest && latest.id === snap.id, '最近快照必须是刚创建的快照');
  const preRestore = sectionsText(await ctx.systemPrompt.assemble({}));
  assert.ok(preRestore.includes(`snap-after-${tag}`), '快照之后的写入必须先出现在 prompt 中');
  assert.equal(service.restore(goalE, snap.id), true, '从已有快照恢复必须成功');
  assert.equal(service.get(goalE, 'after-snap'), undefined, '恢复快照后必须丢弃快照之后的写入');
  assert.equal(service.get(goalE, 'before-snap').value.text, `snap-before-${tag}`, '恢复快照后必须还原快照内的状态');
  assert.equal(service.restore(goalE, `missing-snapshot-${tag}`), false, '未知快照必须返回 false');
  const restored = sectionsText(await ctx.systemPrompt.assemble({}));
  assert.ok(restored.includes(`snap-before-${tag}`), '恢复后的状态必须在下次 prompt 组装中生效');
  assert.ok(!restored.includes(`snap-after-${tag}`), '恢复后不得再注入被回滚的状态');
  service.put(goalE, 'after-snap-2', { text: `snap-latest-${tag}` }, 'note');
  assert.equal(service.restore(goalE), true, '不指定快照 id 时必须从最近快照恢复');
  assert.equal(service.get(goalE, 'after-snap-2'), undefined, '从最近快照恢复必须回滚其后的写入');

  // 删除与清理：按目标清理后不得继续注入。
  assert.equal(service.remove(goalE, 'before-snap'), true, '删除已有条目必须返回 true');
  assert.equal(service.remove(goalE, 'before-snap'), false, '删除不存在的条目必须返回 false');
  assert.equal(service.stats(goalE).entries, 0, '删除后条目统计必须归零');
  assert.equal(service.clear(goalB), true, '清理已有研究目标必须返回 true');
  service.setGoal(goalB);
  const cleared = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!cleared.includes(otherGoalMarker), '清理后不得再注入该研究目标的状态');

  // 相同状态重复组装必须稳定（持久层无隐藏时序副作用）。
  service.setGoal(goalC);
  const firstPass = sectionsText(await ctx.systemPrompt.assemble({}));
  const secondPass = sectionsText(await ctx.systemPrompt.assemble({}));
  assert.equal(secondPass, firstPass, '同一状态连续组装必须产生一致的 prompt 文本');

  // 不替换原生 Agent：只要求原生公共接口仍在（真实回合契约由 integrationCheck 覆盖）。
  if (ctx.agents) {
    assert.equal(typeof ctx.agents.create, 'function', '原生 agents.create 必须保留');
    assert.equal(typeof ctx.agents.resume, 'function', '原生 agents.resume 必须保留');
  }

  // 收尾：清空本检查写入的研究目标，避免污染后续独立检查。
  for (const goalId of [goalA, goalB, goalC, goalD, goalE]) {
    service.clear(goalId);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', '此 Entry 登记的宿主角色必须是 contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask');
  assert.ok(ctx.agents, '真实 Profile 必须提供原生 agents 服务');
  assert.equal(typeof ctx.agents.create, 'function', '原生 agents.create 必须保留（本 Entry 不替换 AgentFactory）');
  assert.equal(typeof ctx.agents.resume, 'function', '原生 agents.resume 必须保留（本 Entry 不替换 AgentFactory）');

  const service = resolveService(ctx, assert);
  const tag = uniqueTag();
  const goalA = `integration-goal-${tag}-aml-repurposing`;
  const goalB = `integration-goal-${tag}-liver-fibrosis`;
  const hypothesisKey = `integration-hyp-${tag}`;
  const valueMarker = `integration-hypothesis-${tag}`;
  const feedbackMarker = `integration-feedback-${tag}`;
  const otherGoalMarker = `integration-other-goal-${tag}`;

  // 另一个研究目标的记忆：若注入进当前任务即为串扰。
  service.put(goalB, `integration-other-${tag}`, { text: otherGoalMarker }, 'hypothesis');

  let beforeAssembled;
  const result = await runTask({
    prompt: '请继续推进当前研究目标，并说明你依据了哪些已保存的状态与全局反馈。',
    responses: ['已依据注入的研究目标状态与全局反馈继续推进假设评审。'],
    before: async () => {
      // 真实服务调用：先把任务输入写入记忆层。
      service.setGoal(goalA);
      service.put(goalA, hypothesisKey, { text: valueMarker }, 'hypothesis');
      service.addFeedback(goalA, feedbackMarker, 'meta-review');
      assert.equal(service.getGoal(), goalA, '任务开始前必须能设定当前研究目标');
      // 行为断言：注入内容相对“未选中目标”的基线发生变化。
      beforeAssembled = await ctx.systemPrompt.assemble({});
      const beforeText = assembledText(beforeAssembled);
      assert.ok(beforeText.includes(valueMarker), '任务开始前保存的状态必须已进入 prompt 组装');
      assert.ok(beforeText.includes(feedbackMarker), '任务开始前保存的全局反馈必须已进入 prompt 组装');
      assert.ok(!beforeText.includes(otherGoalMarker), '未选中研究目标的记忆不得进入任务 prompt');
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实 Agent 回合必须产生至少一次模型请求');
      assert.ok(Array.isArray(events) && events.length >= 1, '真实 Agent 回合必须记录会话事件');

      const bodies = requests.map((request) => requestBodyText(request));
      const hitIndex = bodies.findIndex((body) => body.includes(valueMarker));
      assert.ok(hitIndex >= 0, '真实模型请求正文中必须包含注入的研究目标状态');

      const body = bodies[hitIndex];
      assert.equal(countOccurrences(body, valueMarker), 1, '单个真实请求正文中同一状态只能注入一次（按正文计数，不计跨请求历史）');
      assert.ok(body.includes(feedbackMarker), '真实模型请求正文中必须包含全局反馈');
      assert.ok(!body.includes(otherGoalMarker), '当前任务请求正文不得包含其他研究目标的记忆');

      // 独立核对真实机制状态：请求中的一条注入对应记忆层中的一条条目。
      const stored = service.get(goalA, hypothesisKey);
      assert.ok(stored && stored.value && stored.value.text === valueMarker, '任务中注入的状态必须真实保存在记忆服务中');
      assert.equal(service.stats(goalA).entries, 1, '当前研究目标在任务后必须恰好保存一条状态');

      // 行为断言 + 真实服务调用：切换研究目标后注入内容随之改变。
      service.setGoal(goalB);
      const switched = assembledText(await ctx.systemPrompt.assemble({}));
      assert.ok(switched.includes(otherGoalMarker), '切换到另一研究目标后必须注入该目标的状态');
      assert.ok(!switched.includes(valueMarker), '切换研究目标后不得继续注入上一目标的状态');

      service.setGoal(goalA);
      const restored = assembledText(await ctx.systemPrompt.assemble({}));
      assert.ok(restored.includes(valueMarker), '切回原研究目标后必须恢复注入其状态');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask 必须返回真实模型请求');
  assert.ok(Array.isArray(result.events) && result.events.length >= 1, 'runTask 必须返回真实会话事件');

  // 收尾：清理本检查写入的目标。
  service.clear(goalA);
  service.clear(goalB);
}