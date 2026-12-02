// LOCKED: false
// 独立验收：ECHO 跨会话时序记忆（contextMemory）。只通过当前 Profile 已安装的真实服务
// 与真实 Agent 回合验证机制，不导入自测、不复制纯函数、不构造假 ctx。

const SERVICE_NAME = 'echoTemporalMemoryService';
const CONTEXT_NAME = 'echoTemporalMemoryRecall';
const MEMORY_HEADER = 'Relevant long-term memory';
const DAY = 86400000;
const YEAR = 365 * DAY;

/** 读取插件在真实宿主登记的服务；未登记即插件加载失败，作为失败证据直接上报。 */
function installedMemoryService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service,
    `已安装插件必须在真实宿主登记 ${SERVICE_NAME}；未取到说明插件未成功加载或未调用 ctx.provide`,
  );
  for (const method of ['integrateTurn', 'search', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} 必须是可调用的真实服务方法`);
  }
  return service;
}

/** 只抽取请求 messages[].content 中的文本块，不递归收集对象字符串。 */
function requestTextBlocks(requests) {
  const blocks = [];
  for (const request of requests || []) {
    for (const message of request.messages || []) {
      const content = message && message.content;
      if (typeof content === 'string') {
        blocks.push(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (part && part.type === 'text' && typeof part.text === 'string') blocks.push(part.text);
        }
      }
    }
  }
  return blocks;
}

/** user/message 的 event.data 就是 UserMessage，正文在 data.content。 */
function userMessageText(event) {
  const data = event && event.data;
  if (!data) return '';
  const content = data.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return '';
}

/** 组合真实记忆服务的行为断言：三元组整合、佐证计数、矛盾修订、四路检索、上限与衰减。 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory');
  const service = installedMemoryService(ctx, assert);
  const base = Date.now();

  // 1) 原子事实整合进入 experience / world 两个网络，观察按 subject+predicate 去重并累计佐证。
  const first = service.integrateTurn({ text: 'patient has tremor', timestamp: base, kind: 'experience' }, base);
  assert.equal(first.added, 1, '带模板实体的轮次必须抽取出一个原子事实');
  const second = service.integrateTurn(
    { text: 'patient has tremor', timestamp: base + 1000, kind: 'experience' },
    base + 1000,
  );
  assert.equal(second.added, 1);
  const world = service.integrateTurn(
    { text: 'patient allergic penicillin', timestamp: base + 500, kind: 'world' },
    base + 500,
  );
  assert.equal(world.added, 1);

  let snapshot = service.snapshot();
  assert.equal(snapshot.experienceFacts, 2, '两轮交互事实必须分别保留在 experience 网络');
  assert.equal(snapshot.worldFacts, 1, '静态断言必须进入 world 网络');
  assert.equal(snapshot.observations, 2, '同 subject+predicate 的重复事实必须合并为一条观察');
  assert.equal(snapshot.revisions, 0);

  // 2) 矛盾事实以带时间戳修订取代旧观察，旧事实不被删除。
  const contradiction = service.integrateTurn(
    { text: 'patient has nausea', timestamp: base + 2000, kind: 'experience' },
    base + 2000,
  );
  assert.equal(contradiction.superseded, 1, '矛盾对象必须触发取代路径');
  snapshot = service.snapshot();
  assert.equal(snapshot.revisions, 1, '取代必须留下一条修订记录（审计轨迹）');
  assert.equal(snapshot.experienceFacts, 3, '被取代的原始事实必须保留，不得删除');
  assert.equal(snapshot.observations, 2, '同 subject+predicate 只保留一条 active 观察');

  // 3) 时间范围过滤：无词项重叠时只有 temporal 策略能返回结果；把窗口移出所有时间戳后必须为空。
  const temporalOnly = service.search('zzzz-not-a-token', { now: base + 2000 });
  assert.ok(temporalOnly.length >= 3, '时间范围策略必须能在无语义/关键词命中时返回已存事实');
  assert.ok(
    temporalOnly[0].fact.text.includes('nausea'),
    '时间策略必须按时间戳倒序，最新事实排在首位',
  );
  const windowed = service.search('zzzz-not-a-token', {
    now: base + 2000,
    from: base + 100000,
    to: base + 200000,
  });
  assert.equal(windowed.length, 0, '落在时间窗口外的事实必须被过滤掉（窗口输入改变输出）');

  // 4) 图链接扩展：nausea 事实既无词项重叠、又被时间窗口排除，只能沿共享实体边一跳到达。
  const graphHits = service.search('tremor', { now: base + 2000, from: base - 1000, to: base + 1500 });
  assert.ok(graphHits.some((hit) => hit.fact.text.includes('tremor')), '关键词/语义命中必须返回 tremor 事实');
  assert.ok(
    graphHits.some((hit) => hit.fact.text.includes('nausea')),
    '共享 subject 的相邻事实必须由图链接扩展带回',
  );
  for (let index = 1; index < graphHits.length; index += 1) {
    assert.ok(
      graphHits[index - 1].score >= graphHits[index].score,
      'RRF + 重排后的分数必须单调不增',
    );
  }

  // 5) 佐证计数乘性提升：对数归一化，上限 5%；单佐证观察不提升。
  for (let index = 0; index < 160; index += 1) {
    const ts = base + 3000 + index;
    service.integrateTurn({ text: 'patient has tremor', timestamp: ts, kind: 'experience' }, ts);
  }
  const boosted = service.search('tremor', { now: base + 3200 });
  const corroborated = boosted.find((hit) => hit.fact.text.includes('tremor'));
  const single = boosted.find((hit) => hit.fact.text.includes('penicillin'));
  assert.ok(corroborated, '高佐证 tremor 事实必须出现在检索结果中');
  assert.ok(single, '图扩展必须带回单佐证的 penicillin 事实');
  assert.ok(corroborated.boost > 1, '高佐证观察必须获得提升');
  assert.ok(corroborated.boost <= 1.05 + 1e-9, '提升必须被 5% 上限封顶');
  assert.equal(single.boost, 1, '仅一条佐证的事实不得获得提升');

  // 6) Ebbinghaus 遗忘衰减：近期事实有正衰减；远超衰减跨度后降到 0 且不再有分数。
  assert.ok(boosted.length > 0);
  for (const hit of boosted) {
    assert.ok(hit.decay > 0 && hit.decay <= 1, '近期事实的衰减系数必须在 (0,1] 内');
  }
  const decayed = service.search('tremor', { now: base + 10 * YEAR });
  assert.ok(decayed.length > 0, '衰减不删除事实，只降低排序分');
  for (const hit of decayed) {
    assert.equal(hit.decay, 0, '久未重复的事实在远期必须衰减到 0');
    assert.equal(hit.score, 0, '衰减到 0 的事实不得保留排序分');
  }

  // 7) 实体模板约束：模板内类型可创建，模板外实体在真实服务上被拒绝（不产生事实）。
  const accepted = service.integrateTurn(
    { text: 'medication dose missed', timestamp: base + 3900, kind: 'experience' },
    base + 3900,
  );
  assert.equal(accepted.added, 1, '模板内实体（medication）必须被接受');
  const beforeReject = service.snapshot();
  const rejectedTurn = service.integrateTurn(
    { text: 'the spaceship orbits mars rapidly', timestamp: base + 4000, kind: 'experience' },
    base + 4000,
  );
  assert.equal(rejectedTurn.added, 0, '模板外实体不得创建任何事实');
  assert.deepEqual(service.snapshot(), beforeReject, '被拒绝的轮次不得改变记忆状态');

  // 8) systemPrompt 动态上下文：真实 assemble 必须渲染当前检索结果，且随检索输入变化。
  const assembled = await ctx.systemPrompt.assemble({});
  const recallContexts = (assembled.contexts || []).filter((entry) => entry.name === CONTEXT_NAME);
  assert.equal(recallContexts.length, 1, '召回上下文必须在真实提示中恰好注册一次');
  const recallText = recallContexts[0].text;
  assert.equal(typeof recallText, 'string');
  assert.ok(recallText.includes(MEMORY_HEADER), '动态上下文必须包含召回标题');
  assert.ok(recallText.includes('tremor'), '动态上下文必须包含当前检索到的事实正文');

  service.search('penicillin', { now: base + 3200 });
  const secondAssembly = await ctx.systemPrompt.assemble({});
  const secondRecall = (secondAssembly.contexts || []).find((entry) => entry.name === CONTEXT_NAME);
  assert.ok(secondRecall && typeof secondRecall.text === 'string', '第二次 assemble 必须仍有召回上下文');
  assert.ok(secondRecall.text.includes('penicillin'), '检索输入变化必须改变注入 prompt 的记忆正文');
  assert.notEqual(secondRecall.text, recallText, '不同检索输入必须渲染出不同上下文文本');
}

/** 完整真实 Agent 回合：记忆检索结果必须实际进入模型请求与会话事件，并受模板约束。 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  const service = installedMemoryService(ctx, assert);
  const base = Date.now();

  service.integrateTurn({ text: 'patient has tremor', timestamp: base, kind: 'experience' }, base);
  service.integrateTurn(
    { text: 'patient appointment visit', timestamp: base + 1000, kind: 'experience' },
    base + 1000,
  );

  const assertRealAgent = (agent) =>
    assert.ok(
      agent && (typeof agent.whenIdle === 'function' || typeof agent.send === 'function'),
      'before/after 必须收到真实完整 Agent',
    );

  const taskOne = await runTask({
    prompt: '你还记得我的 tremor 记录吗？',
    responses: ['根据长期记忆，你记录过 tremor。'],
    before(agent) {
      assertRealAgent(agent);
      const hits = service.search('tremor', { now: Date.now() });
      assert.ok(hits.length >= 1, '真实回合前必须能通过服务检索到已整合的记忆');
      assert.ok(hits.some((hit) => hit.fact.text.includes('tremor')));
    },
    after(agent, { requests, events }) {
      assertRealAgent(agent);
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生模型请求');
      const memoryBlocks = requestTextBlocks(requests).filter((text) => text.includes(MEMORY_HEADER));
      assert.ok(memoryBlocks.length >= 1, '真实模型请求必须携带插件注入的召回上下文');
      assert.ok(
        memoryBlocks.some((text) => text.includes('tremor')),
        '模型必须看到检索到的 tremor 事实',
      );
      const runtimeEvents = (events || []).filter(
        (event) =>
          event && event.type === 'user/message' && event.data && event.data.source
          && event.data.source.kind === 'runtime-context',
      );
      assert.ok(
        runtimeEvents.some((event) => userMessageText(event).includes(MEMORY_HEADER)),
        '召回上下文必须以 source.kind=runtime-context 的 user/message 持久化',
      );
      const userEvents = (events || []).filter(
        (event) =>
          event && event.type === 'user/message'
          && !(event.data && event.data.source && event.data.source.kind === 'runtime-context'),
      );
      assert.ok(userEvents.length >= 1, '真实用户输入必须与会话上下文分开计数');
      assert.ok(
        userEvents.some((event) => userMessageText(event).includes('tremor')),
        '真实用户消息必须保留原始正文',
      );
    },
  });
  assert.ok(taskOne, 'runTask 必须返回 {requests, events}');
  assert.ok(Array.isArray(taskOne.requests) && Array.isArray(taskOne.events));

  const taskTwo = await runTask({
    prompt: '我的 appointment 还记得吗？',
    responses: ['我记录到你的 appointment。'],
    before(agent) {
      assertRealAgent(agent);
      const rejected = service.integrateTurn(
        { text: 'the spaceship orbits mars rapidly', timestamp: Date.now(), kind: 'experience' },
        Date.now(),
      );
      assert.equal(rejected.added, 0, '模板外实体不得在真实回合中被整合');
      const hits = service.search('appointment', { now: Date.now() });
      assert.ok(hits.some((hit) => hit.fact.text.includes('appointment')), '第二个任务必须能检索到 appointment 事实');
    },
    after(agent, { requests, events }) {
      assertRealAgent(agent);
      const blocks = requestTextBlocks(requests);
      const memoryBlocks = requestTextBlocks(requests).filter((text) => text.includes(MEMORY_HEADER));
      assert.ok(memoryBlocks.length >= 1, '第二个真实回合同样必须携带召回上下文');
      assert.ok(
        memoryBlocks.some((text) => text.includes('appointment')),
        '检索输入变化必须改变模型实际收到的记忆正文',
      );
      assert.ok(
        !memoryBlocks.some((text) => text.includes('spaceship')),
        '被模板拒绝的实体不得出现在模型上下文',
      );
      const runtimeEvents = (events || []).filter(
        (event) =>
          event && event.type === 'user/message' && event.data && event.data.source
          && event.data.source.kind === 'runtime-context',
      );
      assert.ok(
        runtimeEvents.some((event) => userMessageText(event).includes('appointment')),
        '第二个回合的召回同样必须持久化为 runtime-context 用户消息',
      );
    },
  });
  assert.ok(taskTwo, 'runTask 必须返回 {requests, events}');
  assert.ok(taskTwo.requests.length >= 1 && taskTwo.events.length >= 1);
}