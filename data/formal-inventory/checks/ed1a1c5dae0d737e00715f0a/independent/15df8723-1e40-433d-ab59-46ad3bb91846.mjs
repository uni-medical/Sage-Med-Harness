// LOCKED: false
/**
 * 独立验收：ggplotAgent 单任务结构化工作记忆（contextMemory 扩展）。
 *
 * 绑定机制（论文 §2.1–2.2 + Entry 能力声明）：
 *  - 工作记忆维护带版本号的任务状态：prompt、参考图风格指令、数据验证结论、
 *    两部分计划（预处理 / ggplot2 策略）、当前 R 脚本、执行输出、图像检查反馈、调试迭代。
 *  - 通过 ctx.systemPrompt（section 或 context，均可）注册带插件前缀的段，其 text 为
 *    每次 assemble 时实时渲染的回调；状态更新立即反映到组装后的 prompt。
 *  - 调试上下文 = 计划 + 故障脚本 + 错误信息或视觉反馈，供调试阶段注入。
 *  - 边界：尚未有 plan/script 时不得渲染调试上下文，且不得让组装抛错。
 *  - 不替换原生 prompt/context 机制：插件段之外仍存在原生段。
 *
 * 真实接入契约：插件必须以真名 `ggplotagentWorkMemory` 提供 DSH 服务
 * （cordis ctx.provide(name, value)，通过 ctx.get(name)/ctx[name] 可见），
 * 该服务至少暴露 setState(state)、getState()、reset()。
 * 旧自测使用不存在的 ctx.services.<name> 路径，这不是 DSH 契约。
 *
 * 不导入插件源码或自测，不创建模拟 ctx，不请求外部模型。
 */

const PREFIX = 'ggplotagent-workmemory/';
const EMPTY_MARKER = /No ggplotAgent task state/;
const PLAN_STEP = 'compute -log10 FDR';
const VIZ_STEP = 'geom_point with size mapped to significance';
const SCRIPT_LINE = 'stop("boom")';
const EXEC_ERROR = 'Error: object not found';

function pluginNames(assembled) {
  const names = [];
  for (const key of ['sections', 'contexts']) {
    const list = assembled && assembled[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) if (item && typeof item.name === 'string') names.push({ key, name: item.name });
  }
  return names;
}

