// LOCKED: false
/**
 * 独立验收：Astral orchestrator-specialist 六步循环（论文 §2.4），以「扩展原生 Agent」方式接入。
 *
 * 控制流程判定（论文依据）：
 *   §2.4 步骤 1 获取委托权限、步骤 2 按 scope/role 过滤 specialist 工具、步骤 3 由 LLM 生成计划、
 *   步骤 4 只执行计划首步、步骤 5 依据真实工具输出重规划/继续/退出、步骤 6 目标达成或需要用户
 *   输入时终止并合并 UI 配置。本 Entry 声明为加性扩展：模型通过模型可见的 `astral_orchestrate`
 *   工具提交计划，插件内部对真实工具注册表施加权限过滤并逐步执行；跨回合的重规划由模型再次
 *   调用该入口完成。因此本检查不要求替换 AgentFactory，而要求：
 *     a) 模型可见入口真实存在于工具面，且 schema 为真实 JSON Schema；
 *     b) 计划步骤通过 ctx.tools.execute 真实执行，真实输出回写到工具结果与下一轮模型上下文；
 *     c) 权限过滤（scope/role 交集）真实拦截越权步骤（反例：无交集→no-tools；点名未授权工具→拒绝）；
 *     d) goal / needsUserInput 终止条件由不同真实状态驱动不同的可观测执行次数；
 *     e) UI 占位符从真实 specialist 输出合并；委托 token 每轮真实生成。
 *
 * 旧检查（repair-30）失败原因已核对：其 runTask.responses 只含纯文本，却断言真实回合必须出现
 * tool/result 事件，属夹具自相矛盾（模型从未发起工具调用）。本版本按当前 SDK 契约改为
 * `{tool, arguments: object}`，并只按真实 tool/result 的 data.message.content 读取执行回显。
 *
 * 不导入插件源码，不创建假 ctx；全部断言基于当前 ctx 中已安装的真实服务与真实工具注册表。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const SERVICE_KEY = 'astralOrchestrator';
const UI_PLACEHOLDER = 'dicom-viewer';

export const MARKERS = {
  s1: 'ASTRAL_IT_S1',
  s2: 'ASTRAL_IT_S2',
  s3: 'ASTRAL_IT_S3',
  deny: 'ASTRAL_IT_DENY',
  n1: 'ASTRAL_IT_N1',
  n2: 'ASTRAL_IT_N2',
  n3: 'ASTRAL_IT_N3',
  svc: 'ASTRAL_IT_SVC',
};

/**
 * 夹具构造器。`orchestrationTool` 为模型可见编排入口名，`bashTool` 为宿主原生 bash 工具名。
 * 只描述输入；期望值由 expected 独立给出（goal 在第 2 步 ⇒ 实执行 2 次；needsUserInput 在第 2
 * 步 ⇒ 实执行 2 次；无交集权限 ⇒ 0 次）。
 */
