// LOCKED: false
/**
 * 独立验收：Manager 驱动的顺序多智能体对话编排（role=orchestration 扩展）。
 *
 * 论文依据：Liu S, et al. Optimizing Order Sets With a Large Language
 * Model–Powered Multiagent System. JAMA Netw Open. 2025;8(9):e2533277。
 * 论文 Methods 描述 5 个 agent（content critic / dynamic search / knowledge
 * retrieval / medication verification / suggestion summarizer）的交互是"由
 * manager agent 促进的结构化顺序对话：manager 在每一步指定唯一发言者，该发言者
 * 的输出随后广播给其余所有 agent 以决定下一阶段"。评估协议要求可重复的控制流
 * （单 order set 成本随 agent 交互数变化），故必须验证：角色顺序、每步唯一发言
 * 者、广播、确定性停止（最大步数 / token 预算 / 顺序耗尽）、失败重试上限与最终
 * 发言者校验，以及这些状态进入真实模型请求。
 *
 * 控制流选择：本 Entry 是原生 Agent/ReAct 循环的编排扩展，不替换 AgentFactory。
 * 因此集成验收把 manager 服务当作真实的调度决策来源：由 nextSpeaker() 的返回值
 * 决定实际发起哪个角色的 DSH 回合，真实模型输出再回写为 manager 状态，最大步数
 * 终止必须阻止再次发起角色回合。集成检查不使用旧 Entry 源码或内部纯函数。
 */

const SERVICE = 'medOrchestrationManagerDialogueService';
const CONTEXT = 'medOrchestrationManagerDialogueState';
const MARKER = 'Manager-driven sequential multi-agent dialogue';
const DEFAULT_ORDER = [
  'content-critic',
  'dynamic-search',
  'knowledge-retrieval',
  'medication-verification',
  'suggestion-summarizer',
];

/** Model-visible text of one raw message: only text blocks of messages[].content. */
function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** Split the original text into lines first, then normalize the selected line only. */
function lineValue(text, prefix) {
  const lines = String(text).split('\n');
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim();
}

/** Newest host-materialized runtime-context snapshot that carries a named section. */
function findRuntimeSnapshot(events, sectionName) {
  const list = Array.isArray(events) ? events : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index];
    if (!event || event.type !== 'user/message' || !event.data) continue;
    const source = event.data.source;
    if (!source || source.kind !== 'runtime-context') continue;
    const sections = Array.isArray(source.sections) ? source.sections : [];
    const section = sections.find((entry) => entry && entry.name === sectionName);
    if (!section) continue;
    return { event, source, sections, section, text: messageText(event.data) };
  }
  return null;
}

