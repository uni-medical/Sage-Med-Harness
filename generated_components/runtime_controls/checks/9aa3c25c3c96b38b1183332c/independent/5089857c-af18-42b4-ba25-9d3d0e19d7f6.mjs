export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = 'chk-runtime-' + globalThis.crypto.randomUUID();
  const emptyUid = 'chk-runtime-empty-' + globalThis.crypto.randomUUID();
  const defs = ctx.tools.definitions();
  assert.equal(Array.isArray(defs), true, 'tools.definitions() 返回数组');
  for (const toolName of ['medUserProfileSave', 'medUserProfileRead', 'medUserProfileClear']) {
    assert.ok(defs.some((d) => d?.name === toolName), '注册了工具 ' + toolName);
  }

  const svc = ctx.reflect.get('medUserProfileStore');
  assert.ok(svc, 'medUserProfileStore 服务可用');

  const execTool = async (toolName, argsObj) => {
    const callId = 'chk-' + toolName + '-' + uid;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(argsObj) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, '工具 ' + toolName + ' 返回批次项');
    return hit.result;
  };

  // 负例：无用户 id / 未保存记录时，装配结果不含画像片段
  const beforeAsm = await ctx.systemPrompt.assemble({});
  assert.equal(JSON.stringify(beforeAsm).includes(`[user-profile:${uid}]`), false, '写入前不注入画像');

  // 正常路径：写入用户参数、工具配置与项目历史
  const saveItem = await execTool('medUserProfileSave', {
    userId: uid,
    parameters: { language: 'zh', citationDepth: 'deep' },
    toolConfigs: { webSearch: { topK: 5 } },
    projects: [{ name: 'task-alpha' }],
    sessionSummary: '首次会话摘要',
  });
  assert.equal(saveItem.isError, false, saveItem.error?.message);
  assert.equal(saveItem.value.saved, true, '保存成功');
  assert.equal(saveItem.value.profile.parameters.language, 'zh');

  // 读回：工具与自有服务均可读回
  const readSel = await execTool('medUserProfileRead', { userId: uid });
  assert.equal(readSel.isError, false, readSel.error?.message);
  assert.equal(readSel.value.found, true);
  assert.equal(readSel.value.profile.parameters.citationDepth, 'deep');
  const viaService = svc.get ? svc.get(uid) : null;
  assert.ok(viaService, '服务可读回该用户画像');

  // 注入：带该用户 id 的装配结果出现画像片段且含已保存参数
  const injected = await ctx.systemPrompt.assemble({ session: { metadata: { userId: uid } } });
  const injectedText = JSON.stringify(injected);
  assert.ok(injectedText.includes(`[user-profile:${uid}]`), '有用户 id 时注入画像片段');
  assert.ok(injectedText.includes('citationDepth'), '注入文本包含已保存的参数');

  // 不同用户不串扰
  const other = await ctx.systemPrompt.assemble({ session: { metadata: { userId: emptyUid } } });
  assert.equal(JSON.stringify(other).includes(`[user-profile:${emptyUid}]`), false, '未保存用户不注入');

  // 边界：空 userId 的保存被拒
  const badItem = await execTool('medUserProfileSave', { userId: '   ' });
  assert.equal(badItem.isError, true, '空 userId 被拒');

  // 清空后不再注入
  const clr = await execTool('medUserProfileClear', { userId: uid });
  assert.equal(clr.isError, false, clr.error?.message);
  assert.equal(clr.value.cleared, true);
  const afterAsm = await ctx.systemPrompt.assemble({ session: { metadata: { userId: uid } } });
  assert.equal(JSON.stringify(afterAsm).includes(`[user-profile:${uid}]`), false, '清空后不注入');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = 'chk-integ-' + globalThis.crypto.randomUUID();

  const result = await runTask({
    prompt: '为当前用户保存画像参数 language=zh 并保存一次检索工具配置，然后简要确认完成。',
    responses: [
      {
        tool: 'medUserProfileSave',
        arguments: {
          userId: uid,
          parameters: { language: 'zh' },
          toolConfigs: { webSearch: { topK: 5 } },
          projects: [{ name: 'chk-project' }],
        },
      },
      '简短完成确认',
    ],
  });

  assert.ok(result.requests.length >= 2, '至少发生两次请求');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'medUserProfileSave');
  assert.ok(call?.data?.callId, '找到 medUserProfileSave 工具调用');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, '找到对应工具结果');
  assert.notEqual(message.isError, true, '工具计算未报协议错误');

  const payload = unwrap(message.content);
  assert.equal(payload.saved, true, '画像已保存');
  assert.equal(payload.profile.parameters.language, 'zh', '返回已保存参数');

  const assembled = await ctx.systemPrompt.assemble({ session: { metadata: { userId: uid } } });
  assert.ok(
    JSON.stringify(assembled).includes(`[user-profile:${uid}]`),
    '后续系统提示装配注入该用户画像',
  );
}

function unwrap(raw) {
  if (raw == null) return raw;
  try {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') return JSON.parse(raw[0].text);
    if (typeof raw === 'string') return JSON.parse(raw);
    if (typeof raw.content === 'string') return JSON.parse(raw.content);
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      return JSON.parse(raw.content[0].text);
    }
  } catch {
    return raw;
  }
  return raw;
}