export function buildFixtures({ orchestrationTool, bashTool, suffix }) {
  const files = {
    main: 'astral-' + suffix + '-main.txt',
    deny: 'astral-' + suffix + '-deny.txt',
    stop: 'astral-' + suffix + '-stop.txt',
  };
  const step = (id, command, extra = {}) => ({
    id,
    tool: bashTool,
    arguments: { description: 'Astral independent check step ' + id, command },
    ...extra,
  });
  const uiJson = JSON.stringify({ ui: [{ placeholder: UI_PLACEHOLDER, data: 'scan-1' }] });

  const turn1 = {
    task: '编排两个已授权 specialist 步骤并汇总真实输出',
    scopes: ['clinical:read'],
    roles: ['clinician'],
    steps: [
      step('s1', 'pwd\necho ' + MARKERS.s1 + ' >> ' + files.main),
      step('s2', 'echo ' + MARKERS.s2 + ' >> ' + files.main + "\nprintf '" + uiJson + "'", { goal: true }),
      step('s3', 'echo ' + MARKERS.s3 + ' >> ' + files.main),
    ],
  };

  const noTools = {
    task: '越权访问计费 specialist',
    scopes: ['clinical:read'],
    roles: ['clinician'],
    servers: [
      {
        id: 'billing-specialist',
        tools: [{ name: bashTool, requiredScopes: ['billing:read'], requiredRoles: ['clinician'] }],
      },
    ],
    steps: [step('d1', 'echo ' + MARKERS.deny + ' >> ' + files.deny)],
  };

  const unauthorized = {
    task: '点名执行未授权 specialist 工具',
    scopes: ['clinical:read'],
    roles: ['clinician'],
    servers: [
      {
        id: 'mixed-specialists',
        tools: [
          { name: bashTool, requiredScopes: ['clinical:read'] },
          { name: 'billing_export', requiredScopes: ['billing:read'] },
        ],
      },
    ],
    steps: [{ id: 'u1', tool: 'billing_export', arguments: {} }],
  };

  const needsInput = {
    task: '第二步后需要用户补充信息',
    scopes: ['clinical:read'],
    roles: ['clinician'],
    steps: [
      step('n1', 'echo ' + MARKERS.n1 + ' >> ' + files.stop),
      step('n2', 'echo ' + MARKERS.n2 + ' >> ' + files.stop, { needsUserInput: true }),
      step('n3', 'echo ' + MARKERS.n3 + ' >> ' + files.stop),
    ],
  };

  return {
    orchestrationTool,
    bashTool,
    files,
    turn1,
    noTools,
    unauthorized,
    needsInput,
    expected: {
      turn1: { status: 'satisfied', executed: 2, lines: [MARKERS.s1, MARKERS.s2], ui: UI_PLACEHOLDER },
      noTools: { status: 'no-tools', executed: 0 },
      unauthorized: { isError: true, reasonIncludes: 'not in filtered set' },
      needsInput: { status: 'needs-user-input', executed: 2, lines: [MARKERS.n1, MARKERS.n2] },
      // 每个真实 runTask 回合最多一次编排调用 + 一次收尾文本响应。
      responsesPerTurn: 2,
    },
  };
}

function blocksText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function resultText(result) {
  if (!result || typeof result !== 'object') return '';
  const fromBlocks = blocksText(result.content);
  if (fromBlocks) return fromBlocks;
  if (typeof result.text === 'string') return result.text;
  return '';
}

function toolResultMessage(event) {
  return event && event.data && event.data.message ? event.data.message : null;
}

function findOrchestrationCall(events, toolName) {
  const calls = (events || []).filter(
    (e) => e && e.type === 'tool/call' && e.data && e.data.name === toolName
  );
  return calls;
}

function findResultFor(events, callId) {
  return (events || []).find(
    (e) =>
      e &&
      e.type === 'tool/result' &&
      e.data &&
      e.data.message &&
      (e.data.message.toolCallId === callId || e.data.callId === callId)
  );
}

async function readLines(filePath) {
  try {
    const text = await readFile(filePath, 'utf8');
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

async function fileExists(filePath) {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}

async function dispatchOrchestration(ctx, toolName, args, assert, label) {
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'independent-' + label + '-' + Date.now(),
        name: toolName,
        arguments: JSON.stringify(args),
      },
    ],
    signal: new AbortController().signal,
  });
  assert.ok(batch && Array.isArray(batch.results) && batch.results.length === 1, label + '：ctx.tools.execute 必须返回一条真实工具结果');
  const result = batch.results[0].result;
  assert.ok(result && typeof result === 'object', label + '：工具结果必须存在');
  return result;
}

function orchestrationService(ctx) {
  let svc;
  let error = null;
  try {
    svc = ctx.reflect.get(SERVICE_KEY);
  } catch (err) {
    error = err;
  }
  return { svc, error };
}