/** Real assistant text committed in the session events (assistant/message). */
function assistantText(events) {
  const list = Array.isArray(events) ? events : [];
  const parts = [];
  for (const event of list) {
    if (!event || event.type !== 'assistant/message') continue;
    const text = event.data && event.data.message ? messageText(event.data.message) : '';
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function userPromptMessage(request, promptText) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.find((message) => messageText(message).includes(promptText));
}

/**
 * 真实宿主上下文（runtime phase）：服务注册、对话状态机、广播与角色隔离、
 * 全局轮数、失败重试、token 预算、最终发言者校验、停止边界与动态 prompt context。
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实 ctx.reflect');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `真实 Profile 应注册服务 ${SERVICE}（插件加载失败会在此暴露）`);
  for (const method of ['getState', 'reset', 'nextSpeaker', 'submitTurn', 'submitFailure', 'validate', 'transcript']) {
    assert.equal(typeof service[method], 'function', `服务应提供 ${method}()`);
  }

  // 默认发言者顺序与第一发言者由 manager 决定。
  const initial = service.reset();
  assert.deepEqual(initial.config.speakerOrder, DEFAULT_ORDER, '默认顺序应为论文的 5 个 agent');
  assert.equal(initial.status, 'running');
  assert.equal(initial.step, 0);
  assert.equal(initial.cursor, 0);
  assert.equal(initial.config.maxSteps, DEFAULT_ORDER.length);
  const firstDecision = service.nextSpeaker();
  assert.equal(firstDecision.ok, true);
  assert.equal(firstDecision.speaker, 'content-critic');

  // 记录发言：广播给其余所有 agent，并推进 token 记账。
  const output = '疼痛药物泛称须改为具体药物，并核对肾功能剂量';
  const afterFirst = service.submitTurn({ speaker: 'content-critic', output, tokens: 7 });
  assert.equal(afterFirst.step, 1);
  assert.equal(afterFirst.tokensUsed, 7);
  assert.equal(afterFirst.turns.length, 1);
  assert.deepEqual(
    afterFirst.turns[0].broadcast.map((item) => item.recipient),
    ['dynamic-search', 'knowledge-retrieval', 'medication-verification', 'suggestion-summarizer'],
    '发言应广播给除发言者外的全部 agent',
  );
  assert.ok(afterFirst.turns[0].broadcast.every((item) => item.from === 'content-critic' && item.output === output));
  assert.ok(afterFirst.turns[0].broadcast.every((item) => item.recipient !== 'content-critic'), '发言者不得收到自己的广播');
  assert.equal(service.nextSpeaker().speaker, 'dynamic-search');

  // 反例：重复发言者、空输出、非白名单角色都不得改变状态。
  assert.throws(() => service.submitTurn({ speaker: 'content-critic', output: '重复发言' }), /speaker mismatch/);
  assert.throws(() => service.submitTurn({ speaker: 'dynamic-search', output: '   ' }), /non-empty/);
  assert.throws(() => service.submitTurn({ speaker: 'intruder', output: '越权角色' }), /speaker mismatch/);
  assert.equal(service.getState().turns.length, 1, '被拒绝的 turn 不应写入状态');
  assert.equal(service.getState().tokensUsed, 7);

  // 失败重试计数：超过 maxRetriesPerStep 后确定性失败。
  service.reset({ speakerOrder: ['content-critic', 'suggestion-summarizer'], maxSteps: 2, maxRetriesPerStep: 1, tokenBudget: 50 });
  const retry1 = service.submitFailure({ speaker: 'content-critic', reason: 'empty-output' });
  assert.equal(retry1.status, 'running');
  assert.equal(retry1.retries, 1);
  const retry2 = service.submitFailure({ speaker: 'content-critic', reason: 'empty-output' });
  assert.equal(retry2.status, 'failed');
  assert.equal(retry2.stopReason, 'retry-limit-exceeded');
  assert.equal(retry2.failures.length, 2);
  assert.equal(service.nextSpeaker().ok, false);
  assert.equal(service.validate().ok, false);
  assert.match(service.validate().reason, /retry-limit-exceeded/);
  assert.throws(() => service.submitTurn({ speaker: 'content-critic', output: '失败后追加' }), /cannot record turn/);

  // token 预算：超预算 turn 抛错；恰好用尽则确定性终止。
  service.reset({ speakerOrder: ['content-critic', 'suggestion-summarizer'], maxSteps: 2, tokenBudget: 5, maxRetriesPerStep: 0 });
  assert.throws(() => service.submitTurn({ speaker: 'content-critic', output: '超预算', tokens: 6 }), /token budget/);
  const budgetStop = service.submitTurn({ speaker: 'content-critic', output: '用尽预算', tokens: 5 });
  assert.equal(budgetStop.status, 'stopped');
  assert.equal(budgetStop.stopReason, 'token-budget-exhausted');
  assert.equal(service.getState().turns.length, 1);
  assert.equal(service.nextSpeaker().ok, false);

  // 最大步数终止 + 末尾汇总者校验（全局轮数：maxSteps 跨角色累计）。
  service.reset({ speakerOrder: ['content-critic', 'suggestion-summarizer'], maxSteps: 1, tokenBudget: 50 });
  const shortStop = service.submitTurn({ speaker: 'content-critic', output: '仅一步', tokens: 1 });
  assert.equal(shortStop.status, 'stopped');
  assert.equal(shortStop.stopReason, 'max-steps-reached');
  assert.equal(shortStop.cursor, 1);
  assert.equal(service.getState().config.speakerOrder[1], 'suggestion-summarizer', '顺序中仍有未发言者，但全局步数已耗尽');
  assert.equal(service.nextSpeaker().ok, false);
  assert.match(service.nextSpeaker().reason, /stopped/);

  // 全局轮数：3 步上限在 5 角色顺序的中途确定性终止。
  service.reset({ speakerOrder: DEFAULT_ORDER, maxSteps: 3, tokenBudget: 1000 });
  const g1 = service.submitTurn({ speaker: 'content-critic', output: 'g1', tokens: 1 });
  assert.equal(g1.status, 'running');
  const g2 = service.submitTurn({ speaker: 'dynamic-search', output: 'g2', tokens: 1 });
  assert.equal(g2.status, 'running');
  const g3 = service.submitTurn({ speaker: 'knowledge-retrieval', output: 'g3', tokens: 1 });
  assert.equal(g3.status, 'stopped');
  assert.equal(g3.stopReason, 'max-steps-reached');
  assert.equal(g3.step, 3);
  assert.equal(g3.cursor, 3);
  assert.equal(g3.turns.length, 3);
  assert.ok(g3.turns.every((turn) => turn.broadcast.length === DEFAULT_ORDER.length - 1));
  assert.ok(g3.turns.every((turn) => turn.broadcast.every((item) => item.recipient !== turn.speaker)));
  assert.equal(g3.config.speakerOrder[3], 'medication-verification');
  assert.equal(service.nextSpeaker().ok, false);

  // 完整两步对话（含末尾汇总者）通过校验，之后拒绝追加。
  service.reset({ speakerOrder: ['content-critic', 'suggestion-summarizer'], maxSteps: 2, tokenBudget: 50 });
  service.submitTurn({ speaker: 'content-critic', output: '批评意见', tokens: 2 });
  const finalTurn = service.submitTurn({ speaker: 'suggestion-summarizer', output: '最终建议清单', tokens: 3 });
  assert.equal(finalTurn.status, 'stopped');
  assert.equal(finalTurn.stopReason, 'max-steps-reached');
  assert.deepEqual(service.validate(), { ok: true }, '末尾汇总者发言后完成校验应通过');
  assert.match(service.transcript(), /\[step 0\] content-critic: 批评意见/);
  assert.match(service.transcript(), /\[step 1\] suggestion-summarizer: 最终建议清单/);
  assert.equal(service.nextSpeaker().ok, false);
  assert.throws(() => service.submitTurn({ speaker: 'suggestion-summarizer', output: '终止后追加' }), /cannot record turn/);

  // 动态 prompt context：同一注册项在真实 assemble 中读取实时状态；状态变化则文本变化。
  service.reset({ speakerOrder: ['content-critic', 'suggestion-summarizer'], maxSteps: 2, tokenBudget: 100 });
  service.submitTurn({ speaker: 'content-critic', output: '需补充具体抗凝药名', tokens: 9 });
  const runningAssembly = await ctx.systemPrompt.assemble({});
  const runningContext = (runningAssembly && runningAssembly.contexts ? runningAssembly.contexts : [])
    .find((entry) => entry.name === CONTEXT);
  assert.ok(runningContext, `真实提示组装应包含动态上下文 ${CONTEXT}`);
  assert.match(runningContext.text, /Status: running/);
  assert.equal(lineValue(runningContext.text, 'Next speaker:'), 'suggestion-summarizer');
  assert.match(runningContext.text, /Tokens used: 9\/100/);
  assert.match(runningContext.text, /\[step 0\] content-critic: 需补充具体抗凝药名/);
  assert.equal(lineValue(runningContext.text, 'Step:'), '1/2');

  service.submitTurn({ speaker: 'suggestion-summarizer', output: '最终清单', tokens: 4 });
  const stoppedAssembly = await ctx.systemPrompt.assemble({});
  const stoppedContext = (stoppedAssembly && stoppedAssembly.contexts ? stoppedAssembly.contexts : [])
    .find((entry) => entry.name === CONTEXT);
  assert.ok(stoppedContext, '终止后仍应组装同一动态上下文');
  assert.match(stoppedContext.text, /Status: stopped \(max-steps-reached\)/);
  assert.equal(lineValue(stoppedContext.text, 'Next speaker:'), 'none (dialogue is stopped)');
  assert.match(stoppedContext.text, /\[step 1\] suggestion-summarizer: 最终清单/);
  assert.notEqual(runningContext.text, stoppedContext.text, '动态上下文须随 manager 状态变化，而非静态提示');

  // 复位的动态上下文回到 running 且默认顺序；不把活动 Profile 留在终止状态。
  const resetState = service.reset();
  assert.equal(resetState.status, 'running');
  assert.deepEqual(resetState.config.speakerOrder, DEFAULT_ORDER);
}

/**
 * 真实 Agent 回合（integration phase）：manager 的 nextSpeaker 决策实际决定下一次
 * 角色 DSH 回合，真实模型输出回写为 manager 状态，最大步数终止阻止第三次角色调用；
 * 宿主按 source.kind=runtime-context / form=snapshot / sections 物化上下文。
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实 ctx.reflect');
  assert.equal(typeof runTask, 'function', '需要真实 runTask（真实 Agent 回合与 determinism）');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `真实 Profile 应注册服务 ${SERVICE}`);

  // 非默认顺序：若实际 DSH 回合的角色跟随 manager 状态，则第一回合必须是
  // dynamic-search（而非默认的 content-critic）。
  const ORDER = ['dynamic-search', 'suggestion-summarizer'];
  const MAX_STEPS = 2;
  const tokenBudget = 1000;
  const resetState = service.reset({ speakerOrder: ORDER, maxSteps: MAX_STEPS, tokenBudget, maxRetriesPerStep: 1 });
  assert.equal(resetState.status, 'running');
  assert.equal(resetState.step, 0);
  assert.deepEqual(resetState.config.speakerOrder, ORDER);

  let dispatched = 0;
  const dispatchedRoles = [];
  const recordedOutputs = [];
  const snapshotTexts = [];

  async function dispatchFromManager(instruction, responseText) {
    const decision = service.nextSpeaker();
    assert.equal(decision.ok, true, `第 ${dispatched} 步 manager 应选出唯一发言者`);
    const speaker = decision.speaker;
    assert.equal(speaker, ORDER[dispatched], 'manager 决策必须遵循 speakerOrder');

    const promptText = `[orchestration role=${speaker}] ${instruction}`;
    let beforeState = null;
    const task = await runTask({
      prompt: promptText,
      responses: [responseText],
      before: async (agent) => {
        assert.ok(agent && agent.session, 'before 应收到真实 Agent 句柄');
        beforeState = service.getState();
        assert.equal(beforeState.status, 'running');
        assert.equal(beforeState.step, dispatched);
        assert.equal(service.nextSpeaker().speaker, speaker, '发起的角色必须等于 manager 当前决策');
      },
      after: (agent, { requests, events }) => {
        assert.ok(agent && agent.session, 'after 应收到真实 Agent 句柄');
        assert.ok(Array.isArray(requests) && requests.length >= 1, '真实 DSH 回合必须产生模型请求');
        const request = requests[requests.length - 1];
        assert.ok(Array.isArray(request.messages) && request.messages.length > 0);

        // 真实模型请求按 manager 决策携带角色；真实用户输入与宿主上下文分开。
        const roleMessage = userPromptMessage(request, `[orchestration role=${speaker}]`);
        assert.ok(roleMessage, '真实模型请求必须携带 manager 选出的角色');
        assert.notEqual(roleMessage.source && roleMessage.source.kind, 'runtime-context', '真实用户输入不得与 runtime context 混同');
        assert.ok(Array.isArray(roleMessage.content), '真实消息正文应为内容块数组');
        assert.ok(roleMessage.content.some((block) => block && block.type === 'text' && block.text.includes(promptText)));

        // 完整原生回合事件。
        const types = new Set((events || []).map((event) => event && event.type));
        for (const required of ['turn/start', 'step/start', 'user/message', 'assistant/message', 'turn/end']) {
          assert.ok(types.has(required), `真实回合应包含 ${required} 事件`);
        }
        const userEvents = (events || []).filter((event) => event && event.type === 'user/message');
        assert.ok(
          userEvents.some((event) => event.data && event.data.source && event.data.source.kind !== 'runtime-context'
            && messageText(event.data).includes(promptText)),
          '真实用户输入应作为独立 user/message 记录',
        );

        // 宿主上下文物化：source.kind / form / sections，不依赖固定的英文代理词。
        const snapshot = findRuntimeSnapshot(events, CONTEXT);
        assert.ok(snapshot, `会话事件应把 ${CONTEXT} 物化为 source.kind=runtime-context`);
        assert.equal(snapshot.source.form, 'snapshot', '运行时上下文以 snapshot 形式物化');
        assert.ok(Array.isArray(snapshot.source.sections), 'snapshot 必须带命名 section 归属');
        assert.equal(snapshot.section.name, CONTEXT);
        assert.equal(typeof snapshot.section.text, 'string');
        assert.ok(snapshot.section.text.startsWith(MARKER), '插件 section 自带文本，不依赖宿主代理词');
        assert.match(snapshot.text, /The following information describes your current session:/, '宿主按当前 SDK 契约封装快照');
        assert.ok(snapshot.text.includes(snapshot.section.text), '宿主逐字物化插件 section');
        assert.equal(snapshot.text.split(MARKER).length - 1, 1, '单个快照只携带一份 manager 贡献');

        // 决策因果：本回合请求里的 Next speaker 就是发起本回合的角色。
        assert.equal(lineValue(snapshot.section.text, 'Next speaker:'), speaker, 'Next speaker 必须决定实际发起的角色');
        assert.equal(lineValue(snapshot.section.text, 'Status:'), 'running');
        assert.equal(lineValue(snapshot.section.text, 'Step:'), `${dispatched}/${MAX_STEPS}`);
        const modelSnapshot = request.messages.find((message) => messageText(message).includes(snapshot.section.text));
        assert.ok(modelSnapshot, '真实模型请求必须包含被物化的插件 section');

        if (dispatched > 0) {
          assert.ok(snapshot.section.text.includes(`[step 0] ${ORDER[0]}: `), '上一发言者输出必须广播进下一角色的真实请求');
          assert.ok(snapshot.section.text.includes(recordedOutputs[0]), '广播内容必须是上一回合真实模型输出');
        } else {
          assert.ok(snapshot.section.text.includes('No turns recorded yet.'));
        }
        snapshotTexts.push(snapshot.text);
      },
    });

    assert.ok(task && Array.isArray(task.requests) && task.requests.length >= 1);
    assert.ok(Array.isArray(task.events) && task.events.length > 0);
    const assistant = assistantText(task.events);
    assert.ok(assistant.includes(responseText), '确定性模型输出应成为真实 assistant/message');
    const output = assistant.trim();
    assert.ok(output.length > 0);

    // 真实输出回写 manager 状态，并作为下一步广播内容。
    const next = service.submitTurn({ speaker, output, tokens: 9 });
    assert.equal(next.step, dispatched + 1);
    const recorded = next.turns[next.turns.length - 1];
    assert.equal(recorded.speaker, speaker);
    assert.equal(recorded.output, output);
    assert.deepEqual(recorded.broadcast.map((item) => item.recipient), ORDER.filter((item) => item !== speaker));
    assert.ok(recorded.broadcast.every((item) => item.from === speaker && item.output === output));

    dispatched += 1;
    dispatchedRoles.push(speaker);
    recordedOutputs.push(output);
    return task;
  }

  const task1 = await dispatchFromManager('检索支撑该 order set 建议的最新证据。', 'dynamic-search 检索：需补充具体抗凝药物名与最新指南。');
  assert.ok(task1.requests.length >= 1);
  assert.equal(dispatched, 1);
  assert.equal(service.nextSpeaker().speaker, 'suggestion-summarizer', '下一角色由 manager 状态决定，而不是调用方硬编码');

  const task2 = await dispatchFromManager('综合上一角色广播的检索结果，生成最终建议清单。', 'suggestion-summarizer 汇总：增加阿哌沙班作为替代抗凝选项。');
  assert.ok(task2.requests.length >= 1);
  assert.equal(dispatched, 2);
  assert.deepEqual(dispatchedRoles, ORDER, '两次真实 DSH 回合的角色必须来自 manager 决策');
  assert.ok(Array.isArray(task2.requests[task2.requests.length - 1].messages) && task2.requests[task2.requests.length - 1].messages.length > 0);

  const stoppedState = service.getState();
  assert.equal(stoppedState.status, 'stopped');
  assert.equal(stoppedState.stopReason, 'max-steps-reached');
  assert.equal(stoppedState.step, MAX_STEPS);
  assert.deepEqual(service.validate(), { ok: true }, '末尾汇总者发言后完成校验应通过');
  assert.ok(service.transcript().includes(`[step 0] ${ORDER[0]}: ${recordedOutputs[0]}`));
  assert.ok(service.transcript().includes(`[step 1] ${ORDER[1]}: ${recordedOutputs[1]}`));

  // 最大步数终止：不再发起第三个角色回合。
  const blocked = service.nextSpeaker();
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /stopped/);
  assert.equal(dispatched, 2, '最大步数终止必须阻止第三个角色 DSH 回合');
  assert.throws(() => service.submitTurn({ speaker: ORDER[1], output: '终止后继续' }), /cannot record turn/);
  assert.equal(service.getState().turns.length, 2);

  // 终止状态同样物化进真实模型请求；这是观察回合，不是角色调度。
  let postStopSnapshot = null;
  const observation = await runTask({
    prompt: '报告当前编排是否已终止，以及是否还有下一位发言者。',
    responses: ['编排已按最大步数终止，没有下一位发言者。'],
    before: async (agent) => {
      assert.ok(agent && agent.session, 'before 应收到真实 Agent 句柄');
      assert.equal(service.nextSpeaker().ok, false, '终止后 manager 不得再选出角色');
    },
    after: (agent, { requests, events }) => {
      assert.ok(agent && agent.session);
      assert.ok(Array.isArray(requests) && requests.length >= 1);
      const snapshot = findRuntimeSnapshot(events, CONTEXT);
      assert.ok(snapshot, '终止状态仍应物化进真实模型请求');
      assert.equal(snapshot.source.kind, 'runtime-context');
      assert.equal(snapshot.source.form, 'snapshot');
      assert.ok(snapshot.section.text.includes(`[step 1] ${ORDER[1]}: `));
      assert.equal(lineValue(snapshot.section.text, 'Status:'), 'stopped (max-steps-reached)');
      assert.equal(lineValue(snapshot.section.text, 'Next speaker:'), 'none (dialogue is stopped)');
      assert.equal(lineValue(snapshot.section.text, 'Step:'), `${MAX_STEPS}/${MAX_STEPS}`);
      const prompt = userPromptMessage(requests[requests.length - 1], '报告当前编排是否已终止');
      assert.ok(prompt, '观察回合的输入也应保留');
      assert.notEqual(prompt.source && prompt.source.kind, 'runtime-context');
      postStopSnapshot = snapshot.text;
    },
  });
  assert.ok(observation && Array.isArray(observation.requests) && observation.requests.length >= 1);
  assert.ok(postStopSnapshot, '终止状态观察回合应真实执行');
  assert.notEqual(snapshotTexts[0], postStopSnapshot, '上下文由 manager 状态驱动，不是静态提示');
  assert.equal(dispatched, 2, '观察回合不得被计为角色调度');

  service.reset();
}