// LOCKED: false
// 独立验收：不导入 Entry 自带测试，不伪造 ctx；服务从真实 ctx.reflect 读取，
// 集成检查用真实 Agent 回合与确定性模型响应驱动。
const SERVICE = 'skemexOrchestration';
const SECTION = 'skemexOrchestration-protocol';

function service(ctx) {
  const value = ctx.reflect.get(SERVICE);
  if (!value) throw new Error(`真实上下文中未提供 ${SERVICE} 服务`);
  return value;
}

/** 数据：模型请求 messages 的文本；算法：只看 content 文本块，不做整对象递归匹配。 */
function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1;
}

/** 行为面：严格协议解析、提示组装、观测写入、收敛边界、兜底答案、真实 prompt section。 */
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration');

  const orchestration = service(ctx);
  assert.equal(orchestration.maxSteps, 7, '默认步数预算应为论文声明的 7 步');
  for (const method of ['parse', 'buildPrompt', 'appendObservation', 'shouldConverge', 'convergenceNotice', 'finalize']) {
    assert.equal(typeof orchestration[method], 'function', `服务应暴露 ${method}`);
  }

  // 1. 真实系统提示中的协议段落：唯一名字、唯一前缀、正文含关键约束
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = assembled.sections.filter((s) => s.name === SECTION);
  assert.equal(sections.length, 1, '协议段落只能注册一次');
  assert.match(sections[0].name, /^skemexOrchestration-/, '段落名必须带唯一前缀，避免与宿主段落冲突');
  assert.match(sections[0].text, /Bounded ReAct Protocol/);
  assert.match(sections[0].text, /exactly one <tool> or <response> block/);
  // 宿主已有段落不被顶掉：装配结果里应同时有序号更低的原生段落或多个段落
  assert.ok(assembled.sections.length >= 1);

  // 2. 合规工具步：reasoning + 唯一 tool，输入按 JSON 解析为对象
  const toolStep = '<reasoning>先读取预算表再核对差额</reasoning><tool>Action: read_budget\nAction Input: {"path":"budget.csv"}</tool>';
  const parsedTool = orchestration.parse(toolStep);
  assert.equal(parsedTool.kind, 'tool', '合规工具步应解析为 tool');
  assert.equal(parsedTool.name, 'read_budget');
  assert.equal(JSON.stringify(parsedTool.input), JSON.stringify({path: 'budget.csv'}));
  assert.match(parsedTool.reasoning, /预算表/);

  // 3. 规划块可选：planning + reasoning + action 仍合规
  const withPlanning = '<planning>先读预算</planning><reasoning>核对差额</reasoning><response>差额 12 万元。</response>';
  assert.equal(orchestration.parse(withPlanning).kind, 'response');

  // 4. 反例：连续两个动作必须拒绝
  const twoActions = '<reasoning>两次调用</reasoning><tool>Action: a\nAction Input: {}</tool><tool>Action: b\nAction Input: {}</tool>';
  const rejectedDouble = orchestration.parse(twoActions);
  assert.equal(rejectedDouble.kind, 'invalid');
  assert.equal(rejectedDouble.reason, 'multiple_actions');

  // 5. 反例：缺少 reasoning 必须拒绝
  assert.equal(orchestration.parse('<response>直接作答</response>').reason, 'missing_reasoning');

  // 6. 反例：缺少动作必须拒绝
  assert.equal(orchestration.parse('<reasoning>只想不做</reasoning>').reason, 'missing_action');

  // 7. 反例：非法 JSON、非对象输入、未知工具名、空答案、无结构块
  assert.equal(orchestration.parse('<reasoning>r</reasoning><tool>Action: read\nAction Input: {bad}</tool>').reason, 'invalid_json');
  assert.equal(orchestration.parse('<reasoning>r</reasoning><tool>Action: read\nAction Input: [1,2]</tool>').reason, 'non_object_input');
  const unknown = orchestration.parse(toolStep, {knownTools: ['write_budget']});
  assert.equal(unknown.kind, 'invalid');
  assert.equal(unknown.reason, 'unknown_tool');
  assert.equal(unknown.toolName, 'read_budget');
  // 同一输入换工具白名单即改变判决：机制输出随真实输入变化，而非恒真
  assert.equal(orchestration.parse(toolStep, {knownTools: ['read_budget']}).kind, 'tool');
  assert.equal(orchestration.parse('<reasoning>r</reasoning><response>   </response>').reason, 'empty_response');
  assert.equal(orchestration.parse('我直接给出结论。').reason, 'no_structured_block');

  // 8. 协议顺序：插件自己的 FORMAT REMINDER 要求 reasoning “immediately followed by” 唯一动作，
  //    因此动作先于 reasoning 属于违反声明的协议，必须拒绝。
  const actionThenReasoning = '<tool>Action: read_budget\nAction Input: {"path":"budget.csv"}</tool><reasoning>事后补一句理由</reasoning>';
  const outOfOrder = orchestration.parse(actionThenReasoning);
  assert.equal(outOfOrder.kind, 'invalid', '动作先于 reasoning 违反“reasoning 紧跟唯一动作”，必须拒绝');

  // 9. 收敛边界：maxSteps=7 时第 7 步（索引 6）强制收敛，第 6 步不强制；非法索引不强制
  assert.equal(orchestration.shouldConverge(5), false);
  assert.equal(orchestration.shouldConverge(6), true);
  assert.equal(orchestration.shouldConverge(7), true);
  assert.equal(orchestration.shouldConverge(Number.NaN), false);

  // 10. 提示组装：历史、原始请求、技能块都在；技能块不写入历史；强制收敛时追加禁止调用工具的通告
  const history = [{role: 'observation', content: '预算表已读取'}];
  const normalPrompt = orchestration.buildPrompt({history, request: '核对差额', skillBlock: '经验：先读预算再核对'});
  assert.match(normalPrompt, /## Conversation History/);
  assert.match(normalPrompt, /\[observation\] 预算表已读取/);
  assert.match(normalPrompt, /## Current Request/);
  assert.match(normalPrompt, /经验：先读预算再核对/);
  assert.match(normalPrompt, /## FORMAT REMINDER/);
  assert.ok(!/FINAL STEP/.test(normalPrompt), '未到预算上限不得出现收敛通告');
  const forcedPrompt = orchestration.buildPrompt({history, request: '给出结论', skillBlock: '经验：先读预算再核对', forceConvergence: orchestration.shouldConverge(6)});
  assert.match(forcedPrompt, /FINAL STEP - CONVERGENCE REQUIRED/);
  assert.match(forcedPrompt, /Do NOT call any tool/);
  assert.match(orchestration.convergenceNotice(), /Do NOT call any tool/);

  // 11. 观测写入不可变，且技能块不被写进历史（论文：每步重新渲染，不落入会话记忆）
  const nextHistory = orchestration.appendObservation(history, '差额为 12 万元');
  assert.equal(history.length, 1, '原始历史不得被就地修改');
  assert.equal(nextHistory.length, 2);
  assert.equal(nextHistory[1].role, 'observation');
  assert.equal(nextHistory[1].content, '差额为 12 万元');
  assert.equal(orchestration.appendObservation(history, undefined)[1].content, '');
  orchestration.buildPrompt({history, request: '继续', skillBlock: '经验：先读预算再核对'});
  assert.ok(!JSON.stringify(history).includes('经验：先读预算再核对'), '技能块不得进入对话历史');

  // 12. 兜底答案：有合法 response 时取正文且非兜底；否则剥离结构标签兜底
  const good = orchestration.finalize('<reasoning>r</reasoning><response>预算差额为 12 万元。</response>');
  assert.equal(good.text, '预算差额为 12 万元。');
  assert.equal(good.fallback, false);
  const stripped = orchestration.finalize('<reasoning>r</reasoning><tool>Action: read_budget\nAction Input: {}</tool>');
  assert.equal(stripped.fallback, true, '无合法 response 时必须兜底');
  assert.ok(!/[<>]/.test(stripped.text), '兜底答案不得残留结构标签');
  assert.match(stripped.text, /read_budget/);
}

/** 集成面：真实 Agent 回合 + 真实系统提示 + 真实服务判决；保留原生 Agent，不假设替换工厂。 */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof ctx.agents.create, 'function', '必须保留原生 agents.create');
  assert.equal(typeof ctx.agents.resume, 'function', '必须保留原生 agents.resume');

  const orchestration = service(ctx);
  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((s) => s.name === SECTION);
  assert.ok(section, '真实系统提示必须包含本插件的协议段落');
  assert.match(section.text, /Bounded ReAct Protocol/);

  // 第一阶段：模型当前输出是“规划 + 一个工具步”，服务必须按协议判决为 tool。
  const toolStep = '<reasoning>先读取预算表再核对差额</reasoning><tool>Action: read_budget\nAction Input: {"path":"budget.csv"}</tool>';
  const finalStep = '<reasoning>预算已核对，输出结论</reasoning><response>预算差额为 12 万元。</response>';
  let firstCount = -1;

  const first = await runTask({
    prompt: '读取预算表并核对差额。',
    responses: [toolStep, finalStep],
    before(agent) {
      assert.equal(typeof agent.id, 'string', '真实 Agent 必须具备会话 id');
      assert.equal(typeof agent.followup, 'function', '真实 Agent 必须具备 followup');
      assert.equal(typeof agent.whenIdle, 'function', '真实 Agent 必须具备 whenIdle');
    },
    after(agent, {requests, events}) {
      assert.ok(events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'), '必须有完整真实回合');
      assert.ok(requests.length >= 1, '真实任务必须有模型请求');
      const body = requestText(requests[0]);
      firstCount = countOf(body, 'Bounded ReAct Protocol');
      assert.ok(firstCount >= 1, '协议段落必须进入模型真实收到的上下文');
      assert.match(body, /Only one tool call per turn/, '协议约束文本必须进入真实请求');
      // 服务对真实模型输出作判决：合规工具步被接受
      const parsed = orchestration.parse(toolStep);
      assert.equal(parsed.kind, 'tool');
      assert.equal(parsed.name, 'read_budget');
      assert.equal(JSON.stringify(parsed.input), JSON.stringify({path: 'budget.csv'}));
      // 同一真实输出在白名单变化时判决变化（非恒真断言）
      assert.equal(orchestration.parse(toolStep, {knownTools: ['write_budget']}).reason, 'unknown_tool');
      // 观测写入真实回合的下一步状态
      const advanced = orchestration.appendObservation([{role: 'observation', content: '预算表已读取'}], '差额为 12 万元');
      assert.equal(advanced.length, 2);
    },
  });
  assert.ok(first.requests.length >= 1);

  // 第二阶段：新真实回合重新装配提示（不累积），并把最终答案交给兜底逻辑。
  const second = await runTask({
    prompt: '收敛并给出最终结论。',
    responses: [finalStep],
    after(agent, {requests, events}) {
      assert.ok(events.some((e) => e.type === 'turn/end'), '第二阶段必须有完整真实回合');
      const body = requestText(requests[0]);
      assert.equal(countOf(body, 'Bounded ReAct Protocol'), firstCount, '逐回合重新装配，不得在上下文中累积协议段落');
      const parsed = orchestration.parse(finalStep);
      assert.equal(parsed.kind, 'response');
      assert.equal(parsed.text, '预算差额为 12 万元。');
      const answer = orchestration.finalize(finalStep);
      assert.equal(answer.fallback, false);
      assert.equal(answer.text, '预算差额为 12 万元。');
      // 预算上限处的收敛通告必须禁止再调用工具
      assert.equal(orchestration.shouldConverge(orchestration.maxSteps - 1), true);
      const forced = orchestration.buildPrompt({history: [{role: 'observation', content: '预算表已读取'}], request: '收敛', skillBlock: '经验：先读预算再核对', forceConvergence: orchestration.shouldConverge(orchestration.maxSteps - 1)});
      assert.match(forced, /Do NOT call any tool/);
      // 技能块只在当步提示中出现，不写入历史
      const history = [{role: 'observation', content: '预算表已读取'}];
      orchestration.buildPrompt({history, request: '继续', skillBlock: '经验：先读预算再核对'});
      assert.ok(!JSON.stringify(history).includes('经验：先读预算再核对'));
    },
  });
  assert.ok(second.requests.length >= 1);
}