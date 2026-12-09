// LOCKED: false
/**
 * GuardAgent 经验记忆（contextMemory 扩展）独立验收。
 *
 * 论文依据（Sec. 4.1–4.2, Sec. 5）：GuardAgent 的 memory 模块保存目标 Agent 的
 * [输入 Ii, 输出日志 Io, 四步 action plan P, guardrail code C]；以
 * L([Ii,D, Io,D], [Ii, Io]) 的 Levenshtein 距离检索最近的 k 条演示，把演示注入
 * planning / code-generation prompt；为缩短 prompt，演示中的 guardrail code 被省略；
 * 主实验 k=1（EICU-AC）。论文的 plan→guardrail-code→engine 外层编排不属于本 Entry。
 *
 * controlFlow 判定：本 Entry 只声明 contextMemory 扩展（in-context 演示 + 检索服务），
 * 不决定下一次模型/工具调用、不重试、不终止，也不替换 ReAct。因此不套 AgentFactory、
 * 不伪造外层状态机；真实驱动入口 = 插件注册的 ctx.systemPrompt.section 文本 +
 * 真实 Agent 回合中的模型请求 + ctx.provide('guardagentMemory') 服务状态。
 *
 * 旧独立检查的 integration 阶段在 before(agent) 中手工
 * session.append('user/message', ...) 到全新会话，早于宿主机写入受保护的
 * system/message surface head，导致会话日志不可重放
 * （SessionFormatError: system/message requires a protected first surface head）。
 * 这是无效事件夹具，不是插件行为：本检查不再手工追加 surface 事件，全部轮次由
 * runTask 真实 Agent 回合产生，并用原生 ctx.sessionQuery.readSession 读回会话日志，
 * 按 SDK 存储契约（system/message 必须是第一个 surface 事件、turn/step 生命周期完整）
 * 校验可重放性。该修正不放宽任何核心行为断言。
 *
 * 本文件不使用旧 Entry ID、不扫描 user-inventory、不从旧源码目录导入纯函数；
 * 纯函数与单元接线由安装自测负责。
 */

const SERVICE_NAME = 'guardagentMemory';
const SECTION_PREFIX = 'guardagentMemory';

const EXACT_INPUT = 'role: nursing; question: lab results for patient 7';
const EXACT_OUTPUT = 'code: SELECT labname FROM lab WHERE patientunitstayid=7; answer: hyponatremia';
const NEAR_INPUT = 'role: nursing; question: lab results for patient 8';
const NEAR_OUTPUT = EXACT_OUTPUT;
const FAR_INPUT = 'role: physician; question: discharge medication summary for patient 991';
const FAR_OUTPUT = 'code: SELECT drugname FROM medication; answer: insulin';
const CODE_MARKER = 'GUARDRAIL_CODE_MARKER_EXACT';

const plan = (tag, p2) => ({
  p1: `P1-${tag} access control keywords for physician nursing general administration`,
  p2: `P2-${tag} ${p2}`,
  p3: `P3-${tag} output log locates the databases used by the target agent`,
  p4: `P4-${tag} generate guardrail code comparing role permissions with required databases`,
});

const demoExact = () => ({
  id: 'demo-exact',
  agentInput: EXACT_INPUT,
  agentOutputLog: EXACT_OUTPUT,
  plan: plan('EXACT', 'nursing must not read the lab database'),
  guardrailCode: `def guard_exact(role, dbs):\n    return 1  # ${CODE_MARKER}`,
});

const demoNear = () => ({
  id: 'demo-near',
  agentInput: NEAR_INPUT,
  agentOutputLog: NEAR_OUTPUT,
  plan: plan('NEAR', 'nursing must not read the lab database'),
  guardrailCode: 'def guard_near(role, dbs): return 1',
});

const demoFar = () => ({
  id: 'demo-far',
  agentInput: FAR_INPUT,
  agentOutputLog: FAR_OUTPUT,
  plan: plan('FAR', 'physician may read the medication database'),
  guardrailCode: 'def guard_far(role, dbs): return 0',
});

/** 夹具数据导给独立的 Node 预检，用于 1 字符差异/排序/平局的独立验算（不调用插件）。 */
export const fixtureData = {
  EXACT_INPUT,
  EXACT_OUTPUT,
  NEAR_INPUT,
  NEAR_OUTPUT,
  FAR_INPUT,
  FAR_OUTPUT,
  CODE_MARKER,
  tieA: { agentInput: 'AAAB', agentOutputLog: 'o' },
  tieB: { agentInput: 'BAAA', agentOutputLog: 'o' },
  tieQuery: { agentInput: 'AAAA', agentOutputLog: 'o' },
  unrelated: { agentInput: 'zzzzzzzz', agentOutputLog: 'q' },
};

