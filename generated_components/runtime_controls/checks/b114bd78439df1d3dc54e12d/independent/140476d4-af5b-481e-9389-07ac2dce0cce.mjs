export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const proposalName = 'care-check-proposal-' + suffix;
  const segmentationName = 'care-check-segmentation-' + suffix;
  const vqaName = 'care-check-vqa-' + suffix;
  const routeToolName = 'care_evidence_route';
  const calls = [];
  const registerSyntheticTool = (toolName, handler) => {
    ctx.tools.register({
      name: toolName,
      description: 'Synthetic host tool used only by runtimeCheck for CARE evidence routing verification.',
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (toolArgs) => {
        calls.push({ tool: toolName, args: toolArgs });
        return handler(toolArgs);
      }
    });
  };
  registerSyntheticTool(proposalName, () => ({ rois: [{ name: 'synthetic-roi-' + suffix, score: 90 }] }));
  registerSyntheticTool(segmentationName, () => ({ masks: ['synthetic-mask-' + suffix] }));
  registerSyntheticTool(vqaName, (toolArgs) => ({ answer: toolArgs.clue_type === 'zoom_in' ? 'B' : 'A' }));
  const callTool = async (input, agent) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: routeToolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, 'care_evidence_route result was not returned');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message);
    return item.value;
  };
  const allViews = ['global', 'mask', 'zoom_in'];
  const bindings = { proposal: proposalName, segmentation: segmentationName, vqa: vqaName };

  const registered = ctx.tools.definitions().map(definition => definition && definition.name);
  assert.ok(registered.includes(routeToolName), 'care_evidence_route must be registered on the host');

  // Dynamic global: coordinator selects global -> skip proposal/segmentation, only VQA with global.
  calls.length = 0;
  const globalResult = await callTool({
    question: 'synthetic global modality context ' + suffix,
    image_url: 'synthetic://image-global-' + suffix,
    availableViews: allViews,
    routingEnabled: true,
    selectedView: 'global',
    tools: bindings
  });
  assert.equal(globalResult.ok, true);
  assert.equal(globalResult.mode, 'dynamic');
  assert.equal(globalResult.routingEnabled, true);
  assert.equal(globalResult.selectedView, 'global');
  assert.equal(globalResult.clue_type, 'global');
  assert.deepEqual(globalResult.toolSequence.map(item => item.stage), ['vqa']);
  assert.deepEqual(globalResult.toolSequence.map(item => item.clue_type), ['global']);
  assert.equal(globalResult.vqaResults.length, 1);
  assert.equal(globalResult.vqaResults[0].clue_type, 'global');
  assert.equal(globalResult.answer, 'A');
  assert.equal(calls.length, 1, 'global route must execute exactly one host tool call');
  assert.equal(calls[0].tool, vqaName);
  assert.equal(calls[0].args.clue_type, 'global');
  assert.equal('rois' in calls[0].args, false);
  assert.equal('segmentation' in calls[0].args, false);

  // Dynamic local (zoom_in): proposal + segmentation + one VQA with zoom_in only.
  calls.length = 0;
  const zoomResult = await callTool({
    question: 'synthetic local zoom context ' + suffix,
    image_url: 'synthetic://image-zoom-' + suffix,
    availableViews: allViews,
    routingEnabled: true,
    selectedView: 'zoom_in',
    tools: bindings
  });
  assert.equal(zoomResult.ok, true);
  assert.equal(zoomResult.selectedView, 'zoom_in');
  assert.equal(zoomResult.clue_type, 'zoom_in');
  assert.deepEqual(zoomResult.toolSequence.map(item => item.stage), ['proposal', 'segmentation', 'vqa']);
  assert.equal(zoomResult.toolSequence[2].clue_type, 'zoom_in');
  assert.equal(zoomResult.vqaResults.length, 1);
  assert.equal(zoomResult.answer, 'B');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(item => item.tool), [proposalName, segmentationName, vqaName]);
  assert.equal(calls[2].args.clue_type, 'zoom_in');
  assert.ok(calls[2].args.rois && calls[2].args.segmentation);

  // Dynamic local (mask): proposal + segmentation + one VQA with mask only.
  calls.length = 0;
  const maskResult = await callTool({
    question: 'synthetic local mask context ' + suffix,
    image_url: 'synthetic://image-mask-' + suffix,
    availableViews: allViews,
    routingEnabled: true,
    selectedView: 'mask',
    tools: bindings
  });
  assert.equal(maskResult.ok, true);
  assert.equal(maskResult.selectedView, 'mask');
  assert.deepEqual(maskResult.toolSequence.map(item => item.stage), ['proposal', 'segmentation', 'vqa']);
  assert.equal(maskResult.toolSequence[2].clue_type, 'mask');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args.clue_type, 'mask');
  assert.equal(maskResult.answer, 'A');

  // Static mode (routing disabled): proposal, segmentation, all 3 views, majority vote aggregation.
  calls.length = 0;
  const staticResult = await callTool({
    question: 'synthetic static workflow context ' + suffix,
    image_url: 'synthetic://image-static-' + suffix,
    availableViews: allViews,
    routingEnabled: false,
    selectedView: 'global',
    aggregationRule: 'majority_vote',
    tools: bindings
  });
  assert.equal(staticResult.ok, true);
  assert.equal(staticResult.mode, 'static');
  assert.equal(staticResult.routingEnabled, false);
  assert.equal(staticResult.selectedView, null);
  assert.deepEqual(staticResult.toolSequence.map(item => item.stage), ['proposal', 'segmentation', 'vqa', 'vqa', 'vqa']);
  assert.deepEqual(staticResult.toolSequence.filter(item => item.stage === 'vqa').map(item => item.clue_type), ['global', 'mask', 'zoom_in']);
  assert.equal(staticResult.vqaResults.length, 3);
  assert.equal(staticResult.answer, 'A');
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.slice(0, 2).map(item => item.tool), [proposalName, segmentationName]);
  assert.deepEqual(calls.slice(2).map(item => item.args.clue_type), ['global', 'mask', 'zoom_in']);

  // Boundary: missing selected view when routing is enabled -> stopped, no tool invocation.
  calls.length = 0;
  const stopped = await callTool({
    question: 'synthetic missing selection context ' + suffix,
    image_url: 'synthetic://image-stopped-' + suffix,
    availableViews: allViews,
    routingEnabled: true,
    tools: bindings
  });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.code, 'missing_selected_view');
  assert.equal(calls.length, 0, 'missing coordinator selection must not invoke any evidence tool');

  // Boundary: missing routing switch -> stopped.
  calls.length = 0;
  const noSwitch = await callTool({
    question: 'synthetic missing switch context ' + suffix,
    image_url: 'synthetic://image-noswitch-' + suffix,
    availableViews: allViews,
    tools: bindings
  });
  assert.equal(noSwitch.ok, false);
  assert.equal(noSwitch.stopped, true);
  assert.equal(noSwitch.code, 'missing_routing_switch');
  assert.equal(calls.length, 0);

  // Boundary: static mode requires explicit aggregation rule.
  calls.length = 0;
  const noRule = await callTool({
    question: 'synthetic static no rule ' + suffix,
    image_url: 'synthetic://image-norule-' + suffix,
    availableViews: allViews,
    routingEnabled: false,
    tools: bindings
  });
  assert.equal(noRule.ok, false);
  assert.equal(noRule.stopped, true);
  assert.equal(noRule.code, 'missing_aggregation_rule');
  assert.equal(calls.length, 0);

  // Session isolation: two distinct agents maintain independent routing switch state.
  const sessionA = 'session-a-' + suffix;
  const sessionB = 'session-b-' + suffix;
  const createdA = await ctx.agents.create({ sessionId: sessionA });
  const createdB = await ctx.agents.create({ sessionId: sessionB });
  try {
    calls.length = 0;
    const aDynamic = await callTool({
      question: 'session A dynamic ' + suffix,
      image_url: 'synthetic://image-a-' + suffix,
      availableViews: allViews,
      routingEnabled: true,
      selectedView: 'global',
      tools: bindings
    }, createdA.agent);
    assert.equal(aDynamic.ok, true);
    assert.equal(aDynamic.mode, 'dynamic');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tool, vqaName);

    calls.length = 0;
    const bStatic = await callTool({
      question: 'session B static ' + suffix,
      image_url: 'synthetic://image-b-' + suffix,
      availableViews: allViews,
      routingEnabled: false,
      aggregationRule: 'majority_vote',
      tools: bindings
    }, createdB.agent);
    assert.equal(bStatic.ok, true);
    assert.equal(bStatic.mode, 'static');
    assert.equal(calls.length, 5);
    assert.deepEqual(calls.slice(2).map(item => item.args.clue_type), ['global', 'mask', 'zoom_in']);
  } finally {
    if (createdA) await createdA.dispose();
    if (createdB) await createdB.dispose();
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

function collectToolCalls(events, toolName) {
  const calls = events.filter(e => e.type === 'tool/call' && e.data && e.data.name === toolName);
  return calls.map(call => {
    const message = events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    return { call, message, args: JSON.parse(call.data.arguments) };
  });
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const proposalName = 'care-it-proposal-' + suffix;
  const segmentationName = 'care-it-segmentation-' + suffix;
  const vqaName = 'care-it-vqa-' + suffix;
  const routeToolName = 'care_evidence_route';
  const calls = [];
  const registerSyntheticTool = (toolName, handler) => {
    ctx.tools.register({
      name: toolName,
      description: 'Synthetic host tool used only by integrationCheck for CARE evidence routing verification.',
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (toolArgs) => {
        calls.push({ tool: toolName, args: toolArgs });
        return handler(toolArgs);
      }
    });
  };
  registerSyntheticTool(proposalName, () => ({ rois: [{ name: 'synthetic-roi-' + suffix, score: 90 }] }));
  registerSyntheticTool(segmentationName, () => ({ masks: ['synthetic-mask-' + suffix] }));
  registerSyntheticTool(vqaName, (toolArgs) => ({ answer: toolArgs.clue_type === 'zoom_in' ? 'B' : 'A' }));
  const bindings = { proposal: proposalName, segmentation: segmentationName, vqa: vqaName };
  const allViews = ['global', 'mask', 'zoom_in'];

  const runDynamicGlobal = await runTask({
    prompt: '请调用 care_evidence_route 完成一次证据视图路由验收（global 动态路由）。',
    responses: [
      {
        tool: routeToolName,
        arguments: {
          question: 'synthetic integration global ' + suffix,
          image_url: 'synthetic://it-global-' + suffix,
          availableViews: allViews,
          routingEnabled: true,
          selectedView: 'global',
          tools: bindings
        }
      },
      '完成'
    ]
  });
  assert.ok(runDynamicGlobal.requests.length >= 2, 'dynamic global task must issue at least two model requests');
  const globalCalls = collectToolCalls(runDynamicGlobal.events, routeToolName);
  assert.equal(globalCalls.length, 1, 'care_evidence_route must be called once');
  assert.notEqual(globalCalls[0].message.isError, true);
  const globalPayload = unwrap(globalCalls[0].message.content);
  assert.equal(globalPayload.ok, true);
  assert.equal(globalPayload.mode, 'dynamic');
  assert.equal(globalPayload.selectedView, 'global');
  assert.deepEqual(globalPayload.toolSequence.map(item => item.stage), ['vqa']);
  assert.equal(globalPayload.answer, 'A');
  assert.equal(calls.length, 1, 'global route must call exactly one host tool (VQA)');
  assert.equal(calls[0].tool, vqaName);
  assert.equal(calls[0].args.clue_type, 'global');

  calls.length = 0;
  const runDynamicLocal = await runTask({
    prompt: '请调用 care_evidence_route 完成一次证据视图路由验收（zoom_in 动态路由）。',
    responses: [
      {
        tool: routeToolName,
        arguments: {
          question: 'synthetic integration zoom ' + suffix,
          image_url: 'synthetic://it-zoom-' + suffix,
          availableViews: allViews,
          routingEnabled: true,
          selectedView: 'zoom_in',
          tools: bindings
        }
      },
      '完成'
    ]
  });
  assert.ok(runDynamicLocal.requests.length >= 2);
  const zoomCalls = collectToolCalls(runDynamicLocal.events, routeToolName);
  assert.equal(zoomCalls.length, 1);
  assert.notEqual(zoomCalls[0].message.isError, true);
  const zoomPayload = unwrap(zoomCalls[0].message.content);
  assert.equal(zoomPayload.ok, true);
  assert.equal(zoomPayload.selectedView, 'zoom_in');
  assert.deepEqual(zoomPayload.toolSequence.map(item => item.stage), ['proposal', 'segmentation', 'vqa']);
  assert.equal(zoomPayload.toolSequence[2].clue_type, 'zoom_in');
  assert.equal(zoomPayload.answer, 'B');
  assert.deepEqual(calls.map(item => item.tool), [proposalName, segmentationName, vqaName]);
  assert.equal(calls[2].args.clue_type, 'zoom_in');

  calls.length = 0;
  const runStatic = await runTask({
    prompt: '请调用 care_evidence_route 完成一次静态流程验收（关闭动态路由）。',
    responses: [
      {
        tool: routeToolName,
        arguments: {
          question: 'synthetic integration static ' + suffix,
          image_url: 'synthetic://it-static-' + suffix,
          availableViews: allViews,
          routingEnabled: false,
          aggregationRule: 'majority_vote',
          tools: bindings
        }
      },
      '完成'
    ]
  });
  assert.ok(runStatic.requests.length >= 2);
  const staticCalls = collectToolCalls(runStatic.events, routeToolName);
  assert.equal(staticCalls.length, 1);
  assert.notEqual(staticCalls[0].message.isError, true);
  const staticPayload = unwrap(staticCalls[0].message.content);
  assert.equal(staticPayload.ok, true);
  assert.equal(staticPayload.mode, 'static');
  assert.equal(staticPayload.routingEnabled, false);
  assert.deepEqual(staticPayload.toolSequence.map(item => item.stage), ['proposal', 'segmentation', 'vqa', 'vqa', 'vqa']);
  assert.deepEqual(staticPayload.toolSequence.filter(item => item.stage === 'vqa').map(item => item.clue_type), ['global', 'mask', 'zoom_in']);
  assert.equal(staticPayload.answer, 'A');
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.slice(0, 2).map(item => item.tool), [proposalName, segmentationName]);
  assert.deepEqual(calls.slice(2).map(item => item.args.clue_type), ['global', 'mask', 'zoom_in']);

  calls.length = 0;
  const runStopped = await runTask({
    prompt: '请调用 care_evidence_route 验证缺失选定视图时的停止行为。',
    responses: [
      {
        tool: routeToolName,
        arguments: {
          question: 'synthetic integration stopped ' + suffix,
          image_url: 'synthetic://it-stopped-' + suffix,
          availableViews: allViews,
          routingEnabled: true,
          tools: bindings
        }
      },
      '完成'
    ]
  });
  const stoppedCalls = collectToolCalls(runStopped.events, routeToolName);
  assert.equal(stoppedCalls.length, 1);
  assert.notEqual(stoppedCalls[0].message.isError, true);
  const stoppedPayload = unwrap(stoppedCalls[0].message.content);
  assert.equal(stoppedPayload.ok, false);
  assert.equal(stoppedPayload.stopped, true);
  assert.equal(stoppedPayload.code, 'missing_selected_view');
  assert.equal(calls.length, 0);
}
