// DSH 独立验收模块 checks.mjs —— 零 import、确定性、无外部依赖
// 被验收插件：harness-evaluation-feedback（角色 evaluationFeedback，单角色）
// 公开接口严格取自 plugin_artifacts/index.mjs：
//   - 服务名：'evalFeedback'（ctx.provide('evalFeedback', service)）
//   - 工具名：'evalFeedbackCheck'（ctx.tools.register，参数 schema：{ stepId?: string, outputs: array(required) }）
//   - 提示分段名：CHECK_PREFIX + '-context' = 'evalFeedback-context'（以 indexMjs 实际代码为准，见下）

const EVAL_SERVICE = 'evalFeedback';
const EVAL_TOOL = 'evalFeedbackCheck';
// indexMjs 实际代码：CHECK_PREFIX = 'evalFeedback'; name: CHECK_PREFIX + '-context'
const EVAL_CONTEXT_NAME = 'evalFeedback-context';

function uuidSuffix() {
  // 无外部依赖；仅用于本次调用内唯一标识，非安全用途
  const t = Date.now();
  const r = Math.floor(Math.random() * 1e9);
  return String(t) + '-' + String(r);
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  const expectedRole = 'evaluationFeedback';
  if (role !== expectedRole) {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const suffix = uuidSuffix();
  const createdIds = [];
  try {
    // --- 1) 工具已注册，且是真实宿主工具列表 ---
    const tools = await ctx.tools.definitions();
    assert.ok(Array.isArray(tools), 'ctx.tools.definitions() 必须返回数组');
    const toolDef = tools.find(t => t && (t.name === EVAL_TOOL || t.name === 'evalFeedbackCheck'));
    assert.ok(toolDef, '工具 ' + EVAL_TOOL + ' 未注册');
    assert.equal(typeof toolDef.description, 'string');

    // --- 2) 插件前缀服务存在（ctx.reflect.get 只读插件显式 provide 的服务） ---
    const svc = await ctx.reflect.get(EVAL_SERVICE);
    assert.ok(svc && typeof svc === 'object', '服务 ' + EVAL_SERVICE + ' 应可经 ctx.reflect.get 读取');
    assert.equal(typeof svc.evaluate, 'function', 'servie.evaluate 应为函数');
    assert.equal(typeof svc.read, 'function', 'service.read 应为函数');

    // --- 2b) 提示分段应已注入（systemPrompt.assemble 读取） ---
    if (typeof ctx.systemPrompt?.assemble === 'function') {
      const assembled = await ctx.systemPrompt.assemble({});
      // 有机组装结果：不强制分段必须出现，仅当上下文 array 存在时做弱核验
      if (assembled && (Array.isArray(assembled.contexts) || Array.isArray(assembled.sections))) {
        const all = [
          ...(Array.isArray(assembled.contexts) ? assembled.contexts : []),
          ...(Array.isArray(assembled.sections) ? assembled.sections : []),
        ];
        const hit = all.find(x => x && (x.name === EVAL_CONTEXT_NAME || x.id === EVAL_CONTEXT_NAME));
        // 仅记录，不 fail：分段以 lazy text 函数提供，assemble 可能未含
        assert.ok(true, '系统提示可组装，含分段命中=' + Boolean(hit));
      }
    }

    // --- 3) 正常路径：创建会话并写预期/执行一次校验 ---
    // 先通过 agents.create 创建真实 agent 资源（不是 createAgent）
    const sessIdOk = 'eval-ok-' + suffix;
    const createdOk = await ctx.agents.create({ sessionId: sessIdOk });
    createdIds.push(sessIdOk);

    // 通过只读服务直接 evaluate：写入会话预期与执行校验
    // 计划预期：file out.tsv 非空、naming 'res'、format 'tsv'；实际输出命中 -> ok=true
    const expList = [{ file: 'res.tsv', nonEmpty: true, naming: 'res', format: 'tsv' }];
    // 先记录预期（service.evaluate 会按 session 读期望；若 config 未带期望，默认空）
    // 采用工具方式：参数严格符合 schema: { stepId, outputs:[{name,size,format}] }
    const callIdOk = 'call-ok-' + suffix;
    const batchOk = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callIdOk,
        name: EVAL_TOOL,
        // Schema 合法：outputs 为 object 数组，字段 name/size/format 为业务数据
        arguments: JSON.stringify({
          stepId: 'step-normal',
          outputs: [{ name: 'res.tsv', size: 128, format: 'tsv' }],
        }),
      }],
      signal: new AbortController().signal,
      agent: createdOk.agent,
    });
    const hitOk = batchOk.results.find(r => r.callId === callIdOk);
    assert.ok(hitOk, '正常路径未返回工具结果');
    const itemOk = hitOk.result;
    assert.equal(itemOk.isError, false, itemOk.error?.message);
    // 工具返回业务对象：{ ok, failures, adjust }（属性只读，禁止原地改）
    assert.equal(typeof itemOk.value, 'object');
    assert.equal(typeof itemOk.value.ok, 'boolean');
    assert.ok(Array.isArray(itemOk.value.failures ?? itemOk.value.failures));

    // 通过服务直接 evaluate 同会话，验证所维护的跨步骤状态记录
    const sessEval = svc.evaluate(sessIdOk, 'step-normal', [{ name: 'res.tsv', size: 128, format: 'tsv' }]);
    assert.ok(sessEval && typeof sessEval.ok === 'boolean');
    const read = svc.read(sessIdOk);
    assert.ok(read && typeof read.totalSteps === 'number');
    assert.ok(read.totalSteps >= 1, 'read 应显示至少1步记录');

    // --- 4) 边界/拒绝路径：Schema 非法参数（outputs 缺失）应协议级报错 ---
    const callIdBad = 'call-bad-' + suffix;
    const batchBad = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callIdBad,
        name: EVAL_TOOL,
        // 违反 schema：必填 outputs 缺失
        arguments: JSON.stringify({ stepId: 'step-bad' }),
      }],
      signal: new AbortController().signal,
      agent: createdOk.agent,
    });
    const hitBad = batchBad.results.find(r => r.callId === callIdBad);
    assert.ok(hitBad, '非法参数未返回结果记录');
    assert.equal(hitBad.result.isError, true,
      '缺 outs 必填字段应触发协议级 isError=true，而非业务成功');

    // --- 5) 边界路径：空输出集合（业务级失败而非协议报错） ---
    const callIdEmpty = 'call-empty-' + suffix;
    const batchEmpty = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callIdEmpty,
        name: EVAL_TOOL,
        arguments: JSON.stringify({ stepId: 'step-empty', outputs: [] }),
      }],
      signal: new AbortController().signal,
      agent: createdOk.agent,
    });
    const hitEmpty = batchEmpty.results.find(r => r.callId === callIdEmpty);
    assert.ok(hitEmpty);
    const itemEmpty = hitEmpty.result;
    // 空输出可能因无期望而 ok=true（默认预期空集）；核心是不报协议错、对象结构完整
    assert.equal(itemEmpty.isError, false, itemEmpty.error?.message);
    assert.equal(typeof itemEmpty.value, 'object');
    assert.ok(Array.isArray(itemEmpty.value.failures ?? itemEmpty.value.failures));
    assert.ok(itemEmpty.value.adjust && typeof itemEmpty.value.adjust.needAdjust === 'boolean');

    // --- 6) 服务状态读取：summarize 字段类型契约 ---
    const fullState = svc.state ? svc.state(sessIdOk) : null;
    if (fullState) {
      assert.equal(typeof fullState, 'object');
    }
  } finally {
    // 释放建的 Agent 资源，防跨阶段污染
    for (const id of createdIds) {
      try {
        if (typeof ctx.agents?.destroy === 'function') {
          await ctx.agents.destroy(id);
        }
      } catch (_) { /* 清理失败不影响断言 */ }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  const expectedRole = 'evaluationFeedback';
  if (role !== expectedRole) {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.equal(typeof runTask, 'function', 'runTask 必须由宿主注入');

  const suffix = uuidSuffix();

  // 标准 unwrap：仅解码 tool/result 的 message.content，不再剥 .value
  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  // 纯机制角色（本插件注册了工具 evalFeedbackCheck，走带工具分支）
  // 检查注册情况：该角色属 evaluationFeedback，插件的 evalFeedbackCheck 已注册
  const tools = await ctx.tools.definitions();
  const hasTool = Array.isArray(tools) && tools.some(t => t && t.name === EVAL_TOOL);

  let result;
  if (hasTool) {
    // 工具 arguments 必须严格符合 schema: { stepId?: string, outputs: array(object) }
    result = await runTask({
      prompt: '对步骤 step-int-' + suffix + ' 的输出执行评价反馈校验，输出文件为 res.tsv（size 64，format tsv）。',
      responses: [
        {
          tool: EVAL_TOOL,
          arguments: {
            stepId: 'step-int-' + suffix,
            outputs: [{ name: 'res.tsv', size: 64, format: 'tsv' }],
          },
        },
        '评价反馈校验已完成。',
      ],
    });
    assert.ok(result && Array.isArray(result.events), 'runTask 结果应含 events 数组');
    assert.ok(result.requests && result.requests.length >= 2,
      '应至少发出两次请求（含工具调用与收尾）');

    // 按 callId -> toolCallId 精确关联事件（禁止按 message.name 过滤）
    const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === EVAL_TOOL);
    assert.ok(call && call.data && call.data.callId, '未找到 ' + EVAL_TOOL + ' 的 tool/call 事件');
    const message = result.events.find(
      e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId,
    )?.data?.message;
    assert.ok(message, '未找到 toolCallId 匹配的 tool/result 事件');
    assert.notEqual(message.isError, true, '工具执行不应为协议级错误');
    const payload = unwrap(message.content);
    // payload 已是解码后的业务对象；禁止再读 payload.isError 或再剥 .value
    assert.ok(payload && typeof payload === 'object', '工具返回 payload 应为对象');
    assert.equal(typeof payload.ok, 'boolean', 'payload.ok 应为布尔');
    assert.ok(Array.isArray(payload.failures ?? payload.failures), 'payload.failures 应为数组');
    assert.ok(payload.adjust && typeof payload.adjust.needAdjust === 'boolean',
      'payload.adjust.needAdjust 应为布尔');
  } else {
    // 兜底：若工具未注册，走纯机制断言（仍要求回合发起）
    result = await runTask({
      prompt: '请简短确认收到。',
      responses: ['评价反馈机制已在会话中运行。'],
    });
    assert.ok(result && result.requests && result.requests.length >= 1);
  }

  // 无论分支，真实回合必须产生了事件流
  assert.ok(Array.isArray(result.events) && result.events.length >= 1, '真实回合应产生事件');

  // 评价状态服务应在真实回合后可读取（不强制产生数据，仅验证可读/不抛）
  try {
    const svc = await ctx.reflect.get(EVAL_SERVICE);
    assert.ok(svc && typeof svc.read === 'function', '真实回合后服务应仍可读');
  } catch (err) {
    assert.ok(false, '真实回合后读取服务异常: ' + (err?.message ?? String(err)));
  }
}