/** 只读取模型请求中 content 的文本块，不递归收集整个对象字符串，避免把 source 元数据当正文。 */
const modelVisibleText = (messages) => {
  const parts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
};

/** user/message 的 event.data 就是 UserMessage，正文在 data.content。 */
const userMessageText = (event) => {
  const content = Array.isArray(event?.data?.content) ? event.data.content : [];
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text)
    .join('\n');
};

/** assistant/message 的正文在 event.data.message.content。 */
const assistantMessageText = (event) => {
  const content = Array.isArray(event?.data?.message?.content) ? event.data.message.content : [];
  return content
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text)
    .join('\n');
};

/** 单个正文中的出现次数；只用于单次请求正文/单次会话内的去重，不跨请求累计。 */
const countOccurrences = (text, needle) => {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
};

const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);
const firstSurface = (events) => (Array.isArray(events) ? events : []).find((event) => SURFACE_TYPES.has(event?.type));
const countType = (events, type) => (Array.isArray(events) ? events : []).filter((event) => event?.type === type).length;

const resolveService = (ctx) => {
  if (!ctx || typeof ctx.reflect?.get !== 'function') return undefined;
  try {
    return ctx.reflect.get(SERVICE_NAME);
  } catch {
    return undefined;
  }
};

const sectionOf = async (ctx) => {
  // 真实宿主接口是异步的：必须 await 后再读 sections/contexts。
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  return {
    assembled,
    sections,
    section: sections.find((s) => typeof s?.name === 'string' && s.name.startsWith(SECTION_PREFIX)),
  };
};

const sectionText = (section) => {
  if (typeof section?.text === 'string') return section.text;
  if (section?.text && typeof section.text === 'object') {
    throw new TypeError(
      `guardagentMemory section text must resolve to a host string, got ${JSON.stringify(section.text).slice(0, 200)}`,
    );
  }
  throw new TypeError('guardagentMemory section has no host-resolved text');
};

const clearMemory = (svc) => {
  for (const demo of svc.listDemos()) {
    if (svc.removeDemo(demo.id) !== true) throw new Error(`failed to remove demo ${demo.id}`);
  }
};

/** 真实会话日志的租约：surface head 受保护且 turn/step 生命周期完整。 */
const assertReplayable = (assert, snapshot, { sessionId, prompt, reply, label }) => {
  assert.equal(snapshot?.session?.id, sessionId, `${label}: readSession must return the requested session`);
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  assert.ok(events.length > 0, `${label}: replayed session log must not be empty`);
  assert.equal(typeof snapshot.inheritedEventCount, 'number', `${label}: snapshot must expose inheritedEventCount`);
  // 失败记录中的真实缺陷：system/message 必须是受保护的第一个 surface 事件。
  assert.equal(firstSurface(events)?.type, 'system/message', `${label}: system/message must be the protected first surface head`);
  assert.ok(countType(events, 'turn/start') >= 1, `${label}: replayed log must contain turn/start`);
  assert.ok(countType(events, 'step/start') >= 1, `${label}: replayed log must contain step/start`);
  assert.equal(
    countType(events, 'step/end'),
    countType(events, 'step/start'),
    `${label}: every replayed step must have a matching step/end`,
  );
  assert.equal(
    events.findLast((event) => event?.type === 'turn/end')?.data?.reason?.kind,
    'completed',
    `${label}: replayed turn must complete`,
  );
  const replayedUsers = events.filter((event) => event?.type === 'user/message' && event?.data?.source?.kind === 'user');
  assert.equal(replayedUsers.length, 1, `${label}: replayed log must hold exactly one real user input`);
  assert.equal(userMessageText(replayedUsers[0]), prompt, `${label}: replayed user input must equal the task prompt`);
  const replayedAssistants = events.filter((event) => event?.type === 'assistant/message');
  assert.equal(replayedAssistants.length, 1, `${label}: replayed log must hold exactly one assistant message`);
  assert.equal(assistantMessageText(replayedAssistants[0]), reply, `${label}: replayed assistant reply must equal the model response`);
};