function pluginText(assembled) {
  const parts = [];
  for (const key of ['sections', 'contexts']) {
    const list = assembled && assembled[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item.name === 'string' && item.name.startsWith(PREFIX) && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
  }
  return parts.join('\n');
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function resolveService(ctx) {
  const names = ['ggplotagentWorkMemory', 'ggplotAgentWorkMemory'];
  const probes = [
    (name) => ctx.get(name),
    (name) => ctx[name],
    (name) => ctx.services && ctx.services[name],
    (name) => ctx.reflect && typeof ctx.reflect.get === 'function' && ctx.reflect.get(name),
  ];
  const found = [];
  for (const name of names) {
    for (const probe of probes) {
      let value;
      try {
        value = probe(name);
      } catch {
        value = undefined;
      }
      if (value && typeof value === 'object') found.push(value);
    }
  }
  return found.find((v) => typeof v.setState === 'function' && typeof v.reset === 'function') || null;
}

function makeState(overrides = {}) {
  return {
    version: 4,
    phase: 'executed',
    prompt: '从差异表达数据生成出版级火山图，按显著性着色',
    styleDirectives: ['white background', 'no grid lines'],
    dataValidation: { compatible: true, notes: ['log2FC column found', 'FDR column found'] },
    plan: {
      preprocessing: [PLAN_STEP, 'create significance column'],
      visualization: [VIZ_STEP, 'vertical dashed thresholds at log2FC = -1 and 1'],
    },
    script: `library(ggplot2)\n${SCRIPT_LINE}`,
    execution: { ok: false, output: EXEC_ERROR },
    visualFeedback: null,
    iterations: [],
    ...overrides,
  };
}

/** 只读取单个请求 messages[].content 中的文本块；不递归收集整个对象。 */
function requestText(request) {
  const parts = [];
  const messages = (request && request.messages) || [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'this entry must be reviewed as contextMemory');
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real ctx.systemPrompt.assemble is required');

  // 1) 插件段已注册且带插件前缀；原生段仍存在（不替换原生 prompt）。
  const empty = await ctx.systemPrompt.assemble({});
  const names = pluginNames(empty);
  const prefixed = names.filter((n) => n.name.startsWith(PREFIX));
  assert.ok(prefixed.length >= 1, `no systemPrompt section/context registered under prefix "${PREFIX}" (entry ${entryId})`);
  assert.ok(
    names.some((n) => !n.name.startsWith(PREFIX)),
    'the plugin must not replace the native system prompt: no non-plugin section survived assembly',
  );
  assert.match(pluginText(empty), EMPTY_MARKER, 'empty work memory must render the placeholder text');

  // 2) 真实服务：必须按真名提供，且暴露 setState/getState/reset。
  const memory = resolveService(ctx);
  assert.ok(
    memory,
    `DSH service "ggplotagentWorkMemory" must be provided via ctx.provide() and expose setState/getState/reset (entry ${entryId})`,
  );
  assert.equal(typeof memory.getState, 'function', 'service must expose getState()');
  memory.reset();
  await ctx.systemPrompt.assemble({});

  // 3) 状态写入 -> 组装文本实时变化（不需要重新注册段）。
  const state1 = makeState();
  memory.setState(state1);
  const stored1 = memory.getState();
  assert.ok(stored1 && typeof stored1 === 'object', 'setState must store the task state');
  const assembled1 = await ctx.systemPrompt.assemble({});
  const text1 = pluginText(assembled1);
  assert.match(text1, /火山图/, 'user prompt must render into the assembled prompt');
  assert.match(text1, /white background/, 'reference-image style directives must render');
  assert.match(text1, /compatible=true/, 'data validation verdict must render');
  assert.match(text1, new RegExp(PLAN_STEP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'preprocessing plan step must render');
  assert.match(text1, /geom_point with size mapped to significance/, 'ggplot2 plan step must render');
  assert.match(text1, /stop\("boom"\)/, 'faulty R script must appear in the debug context');
  assert.match(text1, /Error: object not found/, 'execution error must appear in the debug context');
  assert.doesNotMatch(text1, EMPTY_MARKER, 'placeholder must disappear once a state exists');
  assert.equal(
    countOccurrences(text1, 'Faulty script'),
    1,
    'debug context must be injected exactly once inside one assembly (no duplicate section)',
  );

  // 4) 同一机制第二次 assemble：状态更新（视觉反馈替代执行错误）必须立即生效。
  const state2 = {
    ...stored1,
    version: Number(stored1.version) + 1,
    phase: 'checked',
    execution: { ok: true, output: '' },
    visualFeedback: 'axes are swapped: x axis shows -log10 FDR',
  };
  memory.setState(state2);
  const stored2 = memory.getState();
  assert.equal(stored2.phase, 'checked', 'work memory must round-trip the phase (versioned stage state)');
  assert.equal(stored2.version, state2.version, 'work memory must round-trip the version number');
  const text2 = pluginText(await ctx.systemPrompt.assemble({}));
  assert.match(text2, /axes are swapped/, 'visual feedback must be added to the debug context');
  assert.doesNotMatch(text2, new RegExp(EXEC_ERROR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'stale execution error must not survive a successful execution');
  assert.notEqual(text1, text2, 'assembled plugin text must change with mechanism state');

  // 5) 边界：尚未计划/生成脚本的状态不得渲染调试上下文，也不得让组装失败。
  memory.setState({
    version: 0,
    phase: 'intake',
    prompt: 'intake only: 用户刚提交绘图请求',
    styleDirectives: [],
    dataValidation: null,
    plan: null,
    script: null,
    execution: null,
    visualFeedback: null,
    iterations: [],
  });
  let intakeAssembly;
  try {
    intakeAssembly = await ctx.systemPrompt.assemble({});
  } catch (error) {
    assert.fail(`assembly must not throw before a plan/script exists: ${String(error)}`);
  }
  const intakeText = pluginText(intakeAssembly);
  assert.match(intakeText, /intake only/, 'intake state must still render its user prompt');
  assert.doesNotMatch(intakeText, /Faulty script/, 'debug context must be withheld before planning and code generation');

  // 6) reset 恢复空状态。
  memory.reset();
  const resetText = pluginText(await ctx.systemPrompt.assemble({}));
  assert.match(resetText, EMPTY_MARKER, 'reset must restore the empty-state placeholder');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'this entry must be reviewed as contextMemory');
  assert.ok(ctx && typeof ctx.systemPrompt === 'object', 'integrationCheck requires a real DSH ctx');
  const memory = resolveService(ctx);
  assert.ok(memory, `DSH service "ggplotagentWorkMemory" must be reachable in a fresh profile (entry ${entryId})`);

  const stateA = makeState();
  let observedBefore = null;
  const taskA = await runTask({
    prompt: '这个 R 脚本执行失败，请依据计划与错误信息给出修复后的完整脚本。',
    responses: ['已按计划修正列名，并重新执行脚本导出图像。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.followup === 'function' && typeof agent.cancel === 'function', 'native Agent interfaces must be preserved');
      assert.ok(agent.session && typeof agent.session === 'object', 'native Agent must expose its real session');
      memory.reset();
      memory.setState(stateA);
      observedBefore = memory.getState();
      assert.ok(observedBefore && observedBefore.plan, 'before() must be able to seed the real work-memory service');
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(Array.isArray(requests) && requests.length === 1, 'the deterministic response sequence must produce exactly one model request');
      const text = requestText(requests[0]);
      assert.match(text, /火山图/, 'the seeded task prompt must reach the model context');
      assert.match(text, new RegExp(PLAN_STEP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the two-part plan must reach the model context');
      assert.match(text, /Error: object not found/, 'the execution error must reach the model context for debugging');
      assert.match(text, /stop\("boom"\)/, 'the faulty script must reach the model context');
      assert.equal(
        countOccurrences(text, 'Faulty script'),
        1,
        'debug context must appear exactly once in the model-visible text of a single request',
      );
      assert.ok(Array.isArray(events) && events.some((e) => e.type === 'turn/start') && events.some((e) => e.type === 'turn/end'), 'the real Agent turn must be recorded');
      const stateAfter = memory.getState();
      assert.ok(stateAfter, 'the work-memory service must keep its state after the turn');
      assert.ok(
        JSON.stringify(stateAfter).includes(PLAN_STEP),
        'the independently read mechanism state must still hold the planned debug context',
      );
    },
  });

  // 控制条件：同样的任务在空工作记忆下执行，插件上下文必须消失。
  const taskB = await runTask({
    prompt: '继续记录当前绘图任务状态。',
    responses: ['已记录当前状态。'],
    before: async () => {
      memory.reset();
      assert.equal(memory.getState(), null, 'reset must clear the real work memory');
    },
    after: async (agent, { requests } = {}) => {
      assert.ok(Array.isArray(requests) && requests.length === 1, 'the control task must also produce exactly one model request');
      const text = requestText(requests[0]);
      assert.match(text, EMPTY_MARKER, 'the empty work memory must render its placeholder in the model context');
      assert.doesNotMatch(text, /Faulty script/, 'no debug context may leak into the control turn');
      assert.doesNotMatch(text, new RegExp(PLAN_STEP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the seeded plan must not appear in the empty-state control turn');
      assert.notEqual(
        text,
        requestText(taskA.requests[0]),
        'mechanism state must differentiate the two turns, not the prompt alone',
      );
    },
  });
  assert.ok(taskB && taskB.events.length > 0, 'control task must return real session events');

  // 边界条件：只有 intake 状态（无计划/脚本）时，真实回合必须正常完成且不注入调试上下文。
  await runTask({
    prompt: '确认当前处于绘图任务接收阶段。',
    responses: ['当前处于接收阶段，尚无计划与脚本。'],
    before: async () => {
      memory.reset();
      memory.setState({
        version: 0,
        phase: 'intake',
        prompt: 'intake only: 用户刚提交绘图请求',
        styleDirectives: [],
        dataValidation: null,
        plan: null,
        script: null,
        execution: null,
        visualFeedback: null,
        iterations: [],
      });
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(Array.isArray(requests) && requests.length === 1, 'the boundary task must produce exactly one model request');
      const text = requestText(requests[0]);
      assert.match(text, /intake only/, 'the intake prompt must reach the model context');
      assert.doesNotMatch(text, /Faulty script/, 'debug context must be withheld before planning and code generation');
      assert.ok(events.some((e) => e.type === 'turn/end'), 'the boundary turn must still complete');
    },
  });
}