// LOCKED: false
/**
 * 独立验收（repair-40 纠正版）：两阶段有界流行病学编排器。
 *
 * 论文依据：
 *  - §4.2 / Algorithm 1 第 4–8 行：流图生成 → 结构验证 → 结构化问题回注 → 重新生成，
 *    验证通过（PASS）后才进入阶段二；阶段一不通过不得生成/执行代码。
 *  - §4.3 / Algorithm 1 第 10–16 行：代码生成 → 执行 → 捕获完整错误轨迹并回注 → 改写重试，
 *    固定重试上限（bounded retries），耗尽即报告而非静默重试。
 *  - §4.4/§4.5：校准与 V&V 的 PASS/WARN/FAIL 三态（本 Entry 以可选校准钩子
 *    的 validated / validation-failed / validation-error 三态映射）。
 *
 * 本 Entry 只声明“扩展服务 + 提示段”，不替换 AgentFactory / ReAct 循环，因此：
 *  - runtimeCheck：真实 ctx 中已注册的服务与真实 systemPrompt.assemble；验证三件事——
 *    (a) 阶段一第二轮 PASS 且阶段二给出合法处理器时，完整 pipeline 成功并同时可读 graphStage；
 *    (b) 阶段一预算耗尽时阶段二绝不会被调用；
 *    (c) 阶段二真实失败的错误轨迹进入下一轮代码生成提示，执行异常/返回值失败分别记录；
 *    另覆盖预算上限、验证三态、确定性、反馈长度上界与非法依赖反例。
 *  - integrationCheck：全新真实 Profile 中一个真实 Agent 回合；服务调用驱动真实原生 bash
 *    脚本。首次流图验证真实非零退出、修正后真实通过；首次代码执行真实 SyntaxError 退出、
 *    错误轨迹回注后第二次真实执行成功；持续失败时在真实预算处停止并保留每次失败证据。
 *    同时核对插件提示段进入该回合模型可见上下文且单请求内不重复。
 *
 * 不硬编码 Entry ID / hash，不扫描 user-inventory，不导入旧源码纯函数。
 */

const SERVICE_KEY = 'epiAgentOrchestrator';
const SERVICE_CANDIDATES = [SERVICE_KEY, 'epi-agent-orchestrator'];
const SECTION = 'epi-agent-orchestrator/plan';
const SECTION_MARK = 'Two-stage bounded orchestration is available as service';

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function countOf(haystack, needle) {
  if (typeof haystack !== 'string' || needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function resolveService(ctx, assert) {
  for (const key of SERVICE_CANDIDATES) {
    let value;
    try {
      value = ctx.reflect.get(key);
    } catch {
      value = undefined;
    }
    if (value && typeof value.run === 'function') return { key, service: value };
  }
  assert.ok(false, `真实 profile 中未注册编排服务（尝试：${SERVICE_CANDIDATES.join(', ')}）`);
  return null;
}

function findSection(assembly) {
  const sections = Array.isArray(assembly && assembly.sections) ? assembly.sections : [];
  return sections.find((section) => section && section.name === SECTION) || null;
}

function jsonEqual(assert, actual, expected, label) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), label);
}

