function makeStamp() {
  try {
    if (typeof globalThis === 'object' && globalThis !== null && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return String(globalThis.crypto.randomUUID());
    }
  } catch (err) {}
  return String(Date.now()) + '-' + String(Math.floor(Math.random() * 1000000000));
}

function textOf(value) {
  if (typeof value === 'string') return value;
  try {
    const encoded = JSON.stringify(value);
    if (typeof encoded === 'string') return encoded;
  } catch (err) {}
  return String(value);
}

function assembledText(assembled) {
  if (typeof assembled === 'string') return assembled;
  const parts = [];
  if (assembled && typeof assembled === 'object') {
    for (const key of ['sections', 'contexts', 'variables', 'tools']) {
      if (assembled[key] !== undefined) parts.push(textOf(assembled[key]));
    }
  }
  return parts.join('\n');
}

function sessionIdFromAgent(agent) {
  if (!agent || typeof agent !== 'object') return 'default';
  if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId;
  if (typeof agent.session === 'string' && agent.session.length > 0) return agent.session;
  if (agent.session && typeof agent.session === 'object' && typeof agent.session.id === 'string' && agent.session.id.length > 0) return agent.session.id;
  if (agent.agent && typeof agent.agent === 'object' && agent.agent.session && typeof agent.agent.session === 'object' && typeof agent.agent.session.id === 'string' && agent.agent.session.id.length > 0) return agent.agent.session.id;
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
  return 'default';
}

