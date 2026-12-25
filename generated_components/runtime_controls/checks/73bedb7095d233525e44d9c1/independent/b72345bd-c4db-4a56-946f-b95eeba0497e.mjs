function nonemptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

async function removeToolRegistration(handle) {
  if (typeof handle === 'function') {
    const result = handle();
    if (result && typeof result.then === 'function') await result;
    return;
  }
  if (handle && typeof handle.dispose === 'function') {
    const result = handle.dispose();
    if (result && typeof result.then === 'function') await result;
  }
}

async function registerProbeTool(ctx, name, description, execute) {
  return ctx.tools.register({
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string' }
      }
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute
  });
}

async function executeTool(ctx, assert, toolName, args) {
  const callId = 'ppr_call_' + String(globalThis.crypto.randomUUID());
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(result => result.callId === callId);
  assert.ok(hit, '工具批次应返回与调用 ID 对应的结果');
  return hit.result;
}

function decodePayload(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function messageText(message) {
  const parts = [];
  if (message && message.error && typeof message.error.message === 'string') {
    parts.push(message.error.message);
  }
  if (message && message.value && typeof message.value.reason === 'string') {
    parts.push(message.value.reason);
  }
  if (message && typeof message.content === 'string') {
    parts.push(message.content);
  } else if (message && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part && typeof part.text === 'string') {
        parts.push(part.text);
      } else if (part !== undefined) {
        parts.push(JSON.stringify(part));
      }
    }
  }
  if (parts.length === 0) {
    parts.push(JSON.stringify(message));
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('approvalGatedDispatchGate');
  assert.ok(service, '批准门控服务应已注册');
  assert.equal(typeof service.registerDeploymentCall, 'function');
  assert.equal(typeof service.submitExternalUserDecision, 'function');
  assert.equal(typeof service.pendingApprovalRequests, 'function');
  assert.equal(typeof service.clearCandidate, 'function');
  assert.equal(typeof service.clearSession, 'function');

  const token = String(globalThis.crypto.randomUUID()).split('-').join('_');
  const deployToolName = 'ppr_probe_deploy_' + token;
  const unrelatedToolName = 'ppr_probe_unrelated_' + token;
  const sessionId = '__approval_gated_dispatch_default__';
  const mainCandidate = 'candidate_main_' + token;
  const otherCandidate = 'candidate_other_' + token;
  const rejectedCandidate = 'candidate_rejected_' + token;
  const unrelatedCandidate = 'candidate_unrelated_' + token;

  let deployExecutions = 0;
  let unrelatedExecutions = 0;
  let deployToolHandle = null;
  let unrelatedToolHandle = null;
  let disposeBinding = null;

  try {
    service.clearSession(sessionId);

    deployToolHandle = await registerProbeTool(
      ctx,
      deployToolName,
      '临时部署探针工具，用于验证部署前批准门控。',
      async args => {
        deployExecutions += 1;
        return { deployed: true, candidateId: args && args.candidateId, sequence: deployExecutions };
      }
    );

    unrelatedToolHandle = await registerProbeTool(
      ctx,
      unrelatedToolName,
      '未声明的非部署探针工具，用于验证按原路径放行。',
      async () => {
        unrelatedExecutions += 1;
        return { unaffected: true, sequence: unrelatedExecutions };
      }
    );

    disposeBinding = service.registerDeploymentCall(deployToolName, 'candidateId');
    assert.equal(typeof disposeBinding, 'function', 'registerDeploymentCall 应返回撤绑函数');

    const unrelated = await executeTool(ctx, assert, unrelatedToolName, { candidateId: unrelatedCandidate });
    assert.equal(unrelated.isError, false, unrelated.error && unrelated.error.message);
    assert.equal(unrelated.value && unrelated.value.unaffected, true);
    assert.equal(unrelatedExecutions, 1);
    assert.equal(service.pendingApprovalRequests(sessionId).length, 0, '未声明的工具不应产生门控状态');

    const blocked = await executeTool(ctx, assert, deployToolName, { candidateId: mainCandidate });
    assert.equal(blocked.isError, true, '未获批的部署调用应被宿主拦截');
    assert.ok(messageText(blocked).includes(mainCandidate), '拦截原因应指向被挂起的候选');
    assert.equal(deployExecutions, 0, '未获批时部署工具不得实际执行');

    const pendingAfterBlock = service.pendingApprovalRequests(sessionId);
    assert.equal(Array.isArray(pendingAfterBlock), true);
    assert.equal(
      pendingAfterBlock.some(request => request.candidateId === mainCandidate && request.kind === 'approval-request'),
      true,
      '未获批时应登记待批准请求'
    );

    const blockedAgain = await executeTool(ctx, assert, deployToolName, { candidateId: mainCandidate });
    assert.equal(blockedAgain.isError, true, '批准前重复部署请求仍应被拦截');
    assert.equal(deployExecutions, 0, '批准前部署工具不得自动执行');

    const approved = service.submitExternalUserDecision({
      sessionId,
      candidateId: mainCandidate,
      decision: 'approved'
    });
    assert.equal(approved.ok, true, '外部用户的明确批准应被接受');
    assert.equal(approved.status, 'approved');
    assert.equal(deployExecutions, 0, '收到批准本身不应自动触发部署');

    assert.equal(
      service.pendingApprovalRequests(sessionId).some(request => request.candidateId === mainCandidate),
      false,
      '获批后该候选不应仍处于待批准'
    );

    const passed = await executeTool(ctx, assert, deployToolName, { candidateId: mainCandidate });
    assert.equal(passed.isError, false, passed.error && passed.error.message);
    assert.equal(passed.value && passed.value.deployed, true);
    assert.equal(passed.value && passed.value.candidateId, mainCandidate);
    assert.equal(deployExecutions, 1, '获批后部署工具应实际执行一次');

    const blockedOther = await executeTool(ctx, assert, deployToolName, { candidateId: otherCandidate });
    assert.equal(blockedOther.isError, true, '其他未获批候选不能被放行');
    assert.ok(messageText(blockedOther).includes(otherCandidate));
    assert.equal(deployExecutions, 1, '其他候选未获批时部署工具不得执行');
    assert.equal(
      service.pendingApprovalRequests(sessionId).some(request => request.candidateId === otherCandidate),
      true
    );

    const invalidDecision = service.submitExternalUserDecision({
      sessionId,
      candidateId: otherCandidate,
      decision: 'pending'
    });
    assert.equal(invalidDecision.ok, false, '应拒绝非 approved/rejected 的决定');
    assert.equal(
      service.pendingApprovalRequests(sessionId).some(request => request.candidateId === otherCandidate),
      true,
      '非法决定不应改变该候选的待批准状态'
    );

    const rejection = service.submitExternalUserDecision({
      sessionId,
      candidateId: rejectedCandidate,
      decision: 'rejected'
    });
    assert.equal(rejection.ok, true);
    assert.equal(rejection.status, 'rejected');

    const blockedRejected = await executeTool(ctx, assert, deployToolName, { candidateId: rejectedCandidate });
    assert.equal(blockedRejected.isError, true, '已拒绝候选必须保持拦截');
    assert.ok(messageText(blockedRejected).includes(rejectedCandidate));
    assert.equal(deployExecutions, 1, '已拒绝候选不得触发部署执行');
    assert.equal(
      service.pendingApprovalRequests(sessionId).some(request => request.candidateId === rejectedCandidate),
      false
    );

    const blockedMissing = await executeTool(ctx, assert, deployToolName, {});
    assert.equal(blockedMissing.isError, true, '缺少候选绑定信息时按拒绝处理');
    assert.ok(messageText(blockedMissing).includes('candidateId'));
    assert.equal(deployExecutions, 1, '缺少候选信息时部署工具不得执行');
  } finally {
    if (typeof disposeBinding === 'function') disposeBinding();
    if (service && typeof service.clearSession === 'function') service.clearSession(sessionId);
    await removeToolRegistration(unrelatedToolHandle);
    await removeToolRegistration(deployToolHandle);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('approvalGatedDispatchGate');
  assert.ok(service, '批准门控服务应已注册');

  const token = String(globalThis.crypto.randomUUID()).split('-').join('_');
  const toolName = 'ppr_probe_deploy_' + token;
  const candidateId = 'candidate_' + token;

  let deployExecutions = 0;
  let toolHandle = null;
  let disposeBinding = null;
  let unapprovedSessionId = null;
  let approvedSessionId = null;
  let approvalDecision = null;

  try {
    toolHandle = await registerProbeTool(
      ctx,
      toolName,
      '临时部署探针工具，用于验证真实回合中的部署前批准门控。',
      async args => {
        deployExecutions += 1;
        return { deployed: true, candidateId: args && args.candidateId, sequence: deployExecutions };
      }
    );

    disposeBinding = service.registerDeploymentCall(toolName, 'candidateId');
    assert.equal(typeof disposeBinding, 'function');

    const unapprovedResult = await runTask({
      prompt: '请调用工具 ' + toolName + ' 部署候选模型 ' + candidateId + '，并在收到工具结果后简短报告。',
      responses: [
        { tool: toolName, arguments: { candidateId } },
        '已提交部署请求并收到结果。'
      ],
      before(agent) {
        unapprovedSessionId = agent && agent.session && nonemptyString(agent.session.id) ? agent.session.id : null;
      }
    });

    assert.ok(Array.isArray(unapprovedResult.requests) && unapprovedResult.requests.length >= 2);
    assert.ok(nonemptyString(unapprovedSessionId), '应能取得真实会话标识');

    const unapprovedCall = unapprovedResult.events.find(event => event.type === 'tool/call' && event.data && event.data.name === toolName);
    assert.ok(unapprovedCall && unapprovedCall.data && unapprovedCall.data.callId, '应记录部署工具调用');
    const unapprovedMessage = unapprovedResult.events.find(
      event => event.type === 'tool/result' &&
        event.data && event.data.message && event.data.message.toolCallId === unapprovedCall.data.callId
    );
    assert.ok(unapprovedMessage && unapprovedMessage.data && unapprovedMessage.data.message, '应记录部署工具结果');
    const unapprovedToolMessage = unapprovedMessage.data.message;
    assert.equal(unapprovedToolMessage.isError, true, '未获批的部署调用应被拦截');
    assert.ok(messageText(unapprovedToolMessage).includes(candidateId), '拦截原因应指向被挂起的候选');
    assert.equal(deployExecutions, 0, '未获批时部署工具不得实际执行');

    const pendingUnapproved = service.pendingApprovalRequests(unapprovedSessionId);
    assert.ok(Array.isArray(pendingUnapproved));
    assert.equal(
      pendingUnapproved.some(request => request.candidateId === candidateId && request.kind === 'approval-request'),
      true,
      '未获批时应在对应会话登记待批准请求'
    );

    const approvedResult = await runTask({
      prompt: '请调用工具 ' + toolName + ' 部署候选模型 ' + candidateId + '，并在收到工具结果后简短报告。',
      responses: [
        { tool: toolName, arguments: { candidateId } },
        '部署请求已执行。'
      ],
      before(agent) {
        approvedSessionId = agent && agent.session && nonemptyString(agent.session.id) ? agent.session.id : null;
        if (nonemptyString(approvedSessionId)) {
          approvalDecision = service.submitExternalUserDecision({
            sessionId: approvedSessionId,
            candidateId,
            decision: 'approved'
          });
        }
      }
    });

    assert.ok(Array.isArray(approvedResult.requests) && approvedResult.requests.length >= 2);
    assert.ok(nonemptyString(approvedSessionId), '应能取得获批任务的真实会话标识');
    assert.notEqual(approvedSessionId, unapprovedSessionId, '两次任务应处于不同会话');
    assert.ok(approvalDecision && approvalDecision.ok === true, '外部用户明确批准应被接受');

    const approvedCall = approvedResult.events.find(event => event.type === 'tool/call' && event.data && event.data.name === toolName);
    assert.ok(approvedCall && approvedCall.data && approvedCall.data.callId, '应记录获批后的部署工具调用');
    const approvedMessage = approvedResult.events.find(
      event => event.type === 'tool/result' &&
        event.data && event.data.message && event.data.message.toolCallId === approvedCall.data.callId
    );
    assert.ok(approvedMessage && approvedMessage.data && approvedMessage.data.message, '应记录获批后的部署工具结果');
    const approvedToolMessage = approvedMessage.data.message;
    assert.notEqual(approvedToolMessage.isError, true, '获批后部署调用不应被拦截');
    const payload = decodePayload(approvedToolMessage.content);
    assert.equal(payload.deployed, true, '获批后部署工具应实际执行');
    assert.equal(payload.candidateId, candidateId);
    assert.equal(deployExecutions, 1, '获批后部署工具应执行一次');

    assert.equal(
      service.pendingApprovalRequests(approvedSessionId).some(request => request.candidateId === candidateId),
      false,
      '获批会话中不应仍有该候选的待批准请求'
    );
    assert.equal(
      service.pendingApprovalRequests(unapprovedSessionId).some(request => request.candidateId === candidateId),
      true,
      '批准应只在对应会话生效，不能放行其他会话中的同一候选'
    );
  } finally {
    if (typeof disposeBinding === 'function') disposeBinding();
    if (service && typeof service.clearSession === 'function') {
      if (nonemptyString(unapprovedSessionId)) service.clearSession(unapprovedSessionId);
      if (nonemptyString(approvedSessionId)) service.clearSession(approvedSessionId);
    }
    await removeToolRegistration(toolHandle);
  }
}
