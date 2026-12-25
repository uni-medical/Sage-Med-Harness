function uniqueId() {
  return globalThis.crypto.randomUUID();
}

function targetsOf(routes) {
  return routes.map((route) => route.to);
}

function decodeToolPayload(raw) {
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

async function callPluginTool(ctx, assert, toolName, args) {
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'host ctx.tools.execute unavailable');
  const callId = 'call-' + uniqueId();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch did not return results array');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'tool result for callId missing');
  const item = hit.result;
  assert.ok(item && typeof item === 'object', 'tool result envelope missing');
  const protocolMessage = (item.error && typeof item.error.message === 'string') ? item.error.message : 'tool call returned protocol error';
  assert.equal(item.isError, false, protocolMessage);
  return item.value;
}

async function runScriptedToolTask(runTask, assert, toolName, args) {
  assert.ok(typeof runTask === 'function', 'runTask unavailable');
  const result = await runTask({
    prompt: '执行合成通道协调工具调用，只处理抽象事件并完成本回合。',
    responses: [
      { tool: toolName, arguments: args },
      '已完成合成通道协调验证。'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'tool task must produce at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events array');
  const call = result.events.find((event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call && call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'tool/call event with callId missing');
  const resultEvent = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent, 'matching tool/result event missing');
  const message = resultEvent.data.message;
  const messageError = (message.error && typeof message.error.message === 'string') ? message.error.message : 'tool result marked isError';
  assert.notEqual(message.isError, true, messageError);
  const payload = decodeToolPayload(message.content);
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'decoded tool payload must be an object');
  return payload;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    assert.ok(ctx && ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions unavailable');
    assert.ok(typeof ctx.tools.execute === 'function', 'ctx.tools.execute unavailable');
    assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get unavailable');

    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    const toolDef = defs.find((def) => def && def.name === 'medIndepChannelRoute');
    assert.ok(toolDef, 'medIndepChannelRoute is not registered');

    const service = await ctx.reflect.get('medIndepChannel');
    assert.ok(service && typeof service.dispatch === 'function' && typeof service.snapshot === 'function', 'medIndepChannel service missing dispatch/snapshot');

    const tag = uniqueId();

    // 首次 configure 缺 switchOn 必须业务拒绝并报告 switchOn
    const missingSwitchId = 'cfg-missing-' + tag;
    const missingSwitch = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: missingSwitchId,
      chairId: 'mod-missing',
      panel: ['p-missing']
    });
    assert.equal(missingSwitch.ok, false, 'configure without switchOn must be rejected');
    assert.equal(missingSwitch.reason, 'missing required config: switchOn');
    assert.deepEqual(missingSwitch.routes, []);

    // 正向：开启开关，本轮新增专科在生成 B_t 时转为 auxiliary
    const posId = 'pos-' + tag;
    const posCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: posId,
      switchOn: true,
      chairId: 'modA',
      panel: ['pA1', 'pA2']
    });
    assert.equal(posCfg.ok, true, posCfg.reason);
    assert.equal(posCfg.state.switchOn, true);
    assert.deepEqual(posCfg.state.originalPanel, ['pA1', 'pA2']);

    const posRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: posId,
      agents: ['sA1']
    });
    assert.equal(posRec.ok, true, posRec.reason);
    assert.equal(posRec.state.channels.sA1, 'shared');
    assert.deepEqual(posRec.routes, []);

    const briefIdA = 'BtA-' + tag;
    const briefContentA = 'synthetic evidence brief A ' + tag;
    const posBrief = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: posId,
      briefId: briefIdA,
      content: briefContentA
    });
    assert.equal(posBrief.ok, true, posBrief.reason);
    // 只有主持人、原面板收到 B_t；新招募专科 sA1 被排除
    assert.deepEqual(targetsOf(posBrief.routes), ['modA', 'pA1', 'pA2']);
    assert.equal(posBrief.routes.every((route) => route.kind === 'evidence-brief' && route.includesBrief === true && route.briefId === briefIdA), true);
    assert.equal(posBrief.routes.some((route) => route.to === 'sA1'), false);
    assert.equal(posBrief.state.channels.sA1, 'auxiliary');
    assert.deepEqual(posBrief.state.sharedTrace, [
      { seq: 1, kind: 'evidence-brief', from: null, briefId: briefIdA, content: briefContentA }
    ]);

    const traceBeforeAuxA = JSON.stringify(posBrief.state.sharedTrace);
    const auxContentA = 'synthetic auxiliary assessment A ' + tag;
    const posAux = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: posId,
      from: 'sA1',
      content: auxContentA
    });
    assert.equal(posAux.ok, true, posAux.reason);
    assert.deepEqual(posAux.routes, [
      { to: 'modA', kind: 'auxiliary-assessment', from: 'sA1', briefId: null, includesBrief: false }
    ]);
    assert.deepEqual(posAux.state.auxiliaryInputs, [
      { from: 'sA1', content: auxContentA, to: 'modA' }
    ]);
    assert.equal(JSON.stringify(posAux.state.sharedTrace), traceBeforeAuxA);
    assert.equal(posAux.state.routes.some((route) => route.to === 'sA1'), false);

    const panelContentA = 'synthetic panel discussion A ' + tag;
    const posPanel = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: posId,
      from: 'pA1',
      content: panelContentA
    });
    assert.equal(posPanel.ok, true, posPanel.reason);
    assert.deepEqual(targetsOf(posPanel.routes), ['modA', 'pA2']);
    assert.equal(posPanel.routes.every((route) => route.kind === 'discussion' && route.from === 'pA1' && route.briefId === briefIdA && route.includesBrief === true), true);
    assert.equal(posPanel.state.sharedTrace.some((entry) => entry.from === 'sA1'), false);
    assert.deepEqual(posPanel.state.sharedTrace[1], {
      seq: 2,
      kind: 'discussion',
      from: 'pA1',
      briefId: briefIdA,
      content: panelContentA
    });

    const posSnap = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'snapshot',
      coordinationId: posId
    });
    assert.equal(posSnap.ok, true);
    assert.equal(posSnap.exists, true);
    assert.equal(posSnap.state.channels.sA1, 'auxiliary');
    assert.equal(posSnap.state.routes.some((route) => route.to === 'sA1'), false);
    assert.equal(posSnap.state.sharedTrace.some((entry) => entry.from === 'sA1'), false);

    // 反向：关闭开关时同一事件顺序保持朴素组合
    const negId = 'neg-' + tag;
    const negCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: negId,
      switchOn: false,
      chairId: 'modB',
      panel: ['pB1', 'pB2']
    });
    assert.equal(negCfg.ok, true, negCfg.reason);
    assert.equal(negCfg.state.switchOn, false);

    const negRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: negId,
      agents: ['sB1']
    });
    assert.equal(negRec.ok, true, negRec.reason);
    assert.equal(negRec.state.channels.sB1, 'shared');

    const briefIdB = 'BtB-' + tag;
    const negBrief = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: negId,
      briefId: briefIdB,
      content: 'synthetic evidence brief B ' + tag
    });
    assert.equal(negBrief.ok, true, negBrief.reason);
    assert.deepEqual(targetsOf(negBrief.routes), ['modB', 'pB1', 'pB2', 'sB1']);
    assert.equal(negBrief.routes.every((route) => route.kind === 'evidence-brief' && route.includesBrief === true), true);
    assert.equal(negBrief.state.channels.sB1, 'shared');

    const specContentB = 'synthetic specialist discussion B ' + tag;
    const negSpecMsg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: negId,
      from: 'sB1',
      content: specContentB
    });
    assert.equal(negSpecMsg.ok, true, negSpecMsg.reason);
    assert.deepEqual(targetsOf(negSpecMsg.routes), ['modB', 'pB1', 'pB2']);
    assert.equal(negSpecMsg.routes.every((route) => route.kind === 'discussion' && route.from === 'sB1' && route.briefId === briefIdB && route.includesBrief === true), true);
    assert.deepEqual(negSpecMsg.state.auxiliaryInputs, []);
    assert.equal(negSpecMsg.state.sharedTrace.some((entry) => entry.kind === 'discussion' && entry.from === 'sB1' && entry.content === specContentB), true);

    const negPanelMsg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: negId,
      from: 'pB1',
      content: 'synthetic panel reply B ' + tag
    });
    assert.equal(negPanelMsg.ok, true, negPanelMsg.reason);
    assert.deepEqual(targetsOf(negPanelMsg.routes), ['modB', 'pB2', 'sB1']);
    assert.equal(negPanelMsg.routes.every((route) => route.kind === 'discussion' && route.from === 'pB1' && route.includesBrief === true), true);

    // 状态按 coordinationId 隔离：反向流程不应改变正向状态
    const posAfterNeg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'snapshot',
      coordinationId: posId
    });
    assert.equal(posAfterNeg.exists, true);
    assert.equal(posAfterNeg.state.channels.sA1, 'auxiliary');
    assert.deepEqual(posAfterNeg.state.auxiliaryInputs, [
      { from: 'sA1', content: auxContentA, to: 'modA' }
    ]);
    assert.equal(posAfterNeg.state.sharedTrace.some((entry) => entry.from === 'sB1'), false);

    // 未生成 B_t 时保持朴素组合
    const noBriefId = 'nobrief-' + tag;
    const noBriefCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: noBriefId,
      switchOn: true,
      chairId: 'modC',
      panel: ['pC1']
    });
    assert.equal(noBriefCfg.ok, true, noBriefCfg.reason);
    const noBriefRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: noBriefId,
      agents: ['sC1']
    });
    assert.equal(noBriefRec.ok, true, noBriefRec.reason);
    assert.equal(noBriefRec.state.channels.sC1, 'shared');
    const noBriefMsg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: noBriefId,
      from: 'sC1',
      content: 'synthetic specialist message before any brief C ' + tag
    });
    assert.equal(noBriefMsg.ok, true, noBriefMsg.reason);
    assert.deepEqual(targetsOf(noBriefMsg.routes), ['modC', 'pC1']);
    assert.equal(noBriefMsg.routes.every((route) => route.kind === 'discussion' && route.briefId === null && route.includesBrief === false), true);
    assert.deepEqual(noBriefMsg.state.auxiliaryInputs, []);
    assert.equal(noBriefMsg.state.sharedTrace.some((entry) => entry.from === 'sC1'), true);

    // B_t 已存在后新招募：开启时立即 auxiliary，关闭时收到既有 B_t
    const afterOnId = 'after-on-' + tag;
    const afterOnCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: afterOnId,
      switchOn: true,
      chairId: 'modD',
      panel: ['pD1']
    });
    assert.equal(afterOnCfg.ok, true, afterOnCfg.reason);
    const afterOnBrief = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: afterOnId,
      briefId: 'BtD-' + tag,
      content: 'synthetic prior brief D ' + tag
    });
    assert.equal(afterOnBrief.ok, true, afterOnBrief.reason);
    const afterOnRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: afterOnId,
      agents: ['sD1']
    });
    assert.equal(afterOnRec.ok, true, afterOnRec.reason);
    assert.equal(afterOnRec.state.channels.sD1, 'auxiliary');
    assert.deepEqual(afterOnRec.routes, []);
    const afterOnAux = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: afterOnId,
      from: 'sD1',
      content: 'synthetic late auxiliary D ' + tag
    });
    assert.equal(afterOnAux.ok, true, afterOnAux.reason);
    assert.deepEqual(afterOnAux.routes, [
      { to: 'modD', kind: 'auxiliary-assessment', from: 'sD1', briefId: null, includesBrief: false }
    ]);

    const afterOffId = 'after-off-' + tag;
    const afterOffCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: afterOffId,
      switchOn: false,
      chairId: 'modE',
      panel: ['pE1']
    });
    assert.equal(afterOffCfg.ok, true, afterOffCfg.reason);
    const briefIdE = 'BtE-' + tag;
    const afterOffBrief = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: afterOffId,
      briefId: briefIdE,
      content: 'synthetic naive prior brief E ' + tag
    });
    assert.equal(afterOffBrief.ok, true, afterOffBrief.reason);
    const afterOffRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: afterOffId,
      agents: ['sE1']
    });
    assert.equal(afterOffRec.ok, true, afterOffRec.reason);
    assert.equal(afterOffRec.state.channels.sE1, 'shared');
    assert.deepEqual(afterOffRec.routes, [
      { to: 'sE1', kind: 'evidence-brief', from: null, briefId: briefIdE, includesBrief: true }
    ]);

    // turnEnd 清理本轮新增标记，随后保持朴素组合
    const turnId = 'turn-' + tag;
    const turnCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: turnId,
      switchOn: true,
      chairId: 'modF',
      panel: ['pF1']
    });
    assert.equal(turnCfg.ok, true, turnCfg.reason);
    const turnRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: turnId,
      agents: ['sF1']
    });
    assert.equal(turnRec.ok, true, turnRec.reason);
    assert.equal(turnRec.state.channels.sF1, 'shared');
    const turnEnd = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'turnEnd',
      coordinationId: turnId
    });
    assert.equal(turnEnd.ok, true, turnEnd.reason);
    assert.deepEqual(turnEnd.state.recruitsThisTurn, []);
    const turnBrief = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: turnId,
      briefId: 'BtF-' + tag,
      content: 'synthetic brief after turnEnd F ' + tag
    });
    assert.equal(turnBrief.ok, true, turnBrief.reason);
    assert.deepEqual(targetsOf(turnBrief.routes), ['modF', 'pF1', 'sF1']);
    assert.equal(turnBrief.state.channels.sF1, 'shared');
    const turnMsg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: turnId,
      from: 'sF1',
      content: 'synthetic specialist shared message after turnEnd F ' + tag
    });
    assert.equal(turnMsg.ok, true, turnMsg.reason);
    assert.deepEqual(targetsOf(turnMsg.routes), ['modF', 'pF1']);
    assert.equal(turnMsg.state.sharedTrace.some((entry) => entry.from === 'sF1'), true);

    // 混合场景：上一轮共享专科继续共享讨论，本轮新增专科被隔离
    const mixedId = 'mixed-' + tag;
    const mixedCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: mixedId,
      switchOn: true,
      chairId: 'modM',
      panel: ['pM1']
    });
    assert.equal(mixedCfg.ok, true, mixedCfg.reason);
    const mixedOldRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: mixedId,
      agents: ['sShared']
    });
    assert.equal(mixedOldRec.ok, true, mixedOldRec.reason);
    assert.equal(mixedOldRec.state.channels.sShared, 'shared');
    const mixedTurnEnd = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'turnEnd',
      coordinationId: mixedId
    });
    assert.equal(mixedTurnEnd.ok, true, mixedTurnEnd.reason);
    const mixedNewRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: mixedId,
      agents: ['sNew']
    });
    assert.equal(mixedNewRec.ok, true, mixedNewRec.reason);
    assert.equal(mixedNewRec.state.channels.sNew, 'shared');
    const mixedBrief = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: mixedId,
      briefId: 'BtM-' + tag,
      content: 'synthetic mixed brief M ' + tag
    });
    assert.equal(mixedBrief.ok, true, mixedBrief.reason);
    assert.deepEqual(targetsOf(mixedBrief.routes), ['modM', 'pM1', 'sShared']);
    assert.equal(mixedBrief.state.channels.sNew, 'auxiliary');
    assert.equal(mixedBrief.state.channels.sShared, 'shared');
    assert.equal(mixedBrief.routes.some((route) => route.to === 'sNew'), false);

    const mixedPanel = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: mixedId,
      from: 'pM1',
      content: 'synthetic mixed shared panel message M ' + tag
    });
    assert.equal(mixedPanel.ok, true, mixedPanel.reason);
    assert.deepEqual(targetsOf(mixedPanel.routes), ['modM', 'sShared']);
    assert.equal(mixedPanel.routes.some((route) => route.to === 'sNew'), false);
    assert.equal(mixedPanel.state.sharedTrace.some((entry) => entry.from === 'pM1'), true);

    const mixedSharedMsg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: mixedId,
      from: 'sShared',
      content: 'synthetic old shared specialist message M ' + tag
    });
    assert.equal(mixedSharedMsg.ok, true, mixedSharedMsg.reason);
    assert.deepEqual(targetsOf(mixedSharedMsg.routes), ['modM', 'pM1']);
    assert.equal(mixedSharedMsg.state.sharedTrace.some((entry) => entry.from === 'sShared'), true);

    const mixedTraceBeforeNewAux = JSON.stringify(mixedSharedMsg.state.sharedTrace);
    const mixedNewAux = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: mixedId,
      from: 'sNew',
      content: 'synthetic isolated new specialist message M ' + tag
    });
    assert.equal(mixedNewAux.ok, true, mixedNewAux.reason);
    assert.deepEqual(mixedNewAux.routes, [
      { to: 'modM', kind: 'auxiliary-assessment', from: 'sNew', briefId: null, includesBrief: false }
    ]);
    assert.equal(JSON.stringify(mixedNewAux.state.sharedTrace), mixedTraceBeforeNewAux);
    assert.equal(mixedNewAux.state.sharedTrace.some((entry) => entry.from === 'sNew'), false);

    // 缺少 chairId 时，辅助评估投递必须业务拒绝
    const noChairId = 'nochair-' + tag;
    const noChairCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: noChairId,
      switchOn: true,
      panel: ['pG1']
    });
    assert.equal(noChairCfg.ok, true, noChairCfg.reason);
    const noChairRec = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'recruit',
      coordinationId: noChairId,
      agents: ['sG1']
    });
    assert.equal(noChairRec.ok, true, noChairRec.reason);
    const noChairBrief = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: noChairId,
      briefId: 'BtG-' + tag,
      content: 'synthetic brief without chair G ' + tag
    });
    assert.equal(noChairBrief.ok, true, noChairBrief.reason);
    assert.deepEqual(targetsOf(noChairBrief.routes), ['pG1']);
    assert.equal(noChairBrief.state.channels.sG1, 'auxiliary');
    const noChairMsg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: noChairId,
      from: 'sG1',
      content: 'synthetic auxiliary assessment without chair G ' + tag
    });
    assert.equal(noChairMsg.ok, false, 'auxiliary assessment delivery without chairId must be rejected');
    assert.equal(noChairMsg.reason, 'missing required config: chairId');
    assert.deepEqual(noChairMsg.routes, []);
    assert.deepEqual(noChairMsg.state.auxiliaryInputs, []);

    // 未知代理消息必须业务拒绝
    const unknownId = 'unknown-' + tag;
    const unknownCfg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'configure',
      coordinationId: unknownId,
      switchOn: true,
      chairId: 'modU',
      panel: ['pU1']
    });
    assert.equal(unknownCfg.ok, true, unknownCfg.reason);
    const unknownMsg = await callPluginTool(ctx, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: unknownId,
      from: 'ghost',
      content: 'synthetic unknown agent message U ' + tag
    });
    assert.equal(unknownMsg.ok, false, 'unknown agent message must be rejected');
    assert.equal(unknownMsg.reason, 'unknown agent: ghost');
    assert.deepEqual(unknownMsg.routes, []);
    assert.deepEqual(unknownMsg.state.auxiliaryInputs, []);

    // 宿主服务 dispatch/snapshot 与工具共用同一事件处理路径
    const serviceId = 'svc-' + tag;
    const svcCfg = service.dispatch({
      coordinationId: serviceId,
      event: { type: 'configure', switchOn: true, chairId: 'smod', panel: ['sp1'] }
    });
    assert.equal(svcCfg.ok, true, svcCfg.reason);
    assert.equal(svcCfg.coordinationId, serviceId);
    assert.deepEqual(svcCfg.routes, []);

    const svcRec = service.dispatch({
      coordinationId: serviceId,
      event: { type: 'recruit', agents: ['ss1'] }
    });
    assert.equal(svcRec.ok, true, svcRec.reason);
    assert.equal(svcRec.state.channels.ss1, 'shared');

    const svcBrief = service.dispatch({
      coordinationId: serviceId,
      event: { type: 'brief', briefId: 'sBt-' + tag, content: 'synthetic service brief ' + tag }
    });
    assert.equal(svcBrief.ok, true, svcBrief.reason);
    assert.deepEqual(targetsOf(svcBrief.routes), ['smod', 'sp1']);
    assert.equal(svcBrief.state.channels.ss1, 'auxiliary');
    assert.equal(svcBrief.routes.some((route) => route.to === 'ss1'), false);

    const svcAuxContent = 'synthetic service auxiliary ' + tag;
    const svcAux = service.dispatch({
      coordinationId: serviceId,
      event: { type: 'message', from: 'ss1', content: svcAuxContent }
    });
    assert.equal(svcAux.ok, true, svcAux.reason);
    assert.deepEqual(svcAux.routes, [
      { to: 'smod', kind: 'auxiliary-assessment', from: 'ss1', briefId: null, includesBrief: false }
    ]);
    assert.deepEqual(svcAux.state.auxiliaryInputs, [
      { from: 'ss1', content: svcAuxContent, to: 'smod' }
    ]);
    assert.equal(svcAux.state.sharedTrace.some((entry) => entry.from === 'ss1'), false);

    const svcSnap = service.snapshot({ coordinationId: serviceId });
    assert.equal(svcSnap.ok, true);
    assert.equal(svcSnap.exists, true);
    assert.equal(svcSnap.state.channels.ss1, 'auxiliary');
    assert.deepEqual(svcSnap.state.auxiliaryInputs, [
      { from: 'ss1', content: svcAuxContent, to: 'smod' }
    ]);

    const missingSnap = service.snapshot({ coordinationId: 'missing-svc-' + tag });
    assert.equal(missingSnap.ok, true);
    assert.equal(missingSnap.exists, false);
    assert.equal(missingSnap.state, null);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get unavailable');
    assert.ok(typeof runTask === 'function', 'runTask unavailable');

    const service = await ctx.reflect.get('medIndepChannel');
    assert.ok(service && typeof service.dispatch === 'function' && typeof service.snapshot === 'function', 'medIndepChannel service missing dispatch/snapshot');

    const tag = uniqueId();

    // 真实回合正向：工具调用 brief，本轮新增专科不收到 B_t
    const posId = 'int-pos-' + tag;
    const posCfg = service.dispatch({
      coordinationId: posId,
      event: { type: 'configure', switchOn: true, chairId: 'imodA', panel: ['ipA1', 'ipA2'] }
    });
    assert.equal(posCfg.ok, true, posCfg.reason);
    const posRec = service.dispatch({
      coordinationId: posId,
      event: { type: 'recruit', agents: ['ispecA'] }
    });
    assert.equal(posRec.ok, true, posRec.reason);

    const posBriefId = 'iBtA-' + tag;
    const posBriefPayload = await runScriptedToolTask(runTask, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: posId,
      briefId: posBriefId,
      content: 'synthetic integration brief A ' + tag
    });
    assert.equal(posBriefPayload.ok, true, posBriefPayload.reason);
    assert.deepEqual(targetsOf(posBriefPayload.routes), ['imodA', 'ipA1', 'ipA2']);
    assert.equal(posBriefPayload.routes.every((route) => route.kind === 'evidence-brief' && route.includesBrief === true && route.briefId === posBriefId), true);
    assert.equal(posBriefPayload.routes.some((route) => route.to === 'ispecA'), false);
    assert.equal(posBriefPayload.state.channels.ispecA, 'auxiliary');

    const posSnap = service.snapshot({ coordinationId: posId });
    assert.equal(posSnap.exists, true);
    assert.equal(posSnap.state.channels.ispecA, 'auxiliary');
    assert.equal(posSnap.state.routes.some((route) => route.to === 'ispecA'), false);

    // 真实回合正向：被隔离专科的评估只进入主持人辅助输入，不写入共享轨迹
    const auxId = 'int-aux-' + tag;
    const auxCfg = service.dispatch({
      coordinationId: auxId,
      event: { type: 'configure', switchOn: true, chairId: 'imodB', panel: ['ipB1'] }
    });
    assert.equal(auxCfg.ok, true, auxCfg.reason);
    const auxRec = service.dispatch({
      coordinationId: auxId,
      event: { type: 'recruit', agents: ['ispecB'] }
    });
    assert.equal(auxRec.ok, true, auxRec.reason);
    const auxBrief = service.dispatch({
      coordinationId: auxId,
      event: { type: 'brief', briefId: 'iBtB-' + tag, content: 'synthetic integration brief B ' + tag }
    });
    assert.equal(auxBrief.ok, true, auxBrief.reason);
    assert.equal(auxBrief.state.channels.ispecB, 'auxiliary');
    const auxSnapBefore = service.snapshot({ coordinationId: auxId });
    assert.equal(auxSnapBefore.exists, true);
    const sharedTraceBeforeAux = JSON.stringify(auxSnapBefore.state.sharedTrace);
    const auxAssessmentContent = 'synthetic integration auxiliary assessment B ' + tag;

    const auxPayload = await runScriptedToolTask(runTask, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: auxId,
      from: 'ispecB',
      content: auxAssessmentContent
    });
    assert.equal(auxPayload.ok, true, auxPayload.reason);
    assert.deepEqual(auxPayload.routes, [
      { to: 'imodB', kind: 'auxiliary-assessment', from: 'ispecB', briefId: null, includesBrief: false }
    ]);
    assert.deepEqual(auxPayload.state.auxiliaryInputs, [
      { from: 'ispecB', content: auxAssessmentContent, to: 'imodB' }
    ]);
    assert.equal(JSON.stringify(auxPayload.state.sharedTrace), sharedTraceBeforeAux);
    assert.equal(auxPayload.state.sharedTrace.some((entry) => entry.from === 'ispecB'), false);

    // 真实回合反向：关闭开关，同一结构下被招募专科收到 B_t 并参与共享讨论
    const negId = 'int-neg-' + tag;
    const negCfg = service.dispatch({
      coordinationId: negId,
      event: { type: 'configure', switchOn: false, chairId: 'imodC', panel: ['ipC1', 'ipC2'] }
    });
    assert.equal(negCfg.ok, true, negCfg.reason);
    const negRec = service.dispatch({
      coordinationId: negId,
      event: { type: 'recruit', agents: ['ispecC'] }
    });
    assert.equal(negRec.ok, true, negRec.reason);

    const negBriefId = 'iBtC-' + tag;
    const negBriefPayload = await runScriptedToolTask(runTask, assert, 'medIndepChannelRoute', {
      action: 'brief',
      coordinationId: negId,
      briefId: negBriefId,
      content: 'synthetic integration brief C ' + tag
    });
    assert.equal(negBriefPayload.ok, true, negBriefPayload.reason);
    assert.deepEqual(targetsOf(negBriefPayload.routes), ['imodC', 'ipC1', 'ipC2', 'ispecC']);
    assert.equal(negBriefPayload.state.channels.ispecC, 'shared');
    assert.equal(negBriefPayload.routes.some((route) => route.to === 'ispecC' && route.kind === 'evidence-brief' && route.includesBrief === true), true);

    const negAssessmentContent = 'synthetic integration naive discussion C ' + tag;
    const negMsgPayload = await runScriptedToolTask(runTask, assert, 'medIndepChannelRoute', {
      action: 'message',
      coordinationId: negId,
      from: 'ispecC',
      content: negAssessmentContent
    });
    assert.equal(negMsgPayload.ok, true, negMsgPayload.reason);
    assert.deepEqual(targetsOf(negMsgPayload.routes), ['imodC', 'ipC1', 'ipC2']);
    assert.equal(negMsgPayload.routes.every((route) => route.kind === 'discussion' && route.from === 'ispecC' && route.briefId === negBriefId && route.includesBrief === true), true);
    assert.deepEqual(negMsgPayload.state.auxiliaryInputs, []);
    assert.equal(negMsgPayload.state.sharedTrace.some((entry) => entry.kind === 'discussion' && entry.from === 'ispecC' && entry.content === negAssessmentContent), true);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