function sessionRef(sessionId) {
  return { session: { id: sessionId } };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    assert.ok(ctx && typeof ctx === 'object', 'runtime host ctx must be provided');
    assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'host reflect service must be available');
    assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'host systemPrompt must be available');

    const service = ctx.reflect.get('medContextMemory');
    assert.ok(service, 'medContextMemory service must be registered');
    assert.equal(typeof service.recordWorkspaceRequest, 'function', 'recordWorkspaceRequest must be callable');
    assert.equal(typeof service.recordToolResult, 'function', 'recordToolResult must be callable');
    assert.equal(typeof service.setInstalledStacks, 'function', 'setInstalledStacks must be callable');
    assert.equal(typeof service.resetSession, 'function', 'resetSession must be callable');

    const stamp = makeStamp();
    const fileId = 'FILE-RT-' + stamp;
    const fileName = 'T1-RT-' + stamp + '.nii';
    const stackName = 'medmcp-neuro-' + stamp;
    const toolName = 'scan_skull_rt_' + stamp;
    const toolDescription = 'Removes skull from selected scan ' + stamp;
    const resultMarker = 'MASK-RT-' + stamp;
    const requestText = 'remove the skull from this scan ' + stamp;

    try {
      service.resetSession(null);
      service.setInstalledStacks([]);

      const baselineAssembled = await ctx.systemPrompt.assemble({});
      const baselineText = assembledText(baselineAssembled);
      assert.equal(baselineText.includes(fileId), false, 'baseline must not contain displayed file note');
      assert.equal(baselineText.includes(requestText), false, 'baseline must not contain workspace request');
      assert.equal(baselineText.includes(toolDescription), false, 'baseline must not contain stack tool description');
      assert.equal(baselineText.includes(resultMarker), false, 'baseline must not contain tool result');

      const setStacks = service.setInstalledStacks([{ name: stackName, tools: [{ name: toolName, description: toolDescription }] }]);
      assert.equal(setStacks.ok, true, 'installing a tool stack must succeed');

      const rejectedStacks = service.setInstalledStacks('not-an-array');
      assert.equal(rejectedStacks.ok, false, 'non-array stacks must be rejected');
      assert.equal(typeof rejectedStacks.error === 'string' && rejectedStacks.error.length > 0, true, 'rejected stacks must explain rejection');

      const toolsAssembled = await ctx.systemPrompt.assemble({});
      const toolsText = assembledText(toolsAssembled);
      assert.equal(toolsText.includes(toolName), true, 'exposed tool name must be supplied from installed stacks');
      assert.equal(toolsText.includes(toolDescription), true, 'exposed tool description must be supplied from installed stacks');
      assert.equal(toolsText.includes(fileId), false, 'displayed file must not appear before request is recorded');
      assert.equal(toolsText.includes(resultMarker), false, 'tool result must not appear before it is recorded');

      const rejectedRequest = service.recordWorkspaceRequest(null, { displayedFile: { id: fileId, name: fileName } });
      assert.equal(rejectedRequest.ok, false, 'request without instruction must be rejected');
      const afterRejectedAssembled = await ctx.systemPrompt.assemble({});
      const afterRejectedText = assembledText(afterRejectedAssembled);
      assert.equal(afterRejectedText.includes(fileId), false, 'rejected request must not inject file note');

      const recordedRequest = service.recordWorkspaceRequest(null, { request: requestText, displayedFile: { id: fileId, name: fileName } });
      assert.equal(recordedRequest.ok, true, 'workspace request recording must succeed');
      const afterRequestAssembled = await ctx.systemPrompt.assemble({});
      const afterRequestText = assembledText(afterRequestAssembled);
      assert.equal(afterRequestText.includes(fileId), true, 'displayed file note must appear in next assembled context');
      assert.equal(afterRequestText.includes(requestText), true, 'workspace request must appear in next assembled context');
      assert.equal(afterRequestText.includes(resultMarker), false, 'tool result must still be absent before it is recorded');

      const rejectedResult = service.recordToolResult(null, { tool: toolName });
      assert.equal(rejectedResult.ok, false, 'tool result without result value must be rejected');
      const afterRejectedResultAssembled = await ctx.systemPrompt.assemble({});
      const afterRejectedResultText = assembledText(afterRejectedResultAssembled);
      assert.equal(afterRejectedResultText.includes(resultMarker), false, 'rejected tool result must not enter context');

      const recordedResult = service.recordToolResult(null, { tool: toolName, result: { mask: resultMarker } });
      assert.equal(recordedResult.ok, true, 'tool result recording must succeed');
      const afterResultAssembled = await ctx.systemPrompt.assemble({});
      const afterResultText = assembledText(afterResultAssembled);
      assert.equal(afterResultText.includes(resultMarker), true, 'completed tool result must be forwarded into conversation context');
      assert.equal(afterResultText.includes('Tool result (' + toolName + ')'), true, 'tool result must be associated with its tool');
      assert.equal(afterResultText.includes(fileId), true, 'previous displayed file note must remain in session context');
      assert.equal(afterResultText.includes(toolDescription), true, 'installed tool description must remain exposed');

      const reset = service.resetSession(null);
      assert.equal(reset.ok, true, 'session reset must succeed');
      service.setInstalledStacks([]);
      const clearedAssembled = await ctx.systemPrompt.assemble({});
      const clearedText = assembledText(clearedAssembled);
      assert.equal(clearedText.includes(fileId), false, 'file note must disappear after session reset');
      assert.equal(clearedText.includes(requestText), false, 'workspace request must disappear after session reset');
      assert.equal(clearedText.includes(resultMarker), false, 'tool result must disappear after session reset');
      assert.equal(clearedText.includes(toolDescription), false, 'stack tool description must disappear after clearing stacks');
    } finally {
      try { service.resetSession(null); } catch (err) {}
      try { service.setInstalledStacks([]); } catch (err) {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    assert.equal(typeof runTask, 'function', 'runTask must be provided');
    assert.ok(ctx && typeof ctx === 'object', 'host ctx must be provided');
    assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'host reflect service must be available');

    const service = ctx.reflect.get('medContextMemory');
    assert.ok(service, 'medContextMemory service must be registered');

    const stamp = makeStamp();
    const fileId = 'FILE-INT-' + stamp;
    const fileName = 'T1-INT-' + stamp + '.nii';
    const toolName = 'scan_skull_int_' + stamp;
    const toolDescription = 'Removes skull from selected scan ' + stamp;
    const resultMarker = 'MASK-INT-' + stamp;
    const requestText = 'remove the skull from this scan ' + stamp;
    const stacks = [{ name: 'medmcp-neuro-int-' + stamp, tools: [{ name: toolName, description: toolDescription }] }];
    let observedSessionId = 'default';

    try {
      service.resetSession(null);
      service.setInstalledStacks(stacks);
      service.recordWorkspaceRequest(null, { request: requestText, displayedFile: { id: fileId, name: fileName } });
      service.recordToolResult(null, { tool: toolName, result: { mask: resultMarker } });

      const result = await runTask({
        prompt: 'perform the workflow for this scan ' + stamp,
        responses: ['workflow complete ' + stamp],
        before: (agent) => {
          observedSessionId = sessionIdFromAgent(agent);
          const ref = sessionRef(observedSessionId);
          service.setInstalledStacks(stacks);
          service.recordWorkspaceRequest(ref, { request: requestText, displayedFile: { id: fileId, name: fileName } });
          service.recordToolResult(ref, { tool: toolName, result: { mask: resultMarker } });
        }
      });

      assert.ok(result && typeof result === 'object', 'runTask must return a result object');
      assert.ok(Array.isArray(result.requests), 'runTask must return requests array');
      assert.equal(result.requests.length >= 1, true, 'real agent turn must issue at least one model request');
      const firstRequest = result.requests[0];
      assert.ok(firstRequest && typeof firstRequest === 'object', 'first request must be an object');
      assert.ok(firstRequest.messages !== undefined, 'first request must contain messages');
      const requestTextBlob = textOf(firstRequest.messages);
      assert.equal(requestTextBlob.includes('[medContextMemory]'), true, 'context memory section must be injected in the real agent turn');
      assert.equal(requestTextBlob.includes(fileId), true, 'currently displayed file identifier must be injected in the real agent turn');
      assert.equal(requestTextBlob.includes(fileName), true, 'currently displayed file name must be injected in the real agent turn');
      assert.equal(requestTextBlob.includes(requestText), true, 'workspace request must be injected in the real agent turn');
      assert.equal(requestTextBlob.includes(toolName), true, 'installed stack tool name must be injected in the real agent turn');
      assert.equal(requestTextBlob.includes(toolDescription), true, 'installed stack tool description must be injected in the real agent turn');
      assert.equal(requestTextBlob.includes(resultMarker), true, 'completed tool result must be injected in the real agent turn');
    } finally {
      try { service.resetSession(null); } catch (err) {}
      try { service.resetSession(sessionRef(observedSessionId)); } catch (err) {}
      try { service.setInstalledStacks([]); } catch (err) {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
