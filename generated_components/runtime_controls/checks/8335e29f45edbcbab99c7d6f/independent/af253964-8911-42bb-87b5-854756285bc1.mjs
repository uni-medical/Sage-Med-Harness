export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'ssm_memory_access';
  const uid = globalThis.crypto.randomUUID();
  const s1 = `rt-${uid}-s1`;
  const s2 = `rt-${uid}-s2`;
  const s3 = `rt-${uid}-s3`;
  const noAclSession = `rt-${uid}-noacl`;
  const p1 = `rt-${uid}-p1`;
  const tagOk = `rt-${uid}-tag-ok`;
  const tagBad = `rt-${uid}-tag-bad`;
  const workingValue = `rt-${uid}-working-secret`;
  const s2Value = `rt-${uid}-s2-secret`;
  const epId = `rt-${uid}-ep`;
  const epValue = `rt-${uid}-epi-value`;
  const epCred = `rt-${uid}-ep-cred`;
  const epWrong = `rt-${uid}-ep-wrong`;
  const personaValue = `rt-${uid}-persona-value`;
  const graphValue = `rt-${uid}-graph-value`;
  const relId = `rt-${uid}-rel`;
  const wKey = `rt-${uid}-wk`;
  const keepKey = `rt-${uid}-keep`;
  const crossKey = `rt-${uid}-cross-key`;

  const aclAll = [
    { tier: 'working', read: true, write: true },
    { tier: 'episodic', read: true, write: true },
    { tier: 'persona', read: true, write: true },
    { tier: 'graph', read: true, write: true },
  ];
  const aclWorkingReadOnly = [{ tier: 'working', read: true, write: false }];

  async function call(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
    });
    const hit = (batch?.results ?? []).find((item) => item.callId === callId);
    assert.ok(hit, 'tool result missing for call ' + callId);
    const item = hit.result;
    assert.ok(item, 'tool result item missing');
    assert.equal(item.isError, false, item?.error?.message);
    assert.ok(item.value && typeof item.value === 'object', 'tool result value must be an object');
    return item.value;
  }

  async function promptState() {
    const assembled = await ctx.systemPrompt.assemble({});
    const text = JSON.stringify(assembled);
    assert.ok(text.includes('[ssm:memory-access]'), 'ssm memory access prompt section missing');
    const match = /store-revision=(\d+)/.exec(text);
    assert.ok(match, 'store-revision marker missing from assembled prompt');
    return { revision: Number(match[1]), text };
  }

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  assert.ok(
    defs.some((d) => d && (d.name === toolName || d.function?.name === toolName)),
    'ssm_memory_access tool must be registered'
  );

  let r = await call({
    action: 'allocate',
    sessionId: s1,
    accessControlList: aclAll,
    personaAuthorizations: [p1],
    validatedRelationTags: [tagOk],
  });
  assert.equal(r.allowed, true, JSON.stringify(r));
  r = await call({ action: 'allocate', sessionId: s2, accessControlList: aclAll });
  assert.equal(r.allowed, true, JSON.stringify(r));
  r = await call({ action: 'allocate', sessionId: s3, accessControlList: aclWorkingReadOnly });
  assert.equal(r.allowed, true, JSON.stringify(r));

  const dup = await call({ action: 'allocate', sessionId: s1, accessControlList: aclAll });
  assert.equal(dup.allowed, false, 'duplicate session allocation must fail');
  assert.equal(dup.reason, 'session-exists');

  const noAcl = await call({ action: 'allocate', sessionId: noAclSession });
  assert.equal(noAcl.allowed, false, 'missing access control list must fail');
  assert.equal(noAcl.reason, 'invalid-access-control-list');

  const promptBefore = await promptState();

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'working',
    objectId: wKey,
    value: workingValue,
  });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.changed, true);

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: wKey });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.value, workingValue);

  r = await call({
    action: 'write',
    sessionId: s2,
    targetSessionId: s2,
    tier: 'working',
    objectId: wKey,
    value: s2Value,
  });
  assert.equal(r.allowed, true, JSON.stringify(r));

  r = await call({ action: 'read', sessionId: s2, targetSessionId: s2, tier: 'working', objectId: wKey });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.value, s2Value);

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: wKey });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.value, workingValue, 's1 working memory must keep its own value despite s2 using the same key');

  const promptAfter = await promptState();
  assert.ok(promptAfter.revision > promptBefore.revision, 'store-revision must advance after a write');
  assert.equal(
    promptAfter.text.includes(workingValue),
    false,
    'working memory value must not leak without session context'
  );
  assert.equal(
    promptAfter.text.includes(s2Value),
    false,
    'other session working memory must not leak without session context'
  );

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s2, tier: 'working', objectId: wKey });
  assert.equal(r.allowed, false, 'cross-session read must be denied');
  assert.equal(r.reason, 'cross-session-denied');

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s2,
    tier: 'working',
    objectId: crossKey,
    value: 'cross-should-not-write',
  });
  assert.equal(r.allowed, false, 'cross-session write must be denied');
  assert.equal(r.reason, 'cross-session-denied');

  r = await call({ action: 'read', sessionId: s2, targetSessionId: s2, tier: 'working', objectId: crossKey });
  assert.equal(r.allowed, false, 'denied cross-session write must not create a row');
  assert.equal(r.reason, 'memory-not-found');

  r = await call({ action: 'read', sessionId: s1, tier: 'working', objectId: wKey });
  assert.equal(r.allowed, false, 'request without targetSessionId must be denied');
  assert.equal(r.reason, 'missing-target-session');

  r = await call({
    action: 'write',
    sessionId: s3,
    targetSessionId: s3,
    tier: 'working',
    objectId: wKey,
    value: 'acl-denied-value',
  });
  assert.equal(r.allowed, false, 'ACL write=false must deny write');
  assert.equal(r.reason, 'acl-denied');

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'nope', objectId: wKey });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'invalid-tier');

  r = await call({ action: 'write', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: wKey });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'missing-value');

  r = await call({ action: 'delete', sessionId: s1 });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'unknown-action');

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'episodic',
    objectId: epId,
    value: epValue,
    credentials: epCred,
  });
  assert.equal(r.allowed, true, JSON.stringify(r));

  r = await call({
    action: 'read',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'episodic',
    objectId: epId,
    credentials: epWrong,
  });
  assert.equal(r.allowed, false, 'wrong episodic credentials must be denied');
  assert.equal(r.reason, 'credentials-not-matched');

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'episodic', objectId: epId });
  assert.equal(r.allowed, false, 'missing episodic credentials must be denied');
  assert.equal(r.reason, 'credentials-missing');

  r = await call({
    action: 'read',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'episodic',
    objectId: epId,
    credentials: epCred,
  });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.value, epValue);

  r = await call({
    action: 'write',
    sessionId: s2,
    targetSessionId: s2,
    tier: 'persona',
    personaId: p1,
    value: personaValue,
  });
  assert.equal(r.allowed, false, 'persona write without session authorization must be denied');
  assert.equal(r.reason, 'persona-forbidden');

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'persona',
    personaId: p1,
    value: personaValue,
  });
  assert.equal(r.allowed, true, JSON.stringify(r));

  r = await call({ action: 'read', sessionId: s2, targetSessionId: s2, tier: 'persona', personaId: p1 });
  assert.equal(r.allowed, false, 'persona read without session authorization must be denied');
  assert.equal(r.reason, 'persona-forbidden');

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'persona', personaId: p1 });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.value, personaValue);

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'graph',
    objectId: relId,
    value: graphValue,
    relationTag: tagBad,
  });
  assert.equal(r.allowed, false, 'unapproved relation tag must be denied');
  assert.equal(r.reason, 'relation-tag-not-approved');

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'graph',
    objectId: relId,
    value: graphValue,
  });
  assert.equal(r.allowed, false, 'missing relation tag must be denied');
  assert.equal(r.reason, 'relation-tag-missing');

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'graph',
    objectId: relId,
    value: graphValue,
    relationTag: tagOk,
  });
  assert.equal(r.allowed, true, JSON.stringify(r));

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'graph', objectId: relId });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.entries.length, 1, 'only the validated relation may enter the global graph');
  assert.equal(r.entries[0].relationTag, tagOk);
  assert.equal(r.entries[0].value, graphValue);

  r = await call({ action: 'read', sessionId: s2, targetSessionId: s2, tier: 'graph', objectId: relId });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.entries.length, 1, 'validated global graph relation must be shared');
  assert.equal(r.entries[0].relationTag, tagOk);

  r = await call({
    action: 'write',
    sessionId: s1,
    targetSessionId: s1,
    tier: 'working',
    objectId: keepKey,
    value: 'keep-' + uid,
  });
  assert.equal(r.allowed, true, JSON.stringify(r));

  r = await call({ action: 'end', sessionId: s1 });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.workingCleared, true, 'ending a session must clear its working memory');

  r = await call({ action: 'status', sessionId: s1 });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.status, 'ended');
  assert.equal(r.workingCount, 0, 'working memory count must be zero after session end');

  r = await call({ action: 'read', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: keepKey });
  assert.equal(r.allowed, false, 'requests after session end must be denied');
  assert.equal(r.reason, 'session-ended');

  r = await call({ action: 'status', sessionId: s2 });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.status, 'active');
  assert.equal(r.workingCount, 1, 's2 working memory must be unaffected by ending s1');

  await call({ action: 'end', sessionId: s2 });
  await call({ action: 'end', sessionId: s3 });
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  function decodePayload(raw) {
    let current = raw;
    for (let i = 0; i < 8; i += 1) {
      if (current === null || current === undefined) return current;
      if (typeof current === 'string') {
        try {
          const parsed = JSON.parse(current);
          if (parsed === current) return current;
          current = parsed;
          continue;
        } catch (err) {
          return current;
        }
      }
      if (Array.isArray(current)) {
        if (current.length === 1) {
          current = current[0];
          continue;
        }
        if (current.length > 0 && current[0] && typeof current[0].text === 'string') {
          current = current[0].text;
          continue;
        }
        return current;
      }
      if (typeof current === 'object') {
        if (typeof current.text === 'string') {
          current = current.text;
          continue;
        }
        if (typeof current.content === 'string') {
          current = current.content;
          continue;
        }
        if (Array.isArray(current.content)) {
          current = current.content;
          continue;
        }
        return current;
      }
      return current;
    }
    return current;
  }

  const toolName = 'ssm_memory_access';
  const uid = globalThis.crypto.randomUUID();
  const s1 = `it-${uid}-s1`;
  const p1 = `it-${uid}-p1`;
  const tagOk = `it-${uid}-tag-ok`;
  const wKey = `it-${uid}-wk`;
  const workingValue = `it-${uid}-working-value`;
  const crossTarget = `it-${uid}-other-session`;

  const aclAll = [
    { tier: 'working', read: true, write: true },
    { tier: 'episodic', read: true, write: true },
    { tier: 'persona', read: true, write: true },
    { tier: 'graph', read: true, write: true },
  ];

  const responses = [
    {
      tool: toolName,
      arguments: {
        action: 'allocate',
        sessionId: s1,
        accessControlList: aclAll,
        personaAuthorizations: [p1],
        validatedRelationTags: [tagOk],
      },
    },
    {
      tool: toolName,
      arguments: {
        action: 'write',
        sessionId: s1,
        targetSessionId: s1,
        tier: 'working',
        objectId: wKey,
        value: workingValue,
      },
    },
    {
      tool: toolName,
      arguments: { action: 'read', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: wKey },
    },
    {
      tool: toolName,
      arguments: { action: 'read', sessionId: s1, targetSessionId: crossTarget, tier: 'working', objectId: wKey },
    },
    { tool: toolName, arguments: { action: 'end', sessionId: s1 } },
    {
      tool: toolName,
      arguments: { action: 'read', sessionId: s1, targetSessionId: s1, tier: 'working', objectId: wKey },
    },
    { tool: toolName, arguments: { action: 'status', sessionId: s1 } },
    '已完成会话级记忆访问控制的真实回合检查。',
  ];

  const result = await runTask({
    prompt:
      '请使用 ssm_memory_access 工具依次分配会话、写入当前会话工作记忆、读取当前会话记忆、尝试跨会话读取、结束会话、确认结束后访问被拒并查询会话状态。',
    responses,
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'runTask must produce at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');

  const calls = result.events.filter((e) => e && e.type === 'tool/call' && e.data && e.data.name === toolName);
  assert.equal(calls.length, 7, 'expected seven ssm_memory_access tool calls in the turn');

  function payloadFor(call) {
    assert.ok(call && call.data && call.data.callId, 'tool call must carry a callId');
    const hit = result.events.find(
      (e) =>
        e &&
        e.type === 'tool/result' &&
        e.data &&
        e.data.message &&
        e.data.message.toolCallId === call.data.callId
    );
    assert.ok(hit, 'tool/result missing for callId ' + call.data.callId);
    const message = hit.data.message;
    assert.notEqual(message.isError, true, message?.error?.message);
    return decodePayload(message.content);
  }

  const alloc = payloadFor(calls[0]);
  assert.equal(alloc.allowed, true, JSON.stringify(alloc));

  const write = payloadFor(calls[1]);
  assert.equal(write.allowed, true, JSON.stringify(write));
  assert.equal(write.changed, true);

  const ownRead = payloadFor(calls[2]);
  assert.equal(ownRead.allowed, true, JSON.stringify(ownRead));
  assert.equal(ownRead.value, workingValue);

  const crossRead = payloadFor(calls[3]);
  assert.equal(crossRead.allowed, false, 'cross-session read in a real turn must be denied');
  assert.equal(crossRead.reason, 'cross-session-denied');

  const end = payloadFor(calls[4]);
  assert.equal(end.allowed, true, JSON.stringify(end));
  assert.equal(end.workingCleared, true);

  const afterEnd = payloadFor(calls[5]);
  assert.equal(afterEnd.allowed, false, 'read after session end must be denied');
  assert.equal(afterEnd.reason, 'session-ended');

  const status = payloadFor(calls[6]);
  assert.equal(status.allowed, true, JSON.stringify(status));
  assert.equal(status.status, 'ended');
  assert.equal(status.workingCount, 0);
}