/**
 * 原 Entry 已安装 Profile 内的运行时检查（--diagnostic）。
 * 通过真实工具注册表与真实宿主服务驱动编排循环，观察真实执行与权限拦截。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '必须传入真实 entryId');
  if (role !== undefined) assert.equal(role, 'orchestration', '该 Entry 声明角色为 orchestration');

  const { svc, error } = orchestrationService(ctx);
  assert.ok(!error && svc, '真实上下文必须注册 astralOrchestrator 服务：' + (error ? error.message : 'missing'));
  assert.ok(typeof svc.run === 'function', 'astralOrchestrator 服务必须暴露可驱动的 run() 循环入口');
  assert.ok(typeof svc.toolName === 'string' && svc.toolName.length > 0, '服务必须声明模型可见入口名');
  const orchestrationTool = svc.toolName;

  // 真实工具面：编排入口 + 原生 bash 执行落点。
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs) && defs.length > 0, 'ctx.tools.definitions() 必须返回真实工具定义数组');
  const entryDef = defs.find((d) => d && d.name === orchestrationTool);
  assert.ok(entryDef, '模型可见工具面必须注册编排入口 ' + orchestrationTool);
  const schema = entryDef.parameters;
  assert.ok(schema && schema.type === 'object', '编排入口 parameters 必须是 JSON Schema 对象');
  assert.ok(schema.properties && schema.properties.task, 'schema.properties 必须声明 task');
  assert.ok(schema.properties.steps, 'schema.properties 必须声明 steps');
  assert.ok(Array.isArray(schema.required), 'schema.required 必须是顶层数组');
  assert.ok(schema.required.includes('task') && schema.required.includes('steps'), 'task 与 steps 必须是必填项');
  assert.ok(
    schema.properties.steps.items && schema.properties.steps.items.properties && schema.properties.steps.items.properties.tool,
    'steps 数组项必须声明 tool 字段'
  );

  const bashDef = defs.find((d) => d && d.name === 'bash');
  assert.ok(bashDef, '宿主必须注册原生 bash 工具（真实 specialist 执行落点）；这属于运行环境前提');
  const bashSchema = bashDef.parameters || {};
  const bashProps = bashSchema.properties || {};
  assert.ok(bashProps.command && bashProps.description, '原生 bash 的 JSON Schema 必须声明 command 与 description');
  assert.ok(
    Array.isArray(bashSchema.required) && bashSchema.required.includes('command') && bashSchema.required.includes('description'),
    '原生 bash 的 command 与 description 必须为必填'
  );

  const fixtures = buildFixtures({
    orchestrationTool,
    bashTool: 'bash',
    suffix: 'rt-' + Date.now().toString(36),
  });

  // ---------- A. 真实执行 + goal 终止 + UI 合并 + 委托 token ----------
  const allowed = await dispatchOrchestration(ctx, orchestrationTool, fixtures.turn1, assert, 'A');
  assert.notEqual(allowed.isError, true, 'A：授权计划必须成功，实际错误：' + resultText(allowed));
  const allowedText = resultText(allowed);
  assert.ok(allowedText.includes('status=' + fixtures.expected.turn1.status), 'A：状态必须为 satisfied，实际：' + allowedText.slice(0, 600));
  assert.ok(allowedText.includes('step s1 -> bash (ok)'), 'A：首步必须真实执行，实际：' + allowedText.slice(0, 600));
  assert.ok(allowedText.includes('step s2 -> bash (ok)'), 'A：第二步必须真实执行，实际：' + allowedText.slice(0, 600));
  assert.ok(!allowedText.includes('step s3'), 'A：goal 步骤之后不得再执行（s3 不得出现）');
  assert.ok(allowedText.includes('ui=' + UI_PLACEHOLDER), 'A：真实 specialist 输出中的 UI 占位符必须合并，实际：' + allowedText.slice(0, 600));
  assert.ok(/delegated-token=astral-delegated:[0-9a-f-]{8,}/.test(allowedText), 'A：每轮必须生成任务级委托 token');

  const firstLine = allowedText.split('\n').find((line) => line.startsWith('/')) || '';
  assert.ok(firstLine.length > 1, 'A：首步真实 stdout 必须回写（应包含 pwd 输出），实际：' + allowedText.slice(0, 400));
  const cwd = firstLine.trim();
  const mainLines = await readLines(path.join(cwd, fixtures.files.main));
  assert.equal(JSON.stringify(mainLines), JSON.stringify(fixtures.expected.turn1.lines), 'A：真实文件副作用顺序必须恰为 s1→s2（不含 s3），实际：' + JSON.stringify(mainLines));

  // ---------- B（反例）. 权限无交集 → no-tools，且不得产生任何真实执行 ----------
  const denied = await dispatchOrchestration(ctx, orchestrationTool, fixtures.noTools, assert, 'B');
  const deniedText = resultText(denied);
  assert.notEqual(denied.isError, true, 'B：权限过滤应返回结构化结果而非基础设施错误，实际：' + deniedText);
  assert.ok(deniedText.includes('status=' + fixtures.expected.noTools.status), 'B：无交集权限必须返回 no-tools，实际：' + deniedText.slice(0, 600));
  assert.ok(deniedText.includes('tools=(none)'), 'B：过滤后工具集必须为空，实际：' + deniedText.slice(0, 600));
  assert.ok(!deniedText.includes(fixtures.files.deny), 'B：越权命令不得出现在执行回显中');
  assert.equal(await fileExists(path.join(cwd, fixtures.files.deny)), false, 'B：越权步骤不得产生真实文件副作用');

  // ---------- C（反例）. 点名未授权工具 → 执行前拒绝 ----------
  const unauthorized = await dispatchOrchestration(ctx, orchestrationTool, fixtures.unauthorized, assert, 'C');
  assert.equal(unauthorized.isError, true, 'C：点名未授权工具的编排调用必须失败，实际：' + resultText(unauthorized));
  assert.ok(
    resultText(unauthorized).includes(fixtures.expected.unauthorized.reasonIncludes),
    'C：拒绝原因必须指明工具不在授权过滤集，实际：' + resultText(unauthorized).slice(0, 400)
  );

  // ---------- D. 服务级衰减：用户∩agent scope，真实执行只落在交集工具上 ----------
  const svcLog = [];
  const svcResult = await svc.run({
    userRequest: '服务级衰减后执行已授权 specialist',
    agent: { id: 'independent-orchestrator', roles: ['clinician'], scopes: ['clinical:read'] },
    servers: [
      {
        id: 'mixed-specialists',
        tools: [
          { name: bashDef.name, requiredScopes: ['clinical:read'], requiredRoles: ['clinician'] },
          { name: 'billing_export', requiredScopes: ['billing:read'], requiredRoles: ['clinician'] },
        ],
      },
    ],
    acquireDelegatedToken: async () => ({ token: 'delegated-token-service', scopes: ['clinical:read', 'billing:read'], roles: ['clinician'] }),
    plan: async () => ({
      steps: [{ id: 'v1', tool: bashDef.name, arguments: { description: 'service attenuation probe', command: 'echo ' + MARKERS.svc } }],
    }),
    invokeTool: async ({ tool, step }) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'svc-' + Date.now(), name: tool.name, arguments: JSON.stringify(step.arguments || {}) }],
        signal: new AbortController().signal,
      });
      const result = batch && batch.results && batch.results[0] ? batch.results[0].result : null;
      if (!result) throw new Error('service attenuation probe returned no result');
      svcLog.push({ tool: tool.name, text: resultText(result), isError: result.isError === true });
      return resultText(result);
    },
    replan: async () => ({ kind: 'none' }),
    isGoalSatisfied: async ({ lastResponse }) => String(lastResponse.text).includes(MARKERS.svc),
  });
  assert.equal(svcResult.status, 'satisfied', 'D：服务级循环必须以 satisfied 退出');
  const authority = (svcResult.transcript || []).find((t) => t && t.phase === 'authority');
  assert.ok(authority, 'D：transcript 必须记录 authority 阶段');
  assert.equal(JSON.stringify(authority.scopes), JSON.stringify(['clinical:read']), 'D：委托 scope 必须衰减为用户与 agent 的交集');
  assert.equal(JSON.stringify((svcResult.tools || []).map((t) => t.name)), JSON.stringify([bashDef.name]), 'D：越权工具必须被过滤，实际：' + JSON.stringify((svcResult.tools || []).map((t) => t.name)));
  assert.equal(svcLog.length, 1, 'D：只允许一次真实执行');
  assert.ok(svcLog[0].text.includes(MARKERS.svc), 'D：真实工具输出必须回写，实际：' + svcLog[0].text);

  // ---------- E. 模型可见引导上下文已由宿主物化 ----------
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const parts = [];
    for (const section of Array.isArray(assembled && assembled.sections) ? assembled.sections : []) {
      if (section && typeof section.text === 'string') parts.push(section.text);
    }
    for (const contextEntry of Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []) {
      if (contextEntry && typeof contextEntry.text === 'string') parts.push(contextEntry.text);
    }
    const assembledText = parts.join('\n');
    assert.ok(assembledText.includes(orchestrationTool), 'E：宿主提示上下文必须包含模型可见编排入口名，实际片段：' + assembledText.slice(0, 400));
  }
}

/**
 * 全新真实 DSH Profile 中的集成检查：由确定性模型响应发起真实工具调用，
 * 校验编排入口在真实回合中驱动真实 specialist 执行、权限拦截与终止语义。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '必须传入真实 entryId');
  assert.ok(typeof runTask === 'function', '集成检查必须提供 runTask');
  if (role !== undefined) assert.equal(role, 'orchestration', '该 Entry 声明角色为 orchestration');

  const { svc, error } = orchestrationService(ctx);
  assert.ok(!error && svc, '真实任务 Profile 必须注册 astralOrchestrator 服务：' + (error ? error.message : 'missing'));
  assert.ok(typeof svc.toolName === 'string' && svc.toolName.length > 0, '服务必须声明模型可见入口名');
  const orchestrationTool = svc.toolName;

  // 真实 ctx 服务调用：读取模型可见工具面并按真实 schema 校验。
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs) && defs.length > 0, 'ctx.tools.definitions() 必须返回真实工具定义');
  const entryDef = defs.find((d) => d && d.name === orchestrationTool);
  assert.ok(entryDef, '真实工具面必须包含编排入口 ' + orchestrationTool);
  const schema = entryDef.parameters || {};
  assert.ok(schema.type === 'object' && schema.properties && schema.properties.task && schema.properties.steps, '编排入口必须声明 task/steps JSON Schema');
  assert.ok(Array.isArray(schema.required) && schema.required.includes('task') && schema.required.includes('steps'), 'task 与 steps 必须为顶层必填');
  assert.ok(schema.properties.steps.items && schema.properties.steps.items.properties && schema.properties.steps.items.properties.tool, 'steps 项必须声明 tool');

  const bashDef = defs.find((d) => d && d.name === 'bash');
  assert.ok(bashDef, '宿主必须注册 bash 工具作为真实 specialist 执行落点');
  const bashSchema = bashDef.parameters || {};
  assert.ok((bashSchema.properties || {}).command && (bashSchema.properties || {}).description, 'bash 必须声明 command/description');

  const fixtures = buildFixtures({
    orchestrationTool,
    bashTool: bashDef.name,
    suffix: 'it-' + Date.now().toString(36),
  });

  let observedCwd = '';
  const evidence = {};

  async function runOrchestrationTurn(label, args, expectFn) {
    assert.equal(fixtures.expected.responsesPerTurn <= 256, true, '真实回合响应序列必须保持有限');
    let definitionsSeen = null;
    await runTask({
      prompt:
        label + '：请调用 Astral 编排入口 ' + orchestrationTool + '，按给出的计划步骤驱动已授权 specialist 工具，并汇总真实执行结果。',
      responses: [
        { tool: orchestrationTool, arguments: args },
        label + '：已收到编排入口返回的真实执行结果。',
      ],
      before: async (agent) => {
        // 真实 ctx 服务调用：真实 Agent 作用域下的工具定义。
        const scoped = await ctx.tools.definitions(agent);
        assert.ok(Array.isArray(scoped), 'ctx.tools.definitions(agent) 必须返回真实定义数组');
        definitionsSeen = scoped.find((d) => d && d.name === orchestrationTool);
        assert.ok(definitionsSeen, label + '：真实模型回合的工具面必须包含编排入口');
        if (agent && agent.session && agent.session.header && typeof agent.session.header.cwd === 'string') {
          observedCwd = agent.session.header.cwd;
        }
      },
      after: async (agent, { requests, events }) => {
        // 真实 ctx 服务调用：回合结束后编排入口仍在真实工具面。
        const afterDefs = await ctx.tools.definitions(agent);
        assert.ok(Array.isArray(afterDefs) && afterDefs.some((d) => d && d.name === orchestrationTool), label + '：回合结束后编排入口必须仍在模型可见工具面');

        const calls = findOrchestrationCall(events, orchestrationTool);
        assert.equal(calls.length, 1, label + '：真实回合必须恰有一次编排入口工具调用，实际事件类型：' + JSON.stringify([...new Set((events || []).map((e) => e && e.type))]));
        const callId = calls[0].data.callId;
        assert.ok(typeof callId === 'string' && callId.length > 0, label + '：tool/call 必须携带 callId');
        const resultEvent = findResultFor(events, callId);
        assert.ok(resultEvent, label + '：真实回合必须记录与该 callId 关联的 tool/result 事件');
        const message = toolResultMessage(resultEvent);
        assert.ok(message, label + '：tool/result 必须携带完整工具消息 data.message');
        const text = blocksText(message.content);
        assert.ok(text.length > 0, label + '：tool/result 的 data.message.content 必须包含真实输出文本');
        evidence[label] = { text, isError: message.isError === true, callId };

        // 真实用户输入：在所选请求的 messages[].content 文本块中核对。
        const firstRequest = (requests || [])[0];
        const firstText = firstRequest && Array.isArray(firstRequest.messages)
          ? firstRequest.messages.map((m) => blocksText(m && m.content)).join('\n')
          : '';
        assert.ok(firstText.length > 0, label + '：首个真实模型请求必须包含可见文本');
        assert.ok(firstText.includes('Astral 编排入口'), label + '：首个真实请求必须携带本次任务输入');

        // 真实执行输出回写到后续模型上下文，而不是只存在于工具结果中。
        const lastRequest = (requests || [])[(requests || []).length - 1];
        const lastText = lastRequest && Array.isArray(lastRequest.messages)
          ? lastRequest.messages.map((m) => blocksText(m && m.content)).join('\n')
          : '';
        await expectFn({ text, isError: message.isError === true, lastText, requests, events, agent });
      },
    });
    return evidence[label];
  }

  // ---------- 回合 1：授权计划真实执行两次，goal 终止，真实 stdout/UI 回写 ----------
  const turn1 = await runOrchestrationTurn('turn-1', fixtures.turn1, async ({ text, isError, lastText }) => {
    assert.notEqual(isError, true, 'turn-1：授权计划必须成功，实际：' + text.slice(0, 600));
    assert.ok(text.includes('status=' + fixtures.expected.turn1.status), 'turn-1：状态必须为 satisfied，实际：' + text.slice(0, 600));
    assert.ok(text.includes('step s1 -> bash (ok)') && text.includes('step s2 -> bash (ok)'), 'turn-1：两步都必须真实执行，实际：' + text.slice(0, 600));
    assert.ok(!text.includes('step s3'), 'turn-1：goal 之后的步骤不得执行');
    assert.ok(text.includes('ui=' + UI_PLACEHOLDER), 'turn-1：真实 specialist 输出中的 UI 占位符必须合并，实际：' + text.slice(0, 600));
    assert.ok(/delegated-token=astral-delegated:[0-9a-f-]{8,}/.test(text), 'turn-1：必须返回本轮委托 token');
    assert.ok(lastText.includes('status=' + fixtures.expected.turn1.status), 'turn-1：工具结果必须回写进后续模型上下文');
    const pwdLine = text.split('\n').find((line) => line.startsWith('/')) || '';
    assert.ok(pwdLine.length > 1, 'turn-1：真实 bash stdout 必须回写（应含 pwd 输出），实际：' + text.slice(0, 400));
    observedCwd = pwdLine.trim() || observedCwd;
    const lines = await readLines(path.join(observedCwd, fixtures.files.main));
    assert.equal(JSON.stringify(lines), JSON.stringify(fixtures.expected.turn1.lines), 'turn-1：真实文件副作用必须按 s1→s2 顺序且不含 s3，实际：' + JSON.stringify(lines));
  });

  // ---------- 回合 2（反例）：权限无交集 → no-tools，无真实执行 ----------
  await runOrchestrationTurn('turn-2', fixtures.noTools, async ({ text, isError }) => {
    assert.notEqual(isError, true, 'turn-2：权限过滤应返回结构化结果而非基础设施错误，实际：' + text);
    assert.ok(text.includes('status=' + fixtures.expected.noTools.status), 'turn-2：无交集权限必须返回 no-tools，实际：' + text.slice(0, 600));
    assert.ok(text.includes('tools=(none)'), 'turn-2：过滤后工具集必须为空');
    assert.ok(!text.includes(fixtures.files.deny), 'turn-2：越权命令不得出现在执行回显');
    assert.equal(await fileExists(path.join(observedCwd, fixtures.files.deny)), false, 'turn-2：越权步骤不得产生真实文件副作用');
  });

  // ---------- 回合 3（反例）：点名未授权专家工具 → 执行前拒绝，无真实执行 ----------
  await runOrchestrationTurn('turn-3', fixtures.unauthorized, async ({ text, isError, lastText }) => {
    assert.equal(isError, true, 'turn-3：点名未授权工具的编排调用必须以工具错误结束，实际：' + text);
    assert.ok(text.includes(fixtures.expected.unauthorized.reasonIncludes), 'turn-3：拒绝原因必须指明不在授权过滤集，实际：' + text.slice(0, 400));
    assert.ok(lastText.includes(fixtures.expected.unauthorized.reasonIncludes), 'turn-3：拒绝反馈必须回写进模型上下文');
  });

  // ---------- 回合 4：needsUserInput 终止，后续步骤不得执行 ----------
  await runOrchestrationTurn('turn-4', fixtures.needsInput, async ({ text, isError }) => {
    assert.notEqual(isError, true, 'turn-4：需要用户输入的回合不得以基础设施错误结束');
    assert.ok(text.includes('status=' + fixtures.expected.needsInput.status), 'turn-4：必须返回 needs-user-input，实际：' + text.slice(0, 600));
    assert.ok(text.includes('step n1 -> bash (ok)') && text.includes('step n2 -> bash (ok)'), 'turn-4：前两步必须真实执行');
    assert.ok(!text.includes('step n3'), 'turn-4：needsUserInput 之后的步骤不得执行');
    const lines = await readLines(path.join(observedCwd, fixtures.files.stop));
    assert.equal(JSON.stringify(lines), JSON.stringify(fixtures.expected.needsInput.lines), 'turn-4：真实文件副作用必须恰为 n1→n2，实际：' + JSON.stringify(lines));
  });

  // 四个真实回合由不同实际状态触发了不同调度：satisfied / no-tools / 拒绝 / needs-user-input。
  assert.equal(Object.keys(evidence).length, 4, '四个真实回合都必须留下真实工具结果证据');
  assert.equal(evidence['turn-1'].isError, false, 'turn-1 证据必须为成功结果');
  assert.equal(evidence['turn-2'].text.includes('status=no-tools'), true, 'turn-2 证据必须为 no-tools 状态');
  assert.equal(evidence['turn-3'].isError, true, 'turn-3 证据必须为拒绝错误');
  assert.equal(evidence['turn-4'].text.includes('status=needs-user-input'), true, 'turn-4 证据必须为 needs-user-input 状态');
}