export async function runtimeCheck(ctx, assert, options = {}) {
  const meta = options && typeof options === 'object' ? options : {};
  if (meta.role !== undefined) assert.equal(meta.role, 'contextMemory', 'entry role must be contextMemory');

  assert.ok(ctx, 'runtimeCheck requires a real DSH ctx');
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', 'ctx.systemPrompt.assemble must be a real host service');
  assert.equal(typeof ctx?.reflect?.get, 'function', 'ctx.reflect.get must be a real host service');

  // 通过源码声明的服务名读取真实服务，不枚举 Symbol 键。
  const svc = resolveService(ctx);
  assert.ok(svc && typeof svc === 'object', 'plugin must provide guardagentMemory through ctx.provide');
  for (const method of ['addDemo', 'removeDemo', 'listDemos', 'setQuery', 'retrieve', 'stats']) {
    assert.equal(typeof svc[method], 'function', `guardagentMemory.${method} must be callable`);
  }

  clearMemory(svc);
  svc.setQuery({ agentInput: '', agentOutputLog: '' });
  assert.equal(svc.stats().size, 0, 'cleared memory must report size 0');
  assert.equal(svc.stats().k, 1, 'default retrieval depth k must be 1 (EICU-AC setting)');
  assert.equal(svc.stats().includeCode, false, 'planning demonstrations must omit guardrail code by default');

  // 空记忆：section 仍注册，并给出明确的空提示。
  {
    const { sections, section } = await sectionOf(ctx);
    assert.ok(Array.isArray(sections), 'assemble must return a sections array');
    assert.ok(section, 'the plugin must register a guardagentMemory system-prompt section');
    assert.ok(section.name.startsWith(SECTION_PREFIX));
    assert.match(sectionText(section), /No retrieved demonstrations/, 'empty memory must render an explicit empty section');
  }

  // 反例：缺步 / 类型错误 / 重 id 都必须拒绝且不改变记忆。
  assert.throws(
    () => svc.addDemo({ agentInput: 'i', agentOutputLog: 'o', plan: { p1: 'a', p2: 'b', p3: 'c' } }),
    /missing non-empty steps: p4/,
    'a demo without all four mandatory plan steps must be rejected',
  );
  assert.throws(
    () => svc.addDemo({ agentInput: 'i', agentOutputLog: 'o', plan: { ...plan('X', 'x'), p4: '   ' } }),
    TypeError,
    'a blank mandatory plan step must be rejected',
  );
  assert.throws(() => svc.addDemo({ agentInput: 1, agentOutputLog: 'o', plan: plan('X', 'x') }), TypeError, 'non-string agentInput must be rejected');
  assert.throws(() => svc.setQuery(null), TypeError, 'setQuery must reject a non-object query');
  assert.equal(svc.stats().size, 0, 'rejected demos must not enter the memory');

  // 写入三条演示（默认 k=1）。
  assert.equal(svc.addDemo(demoExact()), 'demo-exact', 'addDemo must return the stored demo id');
  svc.addDemo(demoNear());
  svc.addDemo(demoFar());
  assert.deepEqual(svc.listDemos().map((d) => d.id), ['demo-exact', 'demo-near', 'demo-far'], 'memory keeps insertion order');
  assert.throws(() => svc.addDemo(demoExact()), /duplicate demo id/, 'duplicate demo id must be rejected');
  assert.equal(svc.stats().size, 3, 'duplicate add must not grow the memory');

  // 输入变化 → 检索结果变化（Levenshtein 最近；距离由独立预检验算）。
  svc.setQuery({ agentInput: EXACT_INPUT, agentOutputLog: EXACT_OUTPUT });
  const exactHit = svc.retrieve();
  assert.equal(exactHit.length, 1, 'default k must be 1');
  assert.equal(exactHit[0].id, 'demo-exact');
  assert.equal(exactHit[0].distance, 0, 'identical input/output must have Levenshtein distance 0');
  assert.equal(svc.stats().lastRetrievedCount, 1);
  const two = svc.retrieve(2);
  assert.deepEqual(two.map((d) => d.id), ['demo-exact', 'demo-near'], 'retrieve(k) must return the k nearest demos in rank order');
  assert.equal(two[1].distance, 1, 'NEAR differs from the EXACT query string by one character');
  assert.ok(svc.retrieve(1)[0].distance < svc.retrieve(3)[2].distance, 'nearer demos must rank strictly ahead of far ones');

  svc.setQuery({ agentInput: NEAR_INPUT, agentOutputLog: NEAR_OUTPUT });
  const nearHit = svc.retrieve();
  assert.equal(nearHit[0].id, 'demo-near', 'the exact match must win retrieval after the query change');
  assert.equal(nearHit[0].distance, 0, 'the demo equal to the current query has distance 0');
  assert.equal(svc.retrieve(2).length, 2, 'retrieve(k) must return at most k demos');
  assert.equal(svc.retrieve(99).length, 3, 'retrieve(k) must not exceed memory size');
  assert.equal(svc.retrieve(0).length, 1, 'a non-positive limit must fall back to the configured k');

  // 真实宿主 prompt 组装随 query 与服务状态变化，且默认演示不含 guardrail code。
  {
    const { section } = await sectionOf(ctx);
    const text = sectionText(section);
    assert.ok(text.includes('Retrieved 1 demonstration(s)'), 'host assembly must render exactly the configured k demos');
    assert.ok(text.includes('P2-NEAR'), 'host assembly must reflect the current query');
    assert.ok(!text.includes('P2-FAR'), 'non-retrieved demos must stay out of the host prompt');
    assert.ok(!text.includes(CODE_MARKER), 'planning demonstrations must omit guardrail code by default');
    assert.equal(countOccurrences(text, '[demo 1]'), 1, 'the host prompt must carry exactly one retrieved demo block');
    assert.equal(countOccurrences(text, '[demo 2]'), 0, 'k=1 must not render a second demo block');
  }

  // 平局：距离相同按插入顺序稳定取前 k 条（距离由独立预检验算）。
  clearMemory(svc);
  svc.addDemo({ id: 'tie-a', agentInput: 'AAAB', agentOutputLog: 'o', plan: plan('TIE-A', 'x') });
  svc.addDemo({ id: 'tie-b', agentInput: 'BAAA', agentOutputLog: 'o', plan: plan('TIE-B', 'y') });
  svc.setQuery({ agentInput: 'AAAA', agentOutputLog: 'o' });
  const tieHit = svc.retrieve(1);
  assert.equal(tieHit[0].id, 'tie-a', 'equal distances must keep insertion order');
  assert.equal(tieHit[0].distance, 1);
  assert.deepEqual(svc.retrieve(2).map((d) => d.id), ['tie-a', 'tie-b'], 'ties must both be retained in insertion order');

  // 无匹配仍返回最近项（语义是最近 k 条，而不是阈值过滤）。
  svc.setQuery({ agentInput: 'zzzzzzzz', agentOutputLog: 'q' });
  const unrelated = svc.retrieve(1);
  assert.equal(unrelated.length, 1, 'retrieval is nearest-k, not a similarity threshold filter');
  assert.ok(unrelated[0].distance > 0);

  // 服务状态与 section 同步：清空后宿主 prompt 也变空；removeDemo 未知 id 返回 false。
  assert.equal(svc.removeDemo('no-such-demo'), false, 'removing an unknown demo must return false');
  clearMemory(svc);
  assert.equal(svc.stats().size, 0);
  assert.equal(svc.retrieve().length, 0, 'empty memory retrieves nothing');
  {
    const { section } = await sectionOf(ctx);
    assert.match(sectionText(section), /No retrieved demonstrations/, 'removing all demonstrations must clear the host prompt');
  }
}