function uniqueRunId(label) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 只声明 orchestration 角色');
  const { service } = resolveService(ctx, assert);
  assert.equal(typeof service.run, 'function', '服务必须暴露 run(deps, options)');
  assert.equal(typeof service.getRun, 'function', '服务必须暴露 getRun(runId)');
  assert.equal(typeof service.listRuns, 'function', '服务必须暴露 listRuns()');

  const limits = service.limits && typeof service.limits === 'object' ? service.limits : {};
  const maxGraph = limits.maxGraphAttempts;
  const maxCode = limits.maxCodeAttempts;
  const maxFeedback = limits.maxFeedbackChars;
  assert.ok(Number.isInteger(maxGraph) && maxGraph >= 2, `maxGraphAttempts 至少允许一次重试，实际 ${maxGraph}`);
  assert.ok(Number.isInteger(maxCode) && maxCode >= 2, `maxCodeAttempts 至少允许一次重试，实际 ${maxCode}`);
  assert.ok(Number.isInteger(maxFeedback) && maxFeedback >= 1, `maxFeedbackChars 应为正整数，实际 ${maxFeedback}`);

  // 0) 真实宿主提示装配：插件声明的计划段必须出现且只出现一次。
  const assembly = await ctx.systemPrompt.assemble({});
  const section = findSection(assembly);
  assert.ok(section, `真实 systemPrompt 装配中应包含 ${SECTION}`);
  const sectionText = typeof section.text === 'function' ? section.text({}) : section.text;
  assert.ok(typeof sectionText === 'string' && sectionText.includes(SECTION_MARK),
    '提示段正文应说明存在两阶段有界编排服务');
  assert.match(sectionText, /Stage 1/i);
  assert.match(sectionText, /Stage 2/i);

  // 1) 阶段一第二轮 PASS + 阶段二合法处理器：完整 pipeline 成功，且 graphStage 可独立读取。
  //    纠正旧检查“图第二轮 PASS 却让代码阶段故意抛异常并要求顶层 ok=true”的自相矛盾：
  //    此处阶段二给的是合法可执行处理器，因此顶层 ok=true 与 stopReason=code-executed 可同时成立。
  const graphPrompts = [];
  const codePrompts = [];
  const graphPassed = { nodes: ['S', 'E', 'I', 'R'], transitions: ['S->E', 'E->I', 'I->R', 'I->D'] };
  const successRunId = uniqueRunId('runtime-success');
  const success = await service.run(
    {
      async generateGraph({ attempt, prompt, feedback }) {
        graphPrompts.push({ attempt, prompt, feedbackCount: feedback.length });
        return attempt === 1
          ? { nodes: ['S', 'E', 'I', 'R'], transitions: ['S->E', 'E->I', 'I->R', 'R->D'] }
          : graphPassed;
      },
      async verifyGraph({ graph }) {
        const transitions = Array.isArray(graph.transitions) ? graph.transitions : [];
        const bad = transitions.filter((t) => t === 'R->D' || t === 'S->R');
        return bad.length > 0
          ? { ok: false, issues: ['invalid transition: ' + bad.join(',')] }
          : { ok: true };
      },
      async generateCode({ attempt, prompt, graph }) {
        codePrompts.push({ attempt, prompt, nodes: graph && graph.nodes });
        return `sim-v${attempt}`;
      },
      async executeCode({ attempt }) {
        if (attempt === 1) return { ok: false, error: new Error('SyntaxError: unexpected token') };
        if (attempt === 2) throw new Error('solver diverged: negative I(t)');
        return { ok: true, result: { loss: 0.02, states: ['S', 'E', 'I', 'R'] } };
      },
    },
    { runId: successRunId, graphPrompt: '阶段一基线提示', codePrompt: '阶段二基线提示' },
  );

  assert.equal(success.ok, true, '阶段一第二轮 PASS 且阶段二执行成功时完整 pipeline 应成功');
  assert.equal(success.stopReason, 'code-executed');
  assert.equal(success.graphStage.ok, true, 'graphStage 应可独立读取其成功状态');
  assert.equal(success.graphStage.stopReason, 'graph-verified');
  assert.equal(success.graphStage.attempts.length, 2, '图 PASS 后不得继续重生成');
  jsonEqual(assert, success.graphStage.attempts.map((a) => a.status), ['rejected', 'verified'], '阶段一尝试轨迹');
  jsonEqual(assert, success.graphStage.attempts[0].issues, ['invalid transition: R->D'], '结构化验证问题原样保留');
  jsonEqual(assert, success.graphStage.graph, graphPassed, 'PASS 的流图应随 graphStage 返回');

  assert.equal(graphPrompts.length, 2);
  assert.equal(graphPrompts[0].prompt, '阶段一基线提示', '首轮不得预置验证反馈');
  assert.ok(graphPrompts[1].prompt.includes('invalid transition: R->D'), '验证问题必须进入下一轮流图提示');
  assert.ok(graphPrompts[1].prompt.includes('--- verification feedback ---'), '反馈应使用可识别分隔段');
  assert.ok(graphPrompts[1].feedbackCount >= 1, '生成器应收到结构化反馈数组');

  assert.equal(success.codeStage.ok, true);
  assert.equal(success.codeStage.attempts.length, 3, '两次失败后第三次执行成功');
  jsonEqual(assert, success.codeStage.attempts.map((a) => a.status),
    ['execution-failed', 'execution-error', 'executed'], '阶段二需区分执行失败与执行异常');
  assert.equal(success.codeStage.attempts[0].error.stage, 'code');
  assert.ok(typeof success.codeStage.attempts[0].error.stack === 'string', '错误记录保留可选堆栈');
  jsonEqual(assert, success.codeStage.result, { loss: 0.02, states: ['S', 'E', 'I', 'R'] }, '成功结果原样返回');
  assert.ok(codePrompts[1].prompt.includes('SyntaxError'), '执行失败的错误轨迹必须回注');
  assert.ok(codePrompts[2].prompt.includes('solver diverged: negative I(t)'), '执行异常同样回注');
  jsonEqual(assert, codePrompts[0].nodes, ['S', 'E', 'I', 'R'], '代码生成器应收到已验证流图');
  assert.ok(service.getRun(successRunId), '运行记录可按 runId 取回');
  assert.ok(service.listRuns().includes(successRunId));

  // 2) 阶段一预算耗尽：绝不进入阶段二，生成/执行调用次数为 0。
  let codeTouched = 0;
  const graphExhaustedRunId = uniqueRunId('runtime-graph-exhausted');
  const graphExhausted = await service.run(
    {
      async generateGraph() {
        return { nodes: [] };
      },
      async verifyGraph() {
        return { ok: false, issues: ['always invalid: missing exposed compartment'] };
      },
      async generateCode() {
        codeTouched += 1;
        throw new Error('阶段一未通过时不得进入代码生成');
      },
      async executeCode() {
        codeTouched += 1;
        throw new Error('阶段一未通过时不得执行代码');
      },
    },
    { runId: graphExhaustedRunId },
  );
  assert.equal(graphExhausted.ok, false);
  assert.equal(graphExhausted.stopReason, 'graph-budget-exhausted');
  assert.equal(graphExhausted.graphStage.ok, false);
  assert.equal(graphExhausted.graphStage.attempts.length, maxGraph, `图生成次数应恰好等于预算 ${maxGraph}`);
  assert.equal(graphExhausted.graphStage.graph, null);
  assert.equal(graphExhausted.codeStage, null, '阶段一耗尽后不得有代码阶段');
  assert.equal(codeTouched, 0, '阶段一失败时不得调用代码生成或执行');

  // 3) 阶段二预算耗尽：每次都是真实执行失败，次数等于预算，不得静默超限或报成功。
  let codeRunCalls = 0;
  const codeExhaustedRunId = uniqueRunId('runtime-code-exhausted');
  const codeExhausted = await service.run(
    {
      async generateGraph() {
        return { nodes: ['S', 'E', 'I', 'R'] };
      },
      async verifyGraph() {
        return { ok: true };
      },
      async generateCode() {
        return 'sim';
      },
      async executeCode() {
        codeRunCalls += 1;
        return { ok: false, error: 'compile error: unexpected token' };
      },
    },
    { runId: codeExhaustedRunId },
  );
  assert.equal(codeExhausted.ok, false);
  assert.equal(codeExhausted.stopReason, 'code-budget-exhausted');
  assert.equal(codeRunCalls, maxCode, `执行次数应恰好等于预算 ${maxCode}`);
  assert.equal(codeExhausted.codeStage.attempts.length, maxCode);
  assert.equal(codeExhausted.codeStage.result, null, '耗尽时失败阶段不得携带结果');
  assert.ok(codeExhausted.codeStage.attempts.every((a) => a.status === 'execution-failed'));

  // 4) 校准/V&V 三态：validated、validation-failed、validation-error 互斥且原因准确。
  const successfulBase = {
    async generateGraph() {
      return { nodes: ['S'] };
    },
    async verifyGraph() {
      return { ok: true };
    },
    async generateCode() {
      return 'sim';
    },
    async executeCode() {
      return { ok: true, result: { loss: 1.5 } };
    },
  };
  const validationFailed = await service.run(
    {
      ...successfulBase,
      async calibrateAndValidate({ graph, code, result }) {
        assert.ok(graph && graph.nodes.length === 1 && code === 'sim' && result && result.loss === 1.5,
          '校准钩子应收到流图、代码与执行结果');
        return { ok: false, issues: ['mass imbalance: S+E+I+R != N'] };
      },
    },
    { runId: uniqueRunId('runtime-validation-failed') },
  );
  assert.equal(validationFailed.ok, false);
  assert.equal(validationFailed.stopReason, 'validation-failed');
  jsonEqual(assert, validationFailed.validation.issues, ['mass imbalance: S+E+I+R != N']);

  const validationThrew = await service.run(
    {
      ...successfulBase,
      async calibrateAndValidate() {
        throw new Error('calibration diverged');
      },
    },
    { runId: uniqueRunId('runtime-validation-error') },
  );
  assert.equal(validationThrew.ok, false);
  assert.equal(validationThrew.stopReason, 'validation-error');
  assert.equal(validationThrew.validation.error.message, 'calibration diverged');

  const validated = await service.run(
    {
      ...successfulBase,
      async calibrateAndValidate() {
        return { ok: true };
      },
    },
    { runId: uniqueRunId('runtime-validated') },
  );
  assert.equal(validated.ok, true);
  assert.equal(validated.stopReason, 'validated');

  // 5) 确定性：相同脚本两次运行产生相同尝试轨迹与相同提示序列。
  const scripted = () => {
    const prompts = [];
    return {
      prompts,
      deps: {
        async generateGraph({ attempt, prompt }) {
          prompts.push(prompt);
          return { attempt };
        },
        async verifyGraph({ attempt }) {
          return attempt === 1 ? { ok: false, issues: ['dup state'] } : { ok: true };
        },
        async generateCode() {
          return 'sim';
        },
        async executeCode() {
          return { ok: true, result: { loss: 0.5 } };
        },
      },
    };
  };
  const first = scripted();
  const second = scripted();
  const runA = await service.run(first.deps, { runId: uniqueRunId('runtime-determinism-1') });
  const runB = await service.run(second.deps, { runId: uniqueRunId('runtime-determinism-2') });
  const { runId: runIdA, ...resultA } = runA;
  const { runId: runIdB, ...resultB } = runB;
  assert.ok(runIdA !== runIdB, '两次运行应使用不同的 runId');
  jsonEqual(assert, resultA, resultB, '相同输入必须产生完全相同的编排结果');
  jsonEqual(assert, first.prompts, second.prompts, '相同输入必须产生相同的提示序列');
  assert.ok(first.prompts.length >= 2 && first.prompts[1].includes('dup state'),
    '确定性脚本本身必须真实经历反馈回注');

  // 6) 边界：超长验证问题必须截断并留下截断标记，提示长度有界。
  const hugeIssue = 'x'.repeat(maxFeedback * 4);
  let boundedPrompt = '';
  const bounded = await service.run(
    {
      async generateGraph({ prompt }) {
        boundedPrompt = prompt;
        return {};
      },
      async verifyGraph() {
        return { ok: false, issues: [hugeIssue] };
      },
      async generateCode() {
        return 'x';
      },
      async executeCode() {
        return { ok: true };
      },
    },
    { runId: uniqueRunId('runtime-bounded'), graphPrompt: 'B' },
  );
  assert.equal(bounded.ok, false);
  assert.equal(bounded.stopReason, 'graph-budget-exhausted');
  assert.ok(boundedPrompt.length <= 1 + 24 + 2 + maxFeedback + 200,
    `反馈拼接需有界（实际 ${boundedPrompt.length}，预算 ${maxFeedback}）`);
  assert.ok(boundedPrompt.includes('truncated'), '超长反馈应留下截断标记');
  assert.ok(!boundedPrompt.includes(hugeIssue), '超长问题不得原样无界膨胀');

  // 7) 反例：缺少依赖与畸形验证结论必须被拒绝，而不是当成成功。
  let missingDeps = null;
  try {
    await service.run({}, { runId: uniqueRunId('runtime-invalid') });
  } catch (error) {
    missingDeps = error;
  }
  assert.ok(missingDeps instanceof TypeError, '缺少生成器/验证器的依赖必须被拒绝');

  let malformedVerdict = null;
  try {
    await service.run(
      {
        async generateGraph() {
          return {};
        },
        async verifyGraph() {
          return { ok: 'yes' };
        },
      },
      { runId: uniqueRunId('runtime-malformed') },
    );
  } catch (error) {
    malformedVerdict = error;
  }
  assert.ok(malformedVerdict instanceof TypeError, '非布尔验证结论必须被拒绝');

  return {
    service: resolveService(ctx, assert).key,
    section: SECTION,
    limits: { maxGraphAttempts: maxGraph, maxCodeAttempts: maxCode, maxFeedbackChars: maxFeedback },
    scenarios: ['graph-round2-then-legit-code', 'graph-exhausted-skips-code', 'code-exhausted',
      'validation-tri-state', 'determinism', 'bounded-feedback', 'invalid-deps', 'malformed-verdict'],
  };
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', '本 Entry 只声明 orchestration 角色');
  assert.equal(typeof runTask, 'function', '需要 runTask 驱动真实 Agent 回合');
  const { service } = resolveService(ctx, assert);
  assert.ok(typeof service.run === 'function' && typeof service.getRun === 'function');

  const assembly = await ctx.systemPrompt.assemble({});
  assert.ok(findSection(assembly), `真实 profile 提示装配应包含 ${SECTION}`);

  const observed = {
    toolName: null,
    toolCalls: 0,
    verifyExitCodes: [],
    verifyTexts: [],
    executionExitCodes: [],
    executionTexts: [],
    runIds: [],
  };
  let callSeq = 0;

  const turn = await runTask({
    prompt: '为 SEIR 场景执行两阶段有界编排：阶段一验证流图，阶段二生成并执行模拟器；失败时按结构化反馈重试。',
    responses: ['编排结论：阶段一以结构验证器把关流图，阶段二按真实执行错误轨迹改写并重试。'],
    after: async (agent, { requests, events }) => {
      // 真实接入：本 Entry 只扩展原生 Agent（服务 + 提示段），不替换模型循环。
      // 服务由真实 Agent 回合内的调用驱动，其执行器是真实原生 shell 工具。
      assert.ok(agent && typeof agent === 'object', 'runTask 应提供真实 Agent');
      assert.ok(Array.isArray(requests) && requests.length >= 1, '应产生真实模型请求');
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合应产生会话事件');

      // 只在单个请求的实际正文中计数，避免来源元数据/跨请求历史导致误判重复注入。
      const visibleText = requests[0].messages.map((message) => blockText(message && message.content)).join('\n');
      assert.ok(visibleText.includes(SECTION_MARK), '插件编排说明段必须进入模型可见上下文');
      assert.equal(countOf(visibleText, SECTION_MARK), 1, '单个请求内该说明段不得重复注入');
      assert.ok(visibleText.includes('为 SEIR 场景执行两阶段有界编排'), '真实用户输入应保留在同一请求中');

      const userEvents = events.filter((event) => event && event.type === 'user/message');
      assert.ok(userEvents.length >= 1, '真实回合应持久化 user/message 事件');
      assert.ok(userEvents.some((event) => blockText(event.data && event.data.content).includes('为 SEIR 场景执行两阶段有界编排')),
        'user/message 事件正文应保留真实用户输入');
      const assistantEvents = events.filter((event) => event && event.type === 'assistant/message');
      assert.ok(assistantEvents.length >= 1, '真实回合应持久化 assistant/message 事件');
      assert.ok(assistantEvents.some((event) => blockText(event.data && event.data.message && event.data.message.content)
        .includes('编排结论')), 'assistant/message 事件正文应保留模型响应');

      // 按当前真实工具契约定向核对所用工具参数结构。
      const definitions = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, '应能读到真实工具定义');
      const shell = definitions.find((definition) => {
        const parameters = definition && definition.parameters;
        const properties = parameters && parameters.properties ? parameters.properties : null;
        return Boolean(properties && properties.command && properties.description);
      });
      assert.ok(shell, '真实 profile 中应存在带 command/description 参数的原生 shell 工具');
      observed.toolName = shell.name;
      const required = Array.isArray(shell.parameters.required) ? shell.parameters.required : [];
      assert.ok(required.includes('command') && required.includes('description'),
        'shell 工具要求 command 与 description 均为必填');
      assert.ok(shell.parameters.properties.command && shell.parameters.properties.description,
        '工具参数结构必须位于 parameters.properties');

      const runShell = async (command, description) => {
        observed.toolCalls += 1;
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: `epi-orch-${++callSeq}`,
            name: observed.toolName,
            arguments: JSON.stringify({ description, command }),
          }],
          signal: new AbortController().signal,
          agent,
        });
        assert.ok(batch && Array.isArray(batch.results) && batch.results.length === 1, '真实工具应返回单条结果');
        const result = batch.results[0].result;
        assert.ok(result, '真实工具结果不得缺失');
        const text = blockText(result.content);
        const exitMatch = /\[exit code: (\d+)\]/.exec(text);
        return { text, isError: result.isError, exitCode: exitMatch ? Number(exitMatch[1]) : 0 };
      };

      // ---- 场景 A：阶段一真实验证失败→修正→通过；阶段二真实语法错误→回注→真实成功 ----
      const graphPrompts = [];
      const codePrompts = [];
      const runId = `integration-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      const outcome = await service.run(
        {
          async generateGraph({ attempt, prompt }) {
            graphPrompts.push(prompt);
            return attempt === 1
              ? { compartments: ['S', 'E', 'I', 'R'], transitions: ['S->E', 'E->I', 'I->R', 'R->D'] }
              : { compartments: ['S', 'E', 'I', 'R'], transitions: ['S->E', 'E->I', 'I->R', 'I->D'] };
          },
          async verifyGraph({ graph }) {
            const transitions = Array.isArray(graph.transitions) ? graph.transitions : [];
            const args = transitions.map((value) => `'${value}'`).join(' ');
            const checked = await runShell(
              `node -e 'const t=process.argv.slice(1);const bad=t.filter(function(x){return x==="R->D"||x==="S->R"});if(bad.length>0){console.error("invalid transition: "+bad.join(","));process.exit(1)}console.log("graph-ok")' ${args}`,
              'Verify epidemiological flow graph',
            );
            observed.verifyExitCodes.push(checked.exitCode);
            observed.verifyTexts.push(checked.text.slice(0, 300));
            if (checked.exitCode !== 0) {
              return { ok: false, issues: [checked.text.trim() || 'graph verifier failed'] };
            }
            return { ok: true };
          },
          async generateCode({ attempt, prompt }) {
            codePrompts.push(prompt);
            // 只有真实执行回来的 SyntaxError 轨迹才会让生成器改写实现。
            return prompt.includes('SyntaxError')
              ? 'console.log(JSON.stringify({loss:0.01}))'
              : 'const = ;';
          },
          async executeCode({ code }) {
            const checked = await runShell(`node -e '${code}'`, 'Execute generated simulator');
            observed.executionExitCodes.push(checked.exitCode);
            observed.executionTexts.push(checked.text.slice(0, 300));
            if (checked.exitCode !== 0) {
              return { ok: false, error: new Error(checked.text.trim()) };
            }
            const line = checked.text.trim().split('\n').filter(Boolean).pop() || '{}';
            return { ok: true, result: JSON.parse(line) };
          },
        },
        { runId, graphPrompt: '流图提示：SEIR + 死亡仓', codePrompt: '代码提示：补全骨架并输出损失' },
      );

      assert.equal(outcome.ok, true, '真实执行成功后完整 pipeline 应返回 ok');
      assert.equal(outcome.stopReason, 'code-executed');
      assert.equal(outcome.graphStage.ok, true, 'graphStage 应可独立读取');
      jsonEqual(assert, outcome.graphStage.attempts.map((a) => a.status), ['rejected', 'verified']);
      assert.equal(observed.verifyExitCodes[0], 1, '首次图验证必须来自真实脚本的非零退出');
      assert.ok(observed.verifyTexts[0].includes('invalid transition'), '真实验证器应报告非法转移');
      assert.equal(observed.verifyExitCodes[1], 0, '修正流图后真实验证器应通过');
      assert.ok(graphPrompts[1].includes('invalid transition'), '真实验证问题必须进入下一轮流图提示');

      assert.equal(outcome.codeStage.attempts.length, 2, '语法错误后应重写一次');
      jsonEqual(assert, outcome.codeStage.attempts.map((a) => a.status), ['execution-failed', 'executed']);
      assert.equal(observed.executionExitCodes[0], 1, '首次执行必须真实失败（非零退出）');
      assert.ok(observed.executionTexts[0].includes('SyntaxError'), '真实执行应暴露 SyntaxError');
      assert.ok(codePrompts[1].includes('SyntaxError'), '真实执行错误轨迹必须回注下一轮代码提示');
      assert.equal(observed.executionExitCodes[1], 0, '回注后第二次真实执行应成功');
      jsonEqual(assert, outcome.codeStage.result, { loss: 0.01 }, '真实执行输出应作为阶段二结果返回');
      observed.runIds.push(runId);

      // ---- 场景 B（反例）：阶段一通过而阶段二真实执行持续失败，在真实预算处停止 ----
      const maxCode = service.limits.maxCodeAttempts;
      let failingExecutions = 0;
      const exhaustedRunId = `${runId}-exhausted`;
      const exhausted = await service.run(
        {
          async generateGraph() {
            return { compartments: ['S', 'E', 'I', 'R'], transitions: ['S->E', 'E->I', 'I->R'] };
          },
          async verifyGraph() {
            return { ok: true };
          },
          async generateCode() {
            return 'const = ;';
          },
          async executeCode({ code }) {
            const checked = await runShell(`node -e '${code}'`, 'Execute broken simulator');
            failingExecutions += 1;
            return {
              ok: checked.exitCode === 0,
              error: checked.exitCode === 0 ? undefined : new Error(checked.text.trim()),
            };
          },
        },
        { runId: exhaustedRunId, graphPrompt: 'G', codePrompt: 'C' },
      );
      assert.equal(exhausted.ok, false, '真实执行始终失败时不得报告成功');
      assert.equal(exhausted.stopReason, 'code-budget-exhausted');
      assert.equal(exhausted.codeStage.attempts.length, maxCode, `尝试次数应恰好等于预算 ${maxCode}`);
      assert.equal(failingExecutions, maxCode, '每次尝试都应有真实执行证据');
      assert.ok(exhausted.codeStage.attempts.every((attempt) => attempt.status === 'execution-failed'));
      assert.ok(exhausted.codeStage.attempts[0].error.message.includes('SyntaxError'), '失败轨迹应保留真实错误正文');
      observed.runIds.push(exhaustedRunId);
      assert.ok(service.getRun(runId) && service.getRun(exhaustedRunId), '真实回合内发起的运行应可查询');
    },
  });

  assert.ok(turn && Array.isArray(turn.requests) && turn.requests.length >= 1, 'runTask 应返回真实请求');
  assert.ok(Array.isArray(turn.events) && turn.events.length > 0, 'runTask 应返回真实事件');
  assert.ok(observed.toolName, '集成回合应完成真实工具调用');
  assert.ok(observed.toolCalls >= 5, '流图验证与代码执行应产生多次真实工具调用');
  assert.equal(observed.verifyExitCodes[0], 1, '真实图验证首个状态应为失败');

  return {
    service: resolveService(ctx, assert).key,
    section: SECTION,
    tool: observed.toolName,
    toolCalls: observed.toolCalls,
    verifyExitCodes: observed.verifyExitCodes,
    executionExitCodes: observed.executionExitCodes,
    runIds: observed.runIds,
  };
}