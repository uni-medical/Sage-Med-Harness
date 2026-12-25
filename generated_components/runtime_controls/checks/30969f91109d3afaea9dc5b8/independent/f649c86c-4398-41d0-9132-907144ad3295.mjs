function decodeToolMessageContent(raw) {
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

function reasonFromToolMessageContent(raw) {
  const decoded = decodeToolMessageContent(raw);
  if (typeof decoded === 'string') return decoded;
  if (Array.isArray(decoded)) {
    let text = '';
    for (const block of decoded) {
      if (typeof block === 'string') text += ' ' + block;
      else if (block && typeof block.text === 'string') text += ' ' + block.text;
    }
    return text.trim();
  }
  if (decoded && typeof decoded === 'object') {
    if (typeof decoded.reason === 'string') return decoded.reason;
    if (typeof decoded.message === 'string') return decoded.message;
    if (typeof decoded.text === 'string') return decoded.text;
    if (decoded.error && typeof decoded.error.message === 'string') return decoded.error.message;
    if (typeof decoded.error === 'string') return decoded.error;
  }
  return '';
}

function toolErrorMessage(item) {
  if (!item) return '';
  if (typeof item.error === 'string') return item.error;
  if (item.error && typeof item.error.message === 'string') return item.error.message;
  return '';
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const svc = ctx.reflect.get('qstfAccess');
  assert.ok(svc, 'qstfAccess service is not registered');
  assert.equal(typeof svc.setQuestionPolicy, 'function', 'setQuestionPolicy service method missing');
  assert.equal(typeof svc.clearQuestionPolicy, 'function', 'clearQuestionPolicy service method missing');
  assert.equal(typeof svc.filterView, 'function', 'filterView service method missing');
  assert.equal(typeof svc.getQuestionPolicy, 'function', 'getQuestionPolicy service method missing');

  const uid = globalThis.crypto.randomUUID();
  const compact = uid.split('-').join('');
  const T = Date.parse('2025-03-10T12:00:00.000Z');
  const qid = 'qstf-runtime-' + compact;
  const target = 'enc-target-' + compact;
  const sessionA = 'qstf-sa-' + compact;
  const sessionB = 'qstf-sb-' + compact;
  const qidA = 'qstf-qa-' + compact;
  const badSession = 'qstf-bad-' + compact;
  const toolName = 'ehr.qstfProbe_' + compact;
  const signal = new AbortController().signal;
  let executions = 0;
  let callSeq = 0;
  let registration = null;

  async function invokeProbe(args) {
    callSeq += 1;
    const callId = compact + '-call-' + callSeq;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'probe call missing in execution batch');
    const item = hit.result;
    assert.ok(item, 'probe call result missing');
    return item;
  }

  try {
    registration = ctx.tools.register({
      name: toolName,
      description: 'qstf runtime permission probe',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          questionId: { type: 'string' },
          qstfViewId: { type: 'string' }
        },
        required: ['value']
      },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args) => {
        executions += 1;
        return { ok: true, received: args.value };
      }
    });

    const noCutoff = svc.setQuestionPolicy({ sessionId: badSession, questionId: qid + '-nocutoff', taskType: 'other' });
    assert.equal(noCutoff.ok, false, 'policy without cutoff must be rejected');
    const noTarget = svc.setQuestionPolicy({ sessionId: badSession, questionId: qid + '-notarget', cutoff: T, taskType: 'code-task' });
    assert.equal(noTarget.ok, false, 'code-task policy without target encounter must be rejected');

    const set1 = svc.setQuestionPolicy({
      questionId: qid,
      cutoff: T,
      taskType: 'code-task',
      targetEncounterId: target,
      activate: false
    });
    assert.equal(set1.ok, true, set1.reason);
    assert.ok(typeof set1.viewId === 'string' && set1.viewId.length > 0, 'qstf view id missing');

    const blockedItem = await invokeProbe({ value: 'raw', questionId: qid });
    assert.equal(blockedItem.isError, true, 'protected call without qstfViewId must be rejected');
    assert.ok(toolErrorMessage(blockedItem).includes('qstf:'), 'blocked call error must expose qstf reason: ' + toolErrorMessage(blockedItem));
    assert.equal(executions, 0, 'blocked protected call executed the tool');

    const allowedItem = await invokeProbe({ value: 'allowed', questionId: qid, qstfViewId: set1.viewId });
    assert.equal(allowedItem.isError, false, toolErrorMessage(allowedItem));
    assert.equal(allowedItem.value && allowedItem.value.ok, true, 'allowed protected call did not succeed');
    assert.equal(allowedItem.value && allowedItem.value.received, 'allowed', 'allowed protected call returned wrong value');
    assert.equal(executions, 1, 'allowed protected call did not execute exactly once');

    const set2 = svc.setQuestionPolicy({
      questionId: qid,
      cutoff: T,
      taskType: 'code-task',
      targetEncounterId: target,
      activate: false
    });
    assert.equal(set2.ok, true, set2.reason);
    assert.ok(set2.viewId !== set1.viewId, 'renew policy must issue a new view id');

    const staleItem = await invokeProbe({ value: 'stale', questionId: qid, qstfViewId: set1.viewId });
    assert.equal(staleItem.isError, true, 'stale qstfViewId must be rejected');
    assert.ok(toolErrorMessage(staleItem).includes('qstf:'), 'stale view rejection must expose qstf reason: ' + toolErrorMessage(staleItem));
    assert.equal(executions, 1, 'stale-view protected call executed the tool');

    const allowedItem2 = await invokeProbe({ value: 'allowed2', questionId: qid, qstfViewId: set2.viewId });
    assert.equal(allowedItem2.isError, false, toolErrorMessage(allowedItem2));
    assert.equal(allowedItem2.value && allowedItem2.value.ok, true, 'renewed allowed call did not succeed');
    assert.equal(executions, 2, 'renewed allowed call did not execute exactly once');

    const items = [
      { id: 'record-early', kind: 'record', availableAt: T - 5, encountId: target, codes: [{ codeType: 'dx', value: 'A' }, { codeType: 'px', value: 'B' }, { codeType: 'other', value: 'C' }] },
      { id: 'record-other', kind: 'record', availableAt: T - 5, encountId: 'enc-other-' + compact, codes: [{ codeType: 'dx', value: 'D' }] },
      { id: 'record-at', kind: 'record', availableAt: T, encountId: target },
      { id: 'document-by', kind: 'document', availableAt: T - 100, finalizedAt: T, encountId: target, codes: [{ codeType: 'dx', value: 'E' }] },
      { id: 'document-late', kind: 'document', availableAt: T - 100, finalizedAt: T + 1, encountId: target, codes: [{ codeType: 'px', value: 'F' }] },
      { id: 'image-pre', kind: 'image', acquiredAt: T - 1 },
      { id: 'image-at', kind: 'image', acquiredAt: T },
      { id: 'report-by', kind: 'report', finalizedAt: T, linkedImageId: 'image-pre' },
      { id: 'report-late', kind: 'report', finalizedAt: T + 1, linkedImageId: 'image-pre' },
      { id: 'no-time', kind: 'record' },
      { id: 'unknown-kind', kind: 'lab-row', availableAt: T - 1 }
    ];

    const filtered = svc.filterView({ viewId: set2.viewId, items });
    assert.equal(filtered.ok, true, filtered.reason);
    // record availableAt < t; document/report finalizedAt <= t; image acquiredAt < t; post-t doc/report and unknown/no-time excluded.
    const expectedIds = ['record-early', 'record-other', 'document-by', 'image-pre', 'report-by'];
    assert.deepEqual(filtered.items.map((x) => x.id), expectedIds);

    const early = filtered.items.find((x) => x.id === 'record-early');
    assert.ok(early, 'early target record missing');
    // code-task hides dx/px codes from target encounter regardless of timing.
    assert.deepEqual(early.codes, [{ codeType: 'other', value: 'C' }]);

    const other = filtered.items.find((x) => x.id === 'record-other');
    assert.ok(other, 'other-encounter record missing');
    assert.deepEqual(other.codes, [{ codeType: 'dx', value: 'D' }]);

    const docBy = filtered.items.find((x) => x.id === 'document-by');
    assert.ok(docBy, 'document finalized by t missing');
    assert.deepEqual(docBy.codes, []);

    assert.ok(filtered.items.some((x) => x.id === 'image-pre'), 'image acquired before t must remain visible');
    assert.ok(!filtered.items.some((x) => x.id === 'report-late'), 'report finalized after t must be withheld');
    assert.ok(!filtered.items.some((x) => x.id === 'document-late'), 'document finalized after t must be withheld even with early availableAt');

    const setOther = svc.setQuestionPolicy({ questionId: qid, cutoff: T, taskType: 'other', activate: false });
    assert.equal(setOther.ok, true, setOther.reason);
    const filteredOther = svc.filterView({ viewId: setOther.viewId, items });
    assert.equal(filteredOther.ok, true, filteredOther.reason);
    assert.deepEqual(filteredOther.items.map((x) => x.id), expectedIds);
    const earlyOther = filteredOther.items.find((x) => x.id === 'record-early');
    assert.ok(earlyOther, 'early target record missing for non-code task');
    // non-code-task must not hide target encounter codes.
    assert.deepEqual(earlyOther.codes, [
      { codeType: 'dx', value: 'A' },
      { codeType: 'px', value: 'B' },
      { codeType: 'other', value: 'C' }
    ]);
    const docOther = filteredOther.items.find((x) => x.id === 'document-by');
    assert.ok(docOther, 'document finalized by t missing for non-code task');
    assert.deepEqual(docOther.codes, [{ codeType: 'dx', value: 'E' }]);

    const setA = svc.setQuestionPolicy({ sessionId: sessionA, questionId: qidA, cutoff: T, taskType: 'other', activate: false });
    assert.equal(setA.ok, true, setA.reason);
    const cross = svc.filterView({
      sessionId: sessionB,
      viewId: setA.viewId,
      items: [{ id: 'keep', kind: 'record', availableAt: T - 1 }]
    });
    assert.equal(cross.ok, false, 'view must not resolve in another session');
    const good = svc.filterView({
      sessionId: sessionA,
      viewId: setA.viewId,
      items: [
        { id: 'keep', kind: 'record', availableAt: T - 1 },
        { id: 'drop', kind: 'record', availableAt: T }
      ]
    });
    assert.equal(good.ok, true, good.reason);
    assert.deepEqual(good.items.map((x) => x.id), ['keep']);
    assert.equal(svc.getQuestionPolicy({ sessionId: sessionA, questionId: qidA }).ok, true, 'named-session policy not visible in own session');
    assert.equal(svc.getQuestionPolicy({ sessionId: sessionB, questionId: qidA }).ok, false, 'named-session policy leaked to other session');
    assert.equal(svc.getQuestionPolicy({ questionId: qidA }).ok, false, 'named-session policy leaked to default session');
  } finally {
    try { svc.clearQuestionPolicy({ questionId: qid }); } catch (err) {}
    try { svc.clearQuestionPolicy({ sessionId: sessionA, questionId: qidA }); } catch (err) {}
    try { svc.clearQuestionPolicy({ sessionId: sessionB }); } catch (err) {}
    try { svc.clearQuestionPolicy({ sessionId: badSession }); } catch (err) {}
    try {
      if (typeof registration === 'function') registration();
      else if (registration && typeof registration.dispose === 'function') registration.dispose();
    } catch (err) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const svc = ctx.reflect.get('qstfAccess');
  assert.ok(svc, 'qstfAccess service is not registered');

  const uid = globalThis.crypto.randomUUID();
  const compact = uid.split('-').join('');
  const T = Date.parse('2025-03-10T12:00:00.000Z');
  const qid = 'qstf-integration-' + compact;
  const target = 'enc-integration-' + compact;
  const toolName = 'ehr.qstfProbe_' + compact;
  const signal = new AbortController().signal;
  let executions = 0;
  let registration = null;
  let sessionId;
  let setResult = null;
  let hookAgent = null;
  let hookError = null;
  let allowedResult = null;

  try {
    registration = ctx.tools.register({
      name: toolName,
      description: 'qstf integration permission probe',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          questionId: { type: 'string' },
          qstfViewId: { type: 'string' }
        },
        required: ['value']
      },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args) => {
        executions += 1;
        return { ok: true, received: args.value };
      }
    });

    const result = await runTask({
      prompt: '请执行一次受保护的 EHR 探测工具调用以验证问题级时间过滤访问控制，然后简短完成确认。',
      responses: [
        { tool: toolName, arguments: { value: 'blocked-without-view', questionId: qid } },
        '完成确认'
      ],
      before: (agent) => {
        try {
          hookAgent = agent;
          sessionId = agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0
            ? agent.session.id
            : undefined;
          setResult = svc.setQuestionPolicy({
            sessionId,
            questionId: qid,
            cutoff: T,
            taskType: 'code-task',
            targetEncounterId: target,
            activate: true
          });
        } catch (err) {
          hookError = err;
        }
      },
      after: async (agent) => {
        try {
          hookAgent = agent || hookAgent;
          if (setResult && setResult.ok && setResult.viewId) {
            const callId = compact + '-allowed';
            const agentForCall = agent || hookAgent;
            const batch = await ctx.tools.execute({
              calls: [{
                type: 'tool-call',
                id: callId,
                name: toolName,
                arguments: JSON.stringify({ value: 'allowed-in-session', questionId: qid, qstfViewId: setResult.viewId })
              }],
              signal,
              ...(agentForCall ? { agent: agentForCall } : {})
            });
            const hit = batch.results.find((r) => r.callId === callId);
            allowedResult = hit ? hit.result : null;
          }
        } catch (err) {
          hookError = err;
        }
      }
    });

    assert.equal(hookError, null, hookError && hookError.message ? hookError.message : 'runTask hook failed');
    assert.ok(setResult && setResult.ok === true, setResult && setResult.reason ? setResult.reason : 'setQuestionPolicy failed in before hook');
    assert.ok(setResult.viewId, 'integration qstf view id missing');
    assert.ok(result && result.requests && result.requests.length >= 2, 'runTask did not produce an agent turn with tool call followed by confirmation');

    const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.ok(call && call.data && typeof call.data.callId === 'string', 'protected tool call event missing');
    const message = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'protected tool result event missing');
    assert.equal(message.isError, true, 'protected call without qstfViewId must fail in the agent turn');
    const reason = reasonFromToolMessageContent(message.content);
    assert.ok(reason.includes('qstf:'), 'blocked integration call reason not exposed: ' + reason);

    assert.ok(allowedResult, 'allowed session-scoped tool call result missing');
    assert.equal(allowedResult.isError, false, toolErrorMessage(allowedResult));
    assert.equal(allowedResult.value && allowedResult.value.ok, true, 'allowed session-scoped tool call did not succeed');
    assert.equal(allowedResult.value && allowedResult.value.received, 'allowed-in-session', 'allowed session-scoped tool call returned wrong value');
    assert.equal(executions, 1, 'only the allowed session-scoped call should have executed the tool');

    const filtered = svc.filterView({
      sessionId,
      viewId: setResult.viewId,
      items: [
        { id: 'pre-record', kind: 'record', availableAt: T - 1, encountId: target, codes: [{ codeType: 'dx', value: 'X' }, { codeType: 'other', value: 'Y' }] },
        { id: 'post-doc', kind: 'document', availableAt: T - 10, finalizedAt: T + 1, encountId: target },
        { id: 'pre-image', kind: 'image', acquiredAt: T - 1 },
        { id: 'pre-report', kind: 'report', finalizedAt: T },
        { id: 'post-report', kind: 'report', finalizedAt: T + 1 }
      ]
    });
    assert.equal(filtered.ok, true, filtered.reason);
    // record < t, image < t, report finalized <= t survive; post-t document/report excluded; target dx code hidden.
    assert.deepEqual(filtered.items.map((x) => x.id), ['pre-record', 'pre-image', 'pre-report']);
    const preRecord = filtered.items.find((x) => x.id === 'pre-record');
    assert.ok(preRecord, 'pre-cutoff record missing in integration view');
    assert.deepEqual(preRecord.codes, [{ codeType: 'other', value: 'Y' }]);
  } finally {
    try { svc.clearQuestionPolicy({ sessionId, questionId: qid }); } catch (err) {}
    try { svc.clearQuestionPolicy({ questionId: qid }); } catch (err) {}
    try {
      if (typeof registration === 'function') registration();
      else if (registration && typeof registration.dispose === 'function') registration.dispose();
    } catch (err) {}
  }
}
