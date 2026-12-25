export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const run = globalThis.crypto.randomUUID().slice(0, 8) || String(Date.now());
  const sid = `permCheckSession:${run}`;
  const tokenId = `permCheckTok:${run}`;

  // Positive path: issue token with intersection attenuation
  const issueCallId = `permIssue:${run}`;
  const issueBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: issueCallId,
      name: 'medPermDelegateIssue',
      arguments: JSON.stringify({
        sessionId: sid,
        userScopes: ['clinical_data:read', 'billing_data:read'],
        agentScopes: ['clinical_data:read'],
        taskAttenuation: [],
        actor: 'agent:clinical_orchestrator',
        subject: 'user:alice',
        tokenId,
      }),
    }],
    signal: new AbortController().signal,
  });
  const issueHit = issueBatch.results.find(r => r.callId === issueCallId);
  assert.ok(issueHit);
  const issueItem = issueHit.result;
  assert.equal(issueItem.isError, false, issueItem.error?.message);
  assert.equal(issueItem.value.issued, true);
  // Independent expectation: intersection of ['clinical_data:read','billing_data:read'] and ['clinical_data:read'] = ['clinical_data:read']
  assert.deepEqual([...issueItem.value.token.ffectiveScopes], ['clinical_data:read']);
  assert.equal(issueItem.value.token.actor, 'agent:clinical_orchestrator');
  assert.equal(issueItem.value.token.subject, 'user:alice');

  // Positive path: allowed tool call matching delegated scope
  const allowCallId = `permAllow:${run}`;
  const allowBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: allowCallId,
      name: 'medPermGate',
      arguments: JSON.stringify({
        sessionId: sid,
        toolName: 'getPatientSummary',
        requiredScopes: ['clinical_data:read'],
      }),
    }],
    signal: new AbortController().signal,
  });
  const allowHit = allowBatch.results.find(r => r.callId === allowCallId);
  assert.ok(allowHit);
  const allowItem = allowHit.result;
  assert.equal(allowItem.isError, false, allowItem.error?.message);
  // Expectation: clinical_data:read ∈ effectiveScopes → allowed true
  assert.equal(allowItem.value.allowed, true);

  // Negative path: tool call outside delegated scope is rejected
  const denyCallId = `permDeny:${run}`;
  const denyBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: denyCallId,
      name: 'medPermGate',
      arguments: JSON.stringify({
        sessionId: sid,
        toolName: 'readProtectedFile',
        requiredScopes: ['file:read'],
      }),
    }],
    signal: new AbortController().signal,
  });
  const denyHit = denyBatch.results.find(r => r.callId === denyCallId);
  assert.ok(denyHit);
  const denyItem = denyHit.result;
  assert.equal(denyItem.isError, false, denyItem.error?.message);
  // Expectation: file:read ∉ ['clinical_data:read'] → allowed false with reason mentioning file:read
  assert.equal(denyItem.value.allowed, false);
  assert.ok(denyItem.value.reason.includes('file:read'));

  // Negative/boundary path: missing userScopes/agentScopes should throw → protocol-level error
  const invalidCallId = `permInvlid:${run}`;
  const invalidBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: invalidCallId,
      name: 'medPermDelegateIssue',
      arguments: JSON.stringify({ sessionId: sid, userScopes: 'not-an-array', agentScopes: [] }),
    }],
    signal: new AbortController().signal,
  });
  const invalidHit = invalidBatch.results.find(r => r.callId === invalidCallId);
  assert.ok(invalidHit);
  const invalidItem = invalidHit.result;
  assert.equal(invalidItem.isError, true);

  // Audit read path: should return records including issue and gate decisions
  const auditCallId = `permAudit:${run}`;
  const auditBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: auditCallId,
      name: 'medPermAuditRead',
      arguments: JSON.stringify({ sessionId: sid }),
    }],
    signal: new AbortController().signal,
  });
  const auditHit = auditBatch.results.find(r => r.callId === auditCallId);
  assert.ok(auditHit);
  const auditItem = auditHit.result;
  assert.equal(auditItem.isError, false, auditItem.error?.message);
  assert.ok(Array.isArray(auditItem.value.udit));
  assert.ok(auditItem.value.udit.some(r => r.kind === 'issue'));
  assert.ok(auditItem.value.udit.some(r => r.kind === 'gate' && r.allowed === false));
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const run = globalThis.crypto.randomUUID().slice(0, 8) || String(Date.now());
  const sid = `permIntSession:${run}`;
  const tokenId = `permIntTok:${run}`;

  const result = await runTask({
    prompt: '签发委托令牌并判定文件读取权限',
    responses: [
      {
        tool: 'medPermDelegateIssue',
        arguments: {
          sessionId: sid,
          userScopes: ['clinical_data:read', 'billing_data:read'],
          agentScopes: ['clinical_data:read'],
          taskAttenuation: [],
          actor: 'agent:clinical_orchestrator',
          subject: 'user:alice',
          tokenId,
        },
      },
      {
        tool: 'medPermGate',
        arguments: {
          sessionId: sid,
          toolName: 'readProtectedFile',
          requiredScopes: ['file:read'],
        },
      },
      '完成确认',
    ],
  });

  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2, 'expected at least 2 requests');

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

  const issueCall = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medPermDelegateIssue');
  assert.ok(issueCall?.data?.callId);
  const issueMessage = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === issueCall.data.callId)?.data?.message;
  assert.ok(issueMessage);
  assert.notEqual(issueMessage.isError, true);
  const issuePayload = unwrap(issueMessage.content);
  assert.equal(issuePayload.issued, true);

  const gateCall = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medPermGate');
  assert.ok(gateCall?.data?.callId);
  const gateMessage = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === gateCall.data.callId)?.data?.message;
  assert.ok(gateMessage);
  assert.notEqual(gateMessage.isError, true);
  const gatePayload = unwrap(gateMessage.content);
  assert.equal(gatePayload.allowed, false);
  assert.ok(gatePayload.reason.includes('file:read'));
}
