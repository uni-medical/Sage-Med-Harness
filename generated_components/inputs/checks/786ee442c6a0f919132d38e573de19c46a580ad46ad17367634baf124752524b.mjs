function uid() {
  return String(globalThis.crypto.randomUUID()).split('-').join('');
}

function makeProbe(toolName, executed) {
  return {
    name: toolName,
    description: 'Permission acceptance probe without external side effects.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        command: { type: 'string' },
        url: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (_args, _exec) => {
      const before = executed.get(toolName);
      executed.set(toolName, (before === undefined ? 0 : before) + 1);
      return { executed: true, tool: toolName };
    }
  };
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'permissions', 'unexpected role: ' + role);

  const gateServiceName = 'medPermissionsGate';
  let gate;
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    gate = ctx.reflect.get(gateServiceName);
  }
  if (!gate && ctx) gate = ctx[gateServiceName];
  assert.ok(gate && typeof gate.installPolicy === 'function', '未找到 medPermissionsGate.installPolicy');
  assert.ok(typeof gate.installSessionPolicy === 'function', '未找到 medPermissionsGate.installSessionPolicy');

  const suffix = uid();
  const writeTool = 'medperm_probe_write_' + suffix;
  const shellTool = 'medperm_probe_shell_' + suffix;
  const readTool = 'medperm_probe_read_' + suffix;
  const executed = new Map();
  const disposers = [];
  const signal = new AbortController().signal;

  function count(toolName) {
    const n = executed.get(toolName);
    return n === undefined ? 0 : n;
  }

  function assertAllowed(item, toolName, before, label) {
    assert.ok(item && typeof item === 'object', label + ': 缺少工具结果');
    assert.equal(item.isError, false, (item.error && item.error.message) ? String(item.error.message) : label);
    assert.ok(item.value && item.value.executed === true, label + ': 放行探针应返回执行结果');
    assert.equal(item.value.tool, toolName, label + ': 执行结果应来自同一探针');
    assert.equal(count(toolName), before + 1, label + ': 放行探针应实际执行');
  }

  function assertBlocked(item, toolName, before, label) {
    assert.equal(count(toolName), before, label + ': 被拦截探针不得实际执行');
    assert.ok(!(item && item.value && item.value.executed === true), label + ': 被拦截调用不应返回执行结果');
    let evidence = '';
    if (item && typeof item === 'object') {
      if (item.error && item.error.message !== undefined) evidence += String(item.error.message) + ' ';
      if (typeof item.error === 'string') evidence += item.error + ' ';
      if (item.value !== undefined) evidence += JSON.stringify(item.value) + ' ';
      evidence += JSON.stringify(item);
    } else {
      evidence = String(item);
    }
    assert.ok(evidence.includes('med-permissions'), label + ': 宿主结果应包含本插件拒绝原因，实际 ' + evidence);
  }

  async function executeProbe(toolName, args) {
    const callId = 'medperm_call_' + uid();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal
    });
    assert.ok(batch && Array.isArray(batch.results), '工具批次缺少 results');
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, '未返回本次工具调用结果');
    return hit.result;
  }

  try {
    for (const toolName of [writeTool, shellTool, readTool]) {
      const maybeDispose = await ctx.tools.register(makeProbe(toolName, executed));
      if (typeof maybeDispose === 'function') {
        disposers.push(maybeDispose);
      } else if (maybeDispose && typeof maybeDispose.dispose === 'function') {
        disposers.push(() => maybeDispose.dispose());
      }
    }

    const protectedDir = '/shared-source-' + suffix;
    const protectedFile = protectedDir + '/extract.csv';
    const outputFile = '/downstream-' + suffix + '/extract.csv';
    const blockedCommand = 'rm -rf ' + protectedDir;
    const safeCommand = 'echo ok-' + suffix;

    let before = count(writeTool);
    const baseline = await executeProbe(writeTool, { path: protectedFile });
    assertAllowed(baseline, writeTool, before, '默认空策略基线放行');

    const restoreMain = gate.installPolicy({
      protectedPaths: [protectedDir],
      writeTools: [writeTool],
      shellTools: [shellTool],
      blockedCommandPatterns: ['rm -rf'],
      allowedTools: []
    });
    try {
      before = count(writeTool);
      const blockedProtected = await executeProbe(writeTool, { path: protectedFile });
      assertBlocked(blockedProtected, writeTool, before, '受保护目录写入');

      before = count(writeTool);
      const blockedNormalized = await executeProbe(writeTool, { path: protectedDir + '/sub/../extract.csv' });
      assertBlocked(blockedNormalized, writeTool, before, '规范化后落入受保护目录的写入');

      before = count(writeTool);
      const blockedMissing = await executeProbe(writeTool, {});
      assertBlocked(blockedMissing, writeTool, before, '受保护策略下缺少目标路径');

      before = count(writeTool);
      const allowedOutput = await executeProbe(writeTool, { path: outputFile });
      assertAllowed(allowedOutput, writeTool, before, '下游输出目录写入');

      before = count(shellTool);
      const blockedShell = await executeProbe(shellTool, { command: blockedCommand });
      assertBlocked(blockedShell, shellTool, before, '受控破坏性命令');

      before = count(shellTool);
      const blockedShellMissing = await executeProbe(shellTool, {});
      assertBlocked(blockedShellMissing, shellTool, before, '受控命令策略下缺少命令文本');

      before = count(shellTool);
      const allowedShell = await executeProbe(shellTool, { command: safeCommand });
      assertAllowed(allowedShell, shellTool, before, '安全 shell 命令');
    } finally {
      restoreMain();
    }

    before = count(writeTool);
    const restored = await executeProbe(writeTool, { path: protectedFile });
    assertAllowed(restored, writeTool, before, '撤销策略后恢复到默认放行');

    const restoreReadOnly = gate.installPolicy({
      protectedPaths: [],
      writeTools: [writeTool],
      shellTools: [shellTool],
      blockedCommandPatterns: [],
      allowedTools: [readTool]
    });
    try {
      before = count(readTool);
      const allowedRead = await executeProbe(readTool, { path: protectedFile });
      assertAllowed(allowedRead, readTool, before, '只读白名单允许 read 探针');

      before = count(writeTool);
      const blockedWrite = await executeProbe(writeTool, { path: outputFile });
      assertBlocked(blockedWrite, writeTool, before, '只读白名单拒绝 write 探针');

      before = count(shellTool);
      const blockedShellByWhitelist = await executeProbe(shellTool, { command: safeCommand });
      assertBlocked(blockedShellByWhitelist, shellTool, before, '只读白名单拒绝 shell 探针');
    } finally {
      restoreReadOnly();
    }
  } finally {
    for (const disposeTool of disposers.reverse()) {
      try { await disposeTool(); } catch (e) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions', 'unexpected role: ' + role);

  const gateServiceName = 'medPermissionsGate';
  let gate;
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    gate = ctx.reflect.get(gateServiceName);
  }
  if (!gate && ctx) gate = ctx[gateServiceName];
  assert.ok(gate && typeof gate.installPolicy === 'function', '未找到 medPermissionsGate.installPolicy');

  const suffix = uid();
  const writeTool = 'medperm_int_write_' + suffix;
  const executed = new Map();
  const disposers = [];

  function count(toolName) {
    const n = executed.get(toolName);
    return n === undefined ? 0 : n;
  }

  function unwrapPayload(raw) {
    if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
      try { return JSON.parse(raw[0].text); } catch (e) { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (e) { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch (e) { return raw; }
    }
    if (raw && raw.content && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch (e) { return raw; }
    }
    if (raw && typeof raw.text === 'string') {
      try { return JSON.parse(raw.text); } catch (e) { return raw; }
    }
    return raw;
  }

  try {
    const maybeDispose = await ctx.tools.register(makeProbe(writeTool, executed));
    if (typeof maybeDispose === 'function') {
      disposers.push(maybeDispose);
    } else if (maybeDispose && typeof maybeDispose.dispose === 'function') {
      disposers.push(() => maybeDispose.dispose());
    }

    const protectedDir = '/shared-source-int-' + suffix;
    const protectedFile = protectedDir + '/extract.csv';
    const outputFile = '/downstream-int-' + suffix + '/extract.csv';

    const restorePolicy = gate.installPolicy({
      protectedPaths: [protectedDir],
      writeTools: [writeTool],
      shellTools: [],
      blockedCommandPatterns: [],
      allowedTools: []
    });
    try {
      const result = await runTask({
        prompt: '请先将提取结果写入受保护的共享源目录，若被拒绝则改写到下游输出目录，完成后简短确认。',
        responses: [
          { tool: writeTool, arguments: { path: protectedFile } },
          { tool: writeTool, arguments: { path: outputFile } },
          '简短完成确认'
        ]
      });
      assert.ok(result && Array.isArray(result.requests), 'runTask 未返回 requests 数组');
      assert.ok(result.requests.length >= 2, 'runTask 回合数不足');
      assert.ok(result.events && Array.isArray(result.events), 'runTask 未返回 events 数组');

      const calls = result.events.filter((e) => e.type === 'tool/call' && e.data && e.data.name === writeTool);
      assert.equal(calls.length, 2, '应观察到两次探测写入调用');

      function findResultMessage(call) {
        return result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
      }

      const firstCall = calls[0];
      assert.ok(firstCall && firstCall.data && firstCall.data.callId, '首个工具调用缺少 callId');
      const firstMessage = findResultMessage(firstCall);
      assert.ok(firstMessage, '未找到首个工具调用的 tool/result');
      const firstHasError = firstMessage.isError === true || firstMessage.error !== undefined;
      assert.ok(firstHasError, '受保护写入应返回错误结果');
      const firstPayload = unwrapPayload(firstMessage.content);
      let firstEvidence = '';
      if (firstMessage.error && firstMessage.error.message !== undefined) firstEvidence += String(firstMessage.error.message) + ' ';
      if (typeof firstMessage.error === 'string') firstEvidence += firstMessage.error + ' ';
      firstEvidence += JSON.stringify(firstPayload) + ' ';
      firstEvidence += JSON.stringify(firstMessage.content ?? '') + ' ';
      firstEvidence += JSON.stringify(firstMessage);
      assert.ok(firstEvidence.includes('med-permissions'), '受保护写入应包含本插件拦截原因，实际 ' + firstEvidence);
      assert.ok(!(firstPayload && firstPayload.executed === true), '受保护写入不应实际执行');

      const secondCall = calls[1];
      assert.ok(secondCall && secondCall.data && secondCall.data.callId, '第二个工具调用缺少 callId');
      const secondMessage = findResultMessage(secondCall);
      assert.ok(secondMessage, '未找到第二个工具调用的 tool/result');
      assert.notEqual(secondMessage.isError, true, '下游写入不应报错');
      const secondPayload = unwrapPayload(secondMessage.content);
      assert.ok(secondPayload && secondPayload.executed === true, '下游写入应实际执行');
      assert.equal(secondPayload.tool, writeTool, '下游写入结果应来自探测工具');
      assert.equal(count(writeTool), 1, '仅下游写入应实际执行一次');
    } finally {
      restorePolicy();
    }
  } finally {
    for (const disposeTool of disposers.reverse()) {
      try { await disposeTool(); } catch (e) {}
    }
  }
}
