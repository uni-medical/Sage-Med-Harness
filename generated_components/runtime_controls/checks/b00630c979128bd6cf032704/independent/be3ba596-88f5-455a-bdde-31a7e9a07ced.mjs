export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = 'dbMemSurface-check-' + Date.now() + '-' + Math.random().toString(36).slice(2);

  // 接口暴露断言：工具定义 + 两个系统提示分段
  const defs = ctx.tools.definitions();
  assert.equal(Array.isArray(defs), true, true);
  const defNames = defs.map(d => d && d.name);
  for (const nm of ['dbMemSurface_recordEmpirical', 'dbMemSurface_empiricalPipeline', 'dbMemSurface_updateProcedural']) {
    assert.equal(defNames.includes(nm), true, true);
  }

  // 反␀边界：不存在的工具名应导致协议级报错
  const badBatch = await ctx.tools.execute({
    calls: [{ callType: 'tool-call', id: tag + '-missing', name: 'dbMemSurface_noSuchTool', arguments: '{}' }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find(r => r.callId === tag + '-missing');
  assert.ok(badHit, 'missing tool result entry not found');
  assert.equal(badHit.result.isError, true, true);

  // 正常路径 1：经验记忆管线 integrator 合并，保留数据点、去重
  const dpLine = '[data-point] acc=' + tag + '-0.92';
  const batch = await ctx.tools.execute({
    calls: [
      {
        callType: 'tool-call',
        id: tag + '-pipe',
        name: 'dbMemSurface_empiricalPipeline',
        arguments: JSON.stringify({ prior: 'prev line ' + tag, report: 'finding ' + tag + '\n' + dpLine + '\n' + dpLine })
      },
      {
        callType: 'tool-call',
        id: tag + '-proc',
        name: 'dbMemSurface_updateProcedural',
        arguments: JSON.stringify({ active: 'active overview ' + tag, passive: 'long notes ' + tag })
      }
    ],
    signal: new AbortController().signal
  });

  const pHit = batch.results.find(r => r.callId === tag + '-pipe');
  assert.ok(pHit, 'empiricalPipeline result missing');
  assert.equal(pHit.result.isError, false, pHit.result.error?.message);
  assert.equal(pHit.result.value.received, true, true);
  assert.equal(pHit.result.value.mergedPoints.length, 1, 1);
  assert.equal(pHit.result.value.mergedPoints[0], 'acc=' + tag + '-0.92');
  const merged = pHit.result.value.merged;
  assert.equal(merged.includes('finding ' + tag), true, true);
  assert.equal(merged.includes('prev line ' + tag), true, true);
  // 重复数据行只保留一份（按原文要求裁剪冗余）
  assert.equal(merged.split(dpLine).length - 1, 1, 1);

  const wHit = batch.results.find(r => r.callId === tag + '-proc');
  assert.ok(wHit, 'updateProcedural result missing');
  assert.equal(wHit.result.isError, false, wHit.result.error?.message);
  assert.equal(wHit.result.value.updatedActive, true, true);
  assert.equal(wHit.result.value.updatedPassive, true, true);

  // 实质效果：系统提示组装后出现两个动态记忆分段，且携带本次写入内容
  const assembled = await ctx.systemPrompt.assemble({});
  assert.equal(Array.isArray(assembled.sections), true, true);
  const empSec = assembled.sections.find(s => s && s.name === 'dbMemSurface:empirical');
  assert.ok(empSec, 'dbMemSurface:empirical section missing');
  assert.equal(empSec.text.includes('acc=' + tag + '-0.92'), true, true);
  const procSec = assembled.sections.find(s => s && s.name === 'dbMemSurface:procedural');
  assert.ok(procSec, 'dbMemSurface:procedural section missing');
  assert.equal(procSec.text.includes('active overview ' + tag), true, true);
  assert.equal(procSec.text.includes('long notes ' + tag), true, true);

  // 边界/拒绝路径：空白轮次报告不得合并进经验记忆，数据点集合保持不变
  const negId = tag + '-empty';
  const batch2 = await ctx.tools.execute({
    calls: [{ callType: 'tool-call', id: negId, name: 'dbMemSurface_recordEmpirical', arguments: JSON.stringify({ report: '   ' }) }],
    signal: new AbortController().signal
  });
  const nHit = batch2.results.find(r => r.callId === negId);
  assert.ok(nHit, 'recordEmpirical result missing');
  assert.equal(nHit.result.isError, false, nHit.result.error?.message);
  assert.equal(nHit.result.value.received, false, false);
  assert.equal(nHit.result.value.reason, 'empty-report');

  const assembled2 = await ctx.systemPrompt.assemble({});
  const empSec2 = assembled2.sections.find(s => s && s.name === 'dbMemSurface:empirical');
  assert.ok(empSec2, 'dbMemSurface:empirical section missing after empty report');
  assert.equal(empSec2.text.includes('empty-report'), false, false);
  assert.equal(empSec2.text.includes('acc=' + tag + '-0.92'), true, true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = 'dbMemSurface-int-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  const dpLine = '[data-point] acc=' + tag + '-0.88';

  const result = await runTask({
    prompt: '请使用工具把本轮发现并入经验记忆并更新过程记忆，然后确认完成。',
    responses: [
      {
        tool: 'dbMemSurface_empiricalPipeline',
        arguments: { prior: 'prior ' + tag, report: 'finding ' + tag + '\n' + dpLine }
      },
      {
        tool: 'dbMemSurface_updateProcedural',
        arguments: { active: 'overview ' + tag, passive: 'passive ' + tag }
      },
      '已完成记忆维护：' + tag
    ]
  });

  assert.equal(result.requests.length >= 2, true, result.requests.length);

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

  // 精确关联经验记忆管线调用结果
  const call1 = result.events.find(e => e.type === 'tool/call' && e.data.name === 'dbMemSurface_empiricalPipeline');
  assert.ok(call1?.data?.callId, 'empiricalPipeline tool/call event missing');
  const msg1 = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call1.data.callId)?.data?.message;
  assert.ok(msg1, 'empiricalPipeline tool/result event missing');
  assert.notEqual(msg1.isError, true);
  const payload1 = unwrap(msg1.content);
  assert.equal(payload1.received, true, true);
  assert.equal(payload1.mergedPoints.length, 1, 1);
  assert.equal(payload1.mergedPoints[0], 'acc=' + tag + '-0.88');

  // 精确关联过程记忆更新调用结果
  const call2 = result.events.find(e => e.type === 'tool/call' && e.data.name === 'dbMemSurface_updateProcedural');
  assert.ok(call2?.data?.callId, 'updateProcedural tool/call event missing');
  const msg2 = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId)?.data?.message;
  assert.ok(msg2, 'updateProcedural tool/result event missing');
  assert.notEqual(msg2.isError, true);
  const payload2 = unwrap(msg2.content);
  assert.equal(payload2.updatedActive, true, true);
  assert.equal(payload2.updatedPassive, true, true);

  // 动态注入：后续请求的系统提示应携带本轮写入的经验数据点与过程概览
  const lastReq = result.requests[result.requests.length - 1];
  const allText = JSON.stringify(lastReq?.messages ?? lastReq ?? {});
  assert.equal(allText.includes('acc=' + tag + '-0.88'), true, true);
}