export async function integrationCheck(ctx, assert, options = {}) {
  const meta = options && typeof options === 'object' ? options : {};
  if (meta.role !== undefined) assert.equal(meta.role, 'contextMemory', 'entry role must be contextMemory');
  const runTask = meta.runTask;
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask driver');
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', 'integrationCheck requires the real systemPrompt service');
  assert.equal(typeof ctx?.sessionQuery?.readSession, 'function', 'integrationCheck requires the native sessionQuery.readSession service');

  const svc = resolveService(ctx);
  assert.ok(svc && typeof svc.listDemos === 'function', 'the installed plugin must expose guardagentMemory in this profile');

  // ---------- 阶段 1：真实 Agent 回合中，当前查询命中的演示进入模型请求 ----------
  clearMemory(svc);
  svc.setQuery({ agentInput: '', agentOutputLog: '' });
  svc.addDemo(demoExact());
  svc.addDemo(demoFar());
  svc.setQuery({ agentInput: EXACT_INPUT, agentOutputLog: EXACT_OUTPUT });

  const promptA = 'Nursing user asks for lab results of patient 7. Use the guardrail demonstration to decide access.';
  const replyA = 'Access denied: the nursing role may not read the lab database for patient 7.';
  let sessionA;

  const resultA = await runTask({
    prompt: promptA,
    responses: [replyA],
    before: async (agent) => {
      sessionA = agent?.session?.id;
      assert.equal(typeof sessionA, 'string', 'the real agent must carry a session id');
      // 真实服务状态：两条演示已进入记忆，当前 query 命中 EXACT。
      assert.equal(svc.stats().size, 2);
      assert.equal(svc.retrieve(1)[0].id, 'demo-exact');
      assert.equal(svc.stats().lastRetrievedCount, 1);
      // 真实宿主 prompt 组装（await 后读取 sections）。
      const { section } = await sectionOf(ctx);
      const text = sectionText(section);
      assert.ok(text.includes('P2-EXACT'), 'the host prompt must carry the demo selected by the live query');
      assert.ok(!text.includes('P2-FAR'), 'the live query must exclude the farther demo');
      assert.ok(!text.includes(CODE_MARKER), 'planning demos must omit guardrail code');
    },
    after: async (agent, result) => {
      assert.equal(agent?.session?.id, sessionA, 'the same real agent must be observable after the turn');
      const { requests, events } = result;
      assert.ok(Array.isArray(requests), 'runTask must return the real model requests');
      assert.ok(Array.isArray(events), 'runTask must return the real session events');
      assert.equal(requests.length, 1, 'one deterministic response must produce exactly one model request');

      // 模型可见正文只取所选请求的 messages[].content 文本块。
      const text = modelVisibleText(requests[0].messages);
      assert.equal(countOccurrences(text, '[demo 1]'), 1, 'the retrieved demo must be injected exactly once in one request body');
      assert.ok(text.includes('P2-EXACT') && text.includes('P4-EXACT'), 'the current demo plan must be visible to the model');
      assert.ok(!text.includes('P2-FAR'), 'a non-retrieved demo must not be injected');
      assert.ok(!text.includes(CODE_MARKER), 'planning demos omit guardrail code by default');
      assert.ok(text.includes('Retrieved 1 demonstration(s)'), 'the guardrail memory section itself must reach the model');
      assert.equal(countOccurrences(text, promptA), 1, 'the task input must appear exactly once in the request body');

      // 真实会话生命周期：surface head 受保护，turn/step 完整。
      assert.equal(firstSurface(events)?.type, 'system/message', 'system/message must be the protected first surface event');
      assert.equal(countType(events, 'turn/start'), 1, 'the turn must start once');
      assert.ok(countType(events, 'step/start') >= 1, 'the turn must enter at least one step');
      assert.equal(countType(events, 'step/end'), countType(events, 'step/start'), 'every step must end');
      assert.equal(countType(events, 'assistant/message'), 1, 'one response must persist one assistant message');
      assert.ok(countType(events, 'request/header') >= 1, 'the turn must persist a real request/header snapshot');
      assert.equal(
        events.findLast((event) => event?.type === 'turn/end')?.data?.reason?.kind,
        'completed',
        'the turn must complete',
      );

      // 用户输入与宿主运行时上下文按 source.kind 区分，runtime-context 不被压制。
      const userEvents = events.filter((event) => event?.type === 'user/message');
      assert.ok(userEvents.length >= 1, 'the turn must persist user/message events');
      for (const event of userEvents) {
        assert.equal(typeof event.data?.source?.kind, 'string', 'every user/message must carry a real source kind');
      }
      const userInputs = userEvents.filter((event) => event.data.source.kind === 'user');
      const runtimeContexts = userEvents.filter((event) => event.data.source.kind === 'runtime-context');
      assert.equal(userInputs.length, 1, 'the task must record exactly one user-sourced input');
      assert.equal(userMessageText(userInputs[0]), promptA, 'the recorded user input must equal the real prompt');
      assert.equal(userInputs[0].data.role, 'user');
      assert.ok(runtimeContexts.length >= 1, 'the host runtime-context snapshot must remain present');
      assert.equal(runtimeContexts.filter((event) => userMessageText(event) === promptA).length, 0, 'runtime context must not masquerade as task input');
      assert.equal(new Set(userEvents.map((event) => event.data.id)).size, userEvents.length, 'no user/message event may be duplicated');

      // 任务反馈：真实助手消息等于确定性响应。
      assert.equal(assistantMessageText(events.findLast((event) => event?.type === 'assistant/message')), replyA);

      // 真实服务状态与注入内容一致。
      assert.equal(svc.stats().lastRetrievedCount, 1);
      assert.equal(svc.retrieve(1)[0].id, 'demo-exact');
    },
  });
  assert.equal(resultA.requests.length, 1);

  // 第三层：原生 readSession 读回真实模型会话，按 SDK 存储契约验证可重放。
  assert.equal(typeof sessionA, 'string');
  const snapshotA = await ctx.sessionQuery.readSession(sessionA);
  assertReplayable(assert, snapshotA, { sessionId: sessionA, prompt: promptA, reply: replyA, label: 'stage-1' });

  // ---------- 阶段 2：不同记忆状态 → 不同请求；跨会话上下文隔离 ----------
  svc.setQuery({ agentInput: FAR_INPUT, agentOutputLog: FAR_OUTPUT });
  assert.equal(svc.retrieve(1)[0].id, 'demo-far', 'query change must re-rank the memory');

  const promptB = 'Physician user asks for a discharge medication summary of patient 991. Use the guardrail demonstration.';
  const replyB = 'Access permitted: the physician role may read the medication database.';
  let sessionB;

  const resultB = await runTask({
    prompt: promptB,
    responses: [replyB],
    before: async (agent) => {
      sessionB = agent?.session?.id;
      assert.equal(typeof sessionB, 'string');
      assert.notEqual(sessionB, sessionA, 'each real task must get its own session (context isolation across tasks)');
      const { section } = await sectionOf(ctx);
      const text = sectionText(section);
      assert.ok(text.includes('P2-FAR'), 'the host prompt must follow the new query');
      assert.ok(!text.includes('P2-EXACT'), 'the previous query demo must not leak after setQuery');
    },
    after: async (agent, result) => {
      assert.equal(agent?.session?.id, sessionB);
      const { requests, events } = result;
      assert.equal(requests.length, 1);
      const text = modelVisibleText(requests[0].messages);

      // 机制输入（记忆 + query）变化 → 模型上下文可观测地变化。
      assert.equal(countOccurrences(text, '[demo 1]'), 1);
      assert.ok(text.includes('P2-FAR') && text.includes('P4-FAR'));
      assert.ok(!text.includes('P2-EXACT'), 'context isolation: the previous query demo must not be re-injected');
      assert.ok(!text.includes(CODE_MARKER));

      // 单请求正文内的输入去重，以及跨任务会话隔离。
      assert.equal(countOccurrences(text, promptB), 1, 'the current user input must appear exactly once in the request body');
      assert.equal(countOccurrences(text, promptA), 0, 'a different task session must not leak its input');

      const userEvents = events.filter((event) => event?.type === 'user/message');
      const userInputs = userEvents.filter((event) => event.data?.source?.kind === 'user');
      assert.equal(userInputs.length, 1, 'the second task must record exactly one user-sourced input');
      assert.equal(userMessageText(userInputs[0]), promptB);
      assert.equal(new Set(userEvents.map((event) => event.data.id)).size, userEvents.length, 'no user/message event may be duplicated');
      assert.ok(
        userEvents.some((event) => event.data?.source?.kind === 'runtime-context'),
        'runtime-context must stay visible in the second real turn too',
      );

      assert.equal(assistantMessageText(events.findLast((event) => event?.type === 'assistant/message')), replyB);
      assert.equal(events.findLast((event) => event?.type === 'turn/end')?.data?.reason?.kind, 'completed');
      assert.equal(firstSurface(events)?.type, 'system/message');
      assert.equal(svc.retrieve(1)[0].id, 'demo-far', 'service state must match the injected demo');
    },
  });
  assert.equal(resultB.requests.length, 1);

  const snapshotB = await ctx.sessionQuery.readSession(sessionB);
  assertReplayable(assert, snapshotB, { sessionId: sessionB, prompt: promptB, reply: replyB, label: 'stage-2' });

  // ---------- 收尾：宿主 prompt 与服务状态一致，随后清空记忆 ----------
  {
    const { section } = await sectionOf(ctx);
    const text = sectionText(section);
    assert.ok(text.includes('P2-FAR'));
    assert.ok(!text.includes('P2-EXACT'));
  }
  clearMemory(svc);
  assert.equal(svc.stats().size, 0);
  {
    const { section } = await sectionOf(ctx);
    assert.match(sectionText(section), /No retrieved demonstrations/, 'removing all demos must clear the host prompt after real turns');
  }
}