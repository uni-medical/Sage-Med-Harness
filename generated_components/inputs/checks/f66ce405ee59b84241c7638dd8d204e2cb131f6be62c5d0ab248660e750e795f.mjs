export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role && role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = 'rc-' + String(Date.now()) + '-' + Math.floor(Math.random() * 1e9);

  // 1. 公开接口核实：工具定义与插件服务均来自 indexMjs 的显式注册
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  const statusDef = defs.find((d) => d && (d.name === 'medFeedEvalStatus' || d.tool?.name === 'medFeedEvalStatus'));
  assert.ok(statusDef, 'medFeedEvalStatus tool not registered');

  const svc = ctx.reflect.get('medFeedEval');
  assert.ok(svc, 'medFeedEval service not provided');
  assert.equal(typeof svc.evaluate, 'function', 'medFeedEval.evaluate must be a function');
  assert.equal(typeof svc.status, 'function', 'medFeedEval.status must be a function');

  // 2. 正常路径：inference 阶段提交存在性可校验的脚本，通过
  //    原文规则：Inference 步骤需校验收脚本存在、参数/命名以及可运行性
  const scriptName = 'infer_' + suffix + '.py';
  const okInf = svc.evaluate(
    { content: JSON.stringify({ inference_path: scriptName }) },
    { stage: 'inference', ctx: null }
  );
  assert.equal(okInf.passed, true, 'inference submission with inference_path and no fs context should pass');
  assert.equal(okInf.value.inference_path, scriptName);
  assert.ok(Array.isArray(okInf.errors) && okInf.errors.length === 0);

  // 3. 边界/非法路径：结构性无效 JSON 必须被拒绝，且错误前缀为 structure:
  const bad = svc.evaluate({ content: '{not-json-' + suffix }, { stage: 'any' });
  assert.equal(bad.passed, false, 'invalid JSON submission must be rejected');
  assert.ok(
    Array.isArray(bad.errors) && bad.errors.length > 0 &&
      String(bad.errors[0]).slice(0, 'structure:'.length) === 'structure:',
    'structural error must start with structure:'
  );

  // 4. 功能性拒绝路径：Training 步骤缺少 training_path / artifacts_path
  const missingTrain = svc.evaluate({ content: JSON.stringify({}) }, { stage: 'training' });
  assert.equal(missingTrain.passed, false, 'training submission missing script/artifacts must be rejected');
  assert.ok(
    missingTrain.errors.some((e) => String(e).includes('training script path missing')),
    'missing training script path error expected'
  );

  // 5. 数组形态 JSON 不属于对象，应被判为结构失败
  const arrayJson = svc.evaluate({ content: JSON.stringify([1, 2, 3]) }, { stage: 'any' });
  assert.equal(arrayJson.passed, false, 'JSON array submission must be rejected');

  // 6. 会话隔离：不同 sessionId 的状态互不污染
  const sidA = 'sessA-' + suffix;
  const sidB = 'sessB-' + suffix;
  const stA = svc.status(sidA);
  assert.equal(Array.isArray(stA.passed), true);
  assert.equal(Array.isArray(stA.pending), true);
  const stB = svc.status(sidB);
  assert.equal(stB.passed.length, 0);
  assert.equal(stB.pending.length, 0);

  // 7. 通过真实宿主工具通道读取状态（按 callId 关联，不 unwrap，不修改只读 value）
  const callId = 'call-' + suffix;
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: 'medFeedEvalStatus',
        arguments: JSON.stringify({ sessionId: sidA }),
      },
    ],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'medFeedEvalStatus tool result missing');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.sessionId, sidA);
  assert.equal(Array.isArray(item.value.passed), true);
  assert.equal(Array.isArray(item.value.pending), true);
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role && role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = 'ic-' + String(Date.now()) + '-' + Math.floor(Math.random() * 1e9);

  function nonWrappingDecode(raw) {
    if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  // 9.1 公开工具在真实回合中的可调用性
  const sessionId = 'itgSess-' + suffix;
  const result = await runTask({
    prompt: 'Report the evaluation-feedback validation status by calling the status tool for this session.',
    responses: [
      { tool: 'medFeedEvalStatus', arguments: { sessionId } },
      'Done: validation status reported.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'expected at least 2 LLM requests when a tool is called');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medFeedEvalStatus');
  assert.ok(call && call.data && call.data.callId, 'medFeedEvalStatus tool/call event missing');

  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'matching tool/result message missing for callId ' + call.data.callId);
  assert.notEqual(message.isError, true, 'medFeedEvalStatus tool call must not be an error');

  const payload = nonWrappingDecode(message.content);
  assert.equal(payload.sessionId, sessionId);
  assert.equal(Array.isArray(payload.passed), true);
  assert.equal(Array.isArray(payload.pending), true);

  // 9.2 插件机制在真实会话中生效：服务状态可读、评价函数可校验
  const svc = ctx.reflect.get('medFeedEval');
  assert.ok(svc, 'medFeedEval service not provided');
  const st = svc.status(sessionId);
  assert.equal(Array.isArray(st.passed), true);
  assert.equal(Array.isArray(st.pending), true);

  const passed = svc.evaluate(
    { content: JSON.stringify({ inference_path: 'infer_' + suffix + '.py' }) },
    { stage: 'inference', ctx: null }
  );
  assert.equal(passed.passed, true, 'valid inference submission should pass in integration context');

  // 拒绝路径：训练步骤缺失关键字段，须返回错误反馈文本要求重提交
  const rejected = svc.evaluate({ content: JSON.stringify({}) }, { stage: 'training' });
  assert.equal(rejected.passed, false, 'invalid training submission must be rejected');
  assert.ok(
    rejected.errors.some((e) => String(e).includes('training script path missing')),
    'training missing script path must be reported'
  );
}
