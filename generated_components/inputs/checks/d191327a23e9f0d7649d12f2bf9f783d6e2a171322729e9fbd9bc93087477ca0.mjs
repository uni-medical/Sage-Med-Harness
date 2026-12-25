export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = globalThis.crypto.randomUUID();
  const toolName = 'passEarlyExitStopAndAnswer';
  const probeName = 'acc-early-exit-probe-' + tag;
  const answerName = 'acc-early-exit-answer-' + tag;

  const definitions = ctx.tools.definitions();
  const registered = definitions.find((d) => d && d.name === toolName);
  assert.ok(registered, 'orchestration tool ' + toolName + ' should be registered on host tools service');

  const probeCalls = [];
  const generatorCalls = [];
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  // 无害探针工具：只记录真实执行次数与参数，作为受控后续动作的接收端观测点。
  ctx.tools.register({
    name: probeName,
    description: 'Acceptance probe tool for early-exit loop control.',
    parameters: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: []
    },
    output: { schema: {}, render },
    execute: async (args) => {
      probeCalls.push(args && typeof args.label === 'string' ? args.label : '');
      return { ran: true, label: args && args.label };
    }
  });

  // 冻结答案生成器替身 pφ：只读取收到的当前轨迹并返回确定性文本，不更新参数。
  ctx.tools.register({
    name: answerName,
    description: 'Frozen answer generator p_phi stand-in for acceptance.',
    parameters: {
      type: 'object',
      properties: {
        query: {},
        image: {},
        context: {},
        trajectory: { type: 'array', items: {} }
      },
      required: []
    },
    output: { schema: {}, render },
    execute: async (args) => {
      const trajectory = args && Array.isArray(args.trajectory) ? args.trajectory.slice() : null;
      generatorCalls.push({ trajectory, query: args && args.query });
      const ids = Array.isArray(trajectory)
        ? trajectory.map((a) => (a && typeof a.tool === 'string' ? a.tool : a && a.action)).join('>')
        : 'none';
      return 'frozen-answer:' + ids;
    }
  });

  const callPlugin = async (payload) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch should return results array');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result for callId should exist');
    return hit.result;
  };

  try {
    // ---------- 正向：a_2 = EARLY EXIT 且启用早停 ----------
    // 动作序列：第 0 步工具 probe-a（真实执行），第 1 步 EARLY EXIT（在工具执行前检查），第 2 步 probe-b（不得执行）。
    const actions = [
      { action: 'tool', tool: probeName, arguments: { label: 'first-' + tag } },
      { action: EXIT_ACTION, arguments: {} },
      { action: 'tool', tool: probeName, arguments: { label: 'after-' + tag } }
    ];
    // 初始已累积轨迹 τ0（来自合成事件流），早停后最终 τ 应为 τ0 + 第0步动作。
    const seed = [{ action: 'tool', tool: 'seed-tool-' + tag, arguments: { label: 'seed' } }];

    probeCalls.length = 0;
    generatorCalls.length = 0;

    const positive = await callPlugin({
      actionEvents: actions,
      trajectory: seed,
      answerGenerator: answerName,
      query: 'synthetic-query-' + tag,
      image: null,
      context: { synthetic: true, tag },
      enableEarlyExit: true
    });

    assert.equal(positive.isError, false, positive.error && positive.error.message);
    const pv = positive.value;
    assert.ok(pv && typeof pv === 'object');

    // 命中早停：只在第 1 步（索引 1）触发，第 1、2 步均被跳过，未执行的后续工具调用数为 0。
    assert.equal(pv.earlyExitHit, true);
    assert.equal(pv.stopIndex, 1);
    assert.deepEqual(pv.skipped, [1, 2]);

    // 探针接收端记录：仅第 0 步工具执行 1 次；EARLY EXIT 本身与第 0 步之后的工具都未被调用。
    const expectedExecuted = ['first-' + tag];
    assert.deepEqual(probeCalls, expectedExecuted, 'EARLY EXIT 本步及后续工具必须零调用');
    assert.equal(probeCalls.length, 1);
    assert.ok(!probeCalls.includes('after-' + tag));

    // 执行日志：仅记录第 0 步真实执行成功，且无任何硬编码或不存在的执行项。
    assert.equal(pv.executed.length, 1);
    assert.equal(pv.executed[0].index, 0);
    assert.equal(pv.executed[0].tool, probeName);
    assert.equal(pv.executed[0].ok, true);

    // 最终 τ = τ0 + a_0；EARLY EXIT 不追加进轨迹。
    const expectedTrajectoryPositive = [seed[0], actions[0]];
    assert.deepEqual(pv.trajectory, expectedTrajectoryPositive);

    // 冻结 pφ 恰好收到当前 τ，并产出最终文本答案。
    assert.equal(generatorCalls.length, 1, '早停后应调用一次冻结答案生成器 pφ');
    assert.deepEqual(generatorCalls[0].trajectory, expectedTrajectoryPositive);
    assert.equal(generatorCalls[0].query, 'synthetic-query-' + tag);
    assert.equal(pv.answerGeneratorCalled, true);
    assert.equal(pv.finalAnswer, 'frozen-answer:seed-tool-' + tag + '>' + probeName);
    assert.equal(pv.generatorError, null);

    // ---------- 负向对照：同一输入序列停用早停 ----------
    // EXIT 仅按原循环基线作为普通工具尝试执行，失败记录后继续，后续 probe-b 仍执行。
    probeCalls.length = 0;
    generatorCalls.length = 0;

    const negative = await callPlugin({
      actionEvents: actions,
      trajectory: seed,
      answerGenerator: answerName,
      query: 'synthetic-query-' + tag,
      image: null,
      context: { synthetic: true, tag },
      enableEarlyExit: false
    });

    assert.equal(negative.isError, false, negative.error && negative.error.message);
    const nv = negative.value;
    assert.ok(nv && typeof nv === 'object');

    assert.equal(nv.earlyExitHit, false, '停用早停时不得产生提前终止');
    assert.equal(nv.stopIndex, -1);
    assert.deepEqual(nv.skipped, []);

    // 探针只记录实际成功的普通工具；EARLY EXIT 尝试执行会失败（非真实工具），因此仅 first/after。
    assert.deepEqual(probeCalls, ['first-' + tag, 'after-' + tag]);
    assert.equal(nv.executed.length, 3);
    assert.equal(nv.executed[1].ok, false);
    assert.equal(nv.executed[2].index, 2);
    assert.equal(nv.executed[2].ok, true);

    // 成功动作才追加进 τ：a_0 与 a_2，EXIT 因执行失败不追加。
    const expectedTrajectoryNegative = [seed[0], actions[0], actions[2]];
    assert.deepEqual(nv.trajectory, expectedTrajectoryNegative);

    assert.equal(generatorCalls.length, 1);
    assert.deepEqual(generatorCalls[0].trajectory, expectedTrajectoryNegative);
    assert.equal(nv.finalAnswer, 'frozen-answer:seed-tool-' + tag + '>' + probeName + '>' + probeName);

    // ---------- 正常路径：启用早停但序列无 EXIT，全部步骤继续执行 ----------
    probeCalls.length = 0;
    generatorCalls.length = 0;

    const noExitActions = [
      { action: 'tool', tool: probeName, arguments: { label: 'x1-' + tag } },
      { action: 'tool', tool: probeName, arguments: { label: 'x2-' + tag } }
    ];
    const noExit = await callPlugin({
      actionEvents: noExitActions,
      trajectory: seed,
      answerGenerator: answerName,
      query: 'synthetic-query-2-' + tag,
      image: null,
      context: { synthetic: true },
      enableEarlyExit: true
    });
    assert.equal(noExit.isError, false, noExit.error && noExit.error.message);
    assert.equal(noExit.value.earlyExitHit, false);
    assert.equal(noExit.value.stopIndex, -1);
    assert.deepEqual(noExit.value.skipped, []);
    assert.deepEqual(probeCalls, ['x1-' + tag, 'x2-' + tag]);
    assert.equal(noExit.value.executed.length, 2);
    assert.deepEqual(noExit.value.trajectory, [seed[0], noExitActions[0], noExitActions[1]]);

    // ---------- 边界：动作标识下划线形式 EARLY_EXIT 同样触发早停 ----------
    probeCalls.length = 0;
    generatorCalls.length = 0;
    const underscoreActions = [
      { action: 'EARLY_EXIT', arguments: {} },
      { action: 'tool', tool: probeName, arguments: { label: 'never-' + tag } }
    ];
    const underscore = await callPlugin({
      actionEvents: underscoreActions,
      trajectory: [],
      answerGenerator: answerName,
      query: 'q3-' + tag,
      image: null,
      context: null,
      enableEarlyExit: true
    });
    assert.equal(underscore.isError, false, underscore.error && underscore.error.message);
    assert.equal(underscore.value.earlyExitHit, true);
    assert.equal(underscore.value.stopIndex, 0);
    assert.deepEqual(underscore.value.skipped, [0, 1]);
    assert.deepEqual(probeCalls, []);
    assert.deepEqual(underscore.value.trajectory, []);
    assert.equal(generatorCalls.length, 1);
    assert.deepEqual(generatorCalls[0].trajectory, []);
    assert.equal(underscore.value.finalAnswer, 'frozen-answer:');

    // ---------- 边界：未提供已注册 answerGenerator 时不编造答案 ----------
    probeCalls.length = 0;
    generatorCalls.length = 0;
    const missingGenerator = await callPlugin({
      actionEvents: [{ action: 'tool', tool: probeName, arguments: { label: 'solo-' + tag } }],
      trajectory: [],
      answerGenerator: 'missing-answer-generator-' + tag,
      query: 'q4-' + tag,
      image: null,
      context: null,
      enableEarlyExit: true
    });
    assert.equal(missingGenerator.isError, false, missingGenerator.error && missingGenerator.error.message);
    assert.equal(missingGenerator.value.finalAnswer, null, '生成器不可用时必须返回 finalAnswer:null，不得编造');
    assert.ok(typeof missingGenerator.value.generatorError === 'string' && missingGenerator.value.generatorError.length > 0);
    assert.deepEqual(probeCalls, ['solo-' + tag]);

    // ---------- 边界：非法输入被拒绝 ----------
    // 缺少必需字段 answerGenerator -> Schema 级 isError
    const badMissingGenerator = await callPlugin({
      actionEvents: [{ action: 'tool', tool: probeName, arguments: { label: 'invalid-' + tag } }]
    });
    assert.equal(badMissingGenerator.isError, true);

    // 非法动作事件（未知动作标识）-> 被拒绝，不执行任何工具且不调用 pφ
    probeCalls.length = 0;
    generatorCalls.length = 0;
    const invalidAction = await callPlugin({
      actionEvents: [{ action: 'not-a-known-action' }],
      trajectory: [],
      answerGenerator: answerName,
      enableEarlyExit: true
    });
    assert.equal(invalidAction.isError, true);
    assert.deepEqual(probeCalls, []);
    assert.equal(generatorCalls.length, 0);

    // 非法 enableEarlyExit 类型 -> 被拒绝
    const badFlag = await callPlugin({
      actionEvents: [{ action: 'tool', tool: probeName, arguments: {} }],
      trajectory: [],
      answerGenerator: answerName,
      enableEarlyExit: 'yes'
    });
    assert.equal(badFlag.isError, true);
  } finally {
    probeCalls.length = 0;
    generatorCalls.length = 0;
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = globalThis.crypto.randomUUID();
  const toolName = 'passEarlyExitStopAndAnswer';
  const probeName = 'plugin-probe-' + tag;
  const answerName = 'plugin-answer-' + tag;

  const probeCalls = [];
  const generatorCalls = [];
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  // 与 runtimeCheck 相同：无害工具替身与冻结答案生成器替身，均经真实 ctx.tools 注册/执行。
  ctx.tools.register({
    name: probeName,
    description: 'Integration probe tool for early-exit loop control.',
    parameters: { type: 'object', properties: { label: { type: 'string' } }, required: [] },
    output: { schema: {}, render },
    execute: async (args) => {
      probeCalls.push(args && typeof args.label === 'string' ? args.label : '');
      return { ran: true, label: args && args.label };
    }
  });
  ctx.tools.register({
    name: answerName,
    description: 'Frozen answer generator p_phi stand-in for integration.',
    parameters: {
      type: 'object',
      properties: { query: {}, image: {}, context: {}, trajectory: { type: 'array', items: {} } },
      required: []
    },
    output: { schema: {}, render },
    execute: async (args) => {
      const trajectory = args && Array.isArray(args.trajectory) ? args.trajectory.slice() : null;
      generatorCalls.push({ trajectory });
      const ids = Array.isArray(trajectory)
        ? trajectory.map((a) => (a && typeof a.tool === 'string' ? a.tool : a && a.action)).join('>')
        : 'none';
      return { answer: 'integration-answer:' + ids };
    }
  });

  try {
    // ---------- 启用路径：runTask 调用注册工具，动作序列含 EARLY EXIT ----------
    // 第 0 步真实 probe 执行；第 1 步 EARLY EXIT 早停；第 2 步 probe 不执行。
    const actionEvents = [
      { action: 'tool', tool: probeName, arguments: { label: 'ok-' + tag } },
      { action: EXIT_ACTION, arguments: {} },
      { action: 'tool', tool: probeName, arguments: { label: 'blocked-' + tag } }
    ];
    const seed = [{ action: 'tool', tool: 'seed-' + tag, arguments: {} }];

    probeCalls.length = 0;
    generatorCalls.length = 0;

    const enabled = await runTask({
      prompt: '调用 ' + toolName + ' 核对早停控制路径。',
      responses: [
        {
          tool: toolName,
          arguments: {
            actionEvents,
            trajectory: seed,
            answerGenerator: answerName,
            query: 'q-enabled-' + tag,
            enableEarlyExit: true
          }
        },
        '完成'
      ]
    });

    assert.ok(Array.isArray(enabled.requests) && enabled.requests.length >= 2, 'runTask 应包含至少一次工具调用与收尾请求');
    assert.ok(Array.isArray(enabled.events));

    const call = enabled.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(call && call.data.callId, '应观察到 orchestration 工具的 tool/call 事件');
    const message = enabled.events.find(
      (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, '应观察到同一 callId 的 tool/result 事件');
    assert.notEqual(message.isError, true);

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', '插件应返回结构化结果对象');
    assert.equal(payload.earlyExitHit, true);
    assert.equal(payload.stopIndex, 1);
    assert.deepEqual(payload.skipped, [1, 2]);
    assert.deepEqual(payload.trajectory, [seed[0], actionEvents[0]]);
    assert.deepEqual(probeCalls, ['ok-' + tag], '启用早停时 EARLY EXIT 及后续工具不得执行');
    assert.equal(generatorCalls.length, 1);
    assert.deepEqual(generatorCalls[0].trajectory, [seed[0], actionEvents[0]]);
    assert.equal(payload.finalAnswer, 'integration-answer:seed-' + tag + '>' + probeName);

    // ---------- 停用路径：同一动作序列 enableEarlyExit=false ----------
    probeCalls.length = 0;
    generatorCalls.length = 0;

    const disabled = await runTask({
      prompt: '调用 ' + toolName + ' 核对停用早停的对照路径。',
      responses: [
        {
          tool: toolName,
          arguments: {
            actionEvents,
            trajectory: seed,
            answerGenerator: answerName,
            query: 'q-disabled-' + tag,
            enableEarlyExit: false
          }
        },
        '完成'
      ]
    });

    assert.ok(Array.isArray(disabled.requests) && disabled.requests.length >= 2);
    const callB = disabled.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(callB && callB.data.callId);
    const messageB = disabled.events.find(
      (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callB.data.callId
    )?.data?.message;
    assert.ok(messageB);
    assert.notEqual(messageB.isError, true);
    const payloadB = unwrap(messageB.content);

    assert.equal(payloadB.earlyExitHit, false, '停用后不得发生提前终止');
    assert.equal(payloadB.stopIndex, -1);
    assert.deepEqual(payloadB.skipped, []);
    assert.deepEqual(probeCalls, ['ok-' + tag, 'blocked-' + tag], '停用后应继续执行后续普通工具');
    assert.deepEqual(payloadB.trajectory, [seed[0], actionEvents[0], actionEvents[2]]);
    assert.equal(generatorCalls.length, 1);
    assert.deepEqual(generatorCalls[0].trajectory, [seed[0], actionEvents[0], actionEvents[2]]);
    assert.equal(payloadB.finalAnswer, 'integration-answer:seed-' + tag + '>' + probeName + '>' + probeName);

    // ---------- 拒绝路径：生成器不可用时返回 null 且不编造 ----------
    probeCalls.length = 0;
    generatorCalls.length = 0;
    const missing = await runTask({
      prompt: '调用 ' + toolName + ' 核对缺少答案生成器的行为。',
      responses: [
        {
          tool: toolName,
          arguments: {
            actionEvents: [{ action: 'tool', tool: probeName, arguments: { label: 'only-' + tag } }],
            trajectory: [],
            answerGenerator: 'no-such-generator-' + tag,
            enableEarlyExit: true
          }
        },
        '完成'
      ]
    });
    const callC = missing.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(callC && callC.data.callId);
    const messageC = missing.events.find(
      (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callC.data.callId
    )?.data?.message;
    assert.ok(messageC);
    assert.notEqual(messageC.isError, true);
    const payloadC = unwrap(messageC.content);
    assert.equal(payloadC.finalAnswer, null);
    assert.ok(typeof payloadC.generatorError === 'string' && payloadC.generatorError.length > 0);
    assert.deepEqual(probeCalls, ['only-' + tag]);
  } finally {
    probeCalls.length = 0;
    generatorCalls.length = 0;
  }
}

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

const EXIT_ACTION = 'EARLY EXIT';
