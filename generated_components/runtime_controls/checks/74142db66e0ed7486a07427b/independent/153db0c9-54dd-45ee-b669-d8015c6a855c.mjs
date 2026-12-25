function unwrapContent(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch (_error) {
        return raw;
      }
    }
    if (Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch (_error) {
        return raw;
      }
    }
    if (typeof raw.text === 'string') {
      try {
        return JSON.parse(raw.text);
      } catch (_error) {
        return raw;
      }
    }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const terminalId = 'tb-runtime-terminal-' + unique;
  const pendingId = 'tb-runtime-pending-' + unique;
  const openId = 'tb-runtime-open-' + unique;
  const missingId = 'tb-runtime-missing-' + unique;

  const recordCallId = 'tb-runtime-record-' + unique;
  const recordBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: recordCallId,
      name: 'terminalBranch_record',
      arguments: JSON.stringify({
        subquestions: [
          { id: terminalId, text: 'Synthetic subquestion coinciding with a candidate answer' },
          { id: pendingId, text: 'Synthetic subquestion not coinciding with a candidate answer' }
        ],
        candidateAnswers: ['B'],
        matchVerdicts: { [terminalId]: true, [pendingId]: false }
      })
    }],
    signal: new AbortController().signal
  });
  const recordHit = recordBatch.results.find((r) => r.callId === recordCallId);
  assert.ok(recordHit);
  const recordItem = recordHit.result;
  assert.equal(recordItem.isError, false, recordItem.error?.message);
  assert.equal(recordItem.value.ok, true);
  assert.equal(recordItem.value.queued, true);
  assert.equal(recordItem.value.count, 2);

  const expandCallId = 'tb-runtime-expand-' + unique;
  const expandBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: expandCallId,
      name: 'terminalBranch_expand',
      arguments: JSON.stringify({ nodeIds: [terminalId, pendingId] })
    }],
    signal: new AbortController().signal
  });
  const expandHit = expandBatch.results.find((r) => r.callId === expandCallId);
  assert.ok(expandHit);
  const expandItem = expandHit.result;
  assert.equal(expandItem.isError, false, expandItem.error?.message);
  assert.equal(expandItem.value.ok, true);
  // Derived from the paper rule: the coinciding subquestion is a terminal goal,
  // so only the non-coinciding subquestion remains expandable.
  assert.deepEqual(expandItem.value.expandable, [pendingId]);
  assert.deepEqual(expandItem.value.blocked, [terminalId]);
  assert.ok(expandItem.value.terminal.includes(terminalId));
  assert.equal(expandItem.value.terminal.includes(pendingId), false);
  assert.ok(expandItem.value.pending.includes(pendingId));
  assert.equal(expandItem.value.pending.includes(terminalId), false);

  const openRecordCallId = 'tb-runtime-open-record-' + unique;
  const openRecordBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: openRecordCallId,
      name: 'terminalBranch_record',
      arguments: JSON.stringify({
        subquestions: [{ id: openId, text: 'Synthetic open-question subquestion' }],
        candidateAnswers: [],
        matchVerdicts: { [openId]: true }
      })
    }],
    signal: new AbortController().signal
  });
  const openRecordHit = openRecordBatch.results.find((r) => r.callId === openRecordCallId);
  assert.ok(openRecordHit);
  const openRecordItem = openRecordHit.result;
  assert.equal(openRecordItem.isError, false, openRecordItem.error?.message);
  assert.equal(openRecordItem.value.ok, true);
  assert.equal(openRecordItem.value.queued, true);

  const openExpandCallId = 'tb-runtime-open-expand-' + unique;
  const openExpandBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: openExpandCallId,
      name: 'terminalBranch_expand',
      arguments: JSON.stringify({ nodeIds: [openId] })
    }],
    signal: new AbortController().signal
  });
  const openExpandHit = openExpandBatch.results.find((r) => r.callId === openExpandCallId);
  assert.ok(openExpandHit);
  const openExpandItem = openExpandHit.result;
  assert.equal(openExpandItem.isError, false, openExpandItem.error?.message);
  assert.equal(openExpandItem.value.ok, true);
  // Without candidate answers the coincidence branch must not trigger.
  assert.deepEqual(openExpandItem.value.expandable, [openId]);
  assert.deepEqual(openExpandItem.value.blocked, []);
  assert.equal(openExpandItem.value.terminal.includes(openId), false);
  assert.ok(openExpandItem.value.pending.includes(openId));

  const missingCallId = 'tb-runtime-missing-' + unique;
  const missingBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: missingCallId,
      name: 'terminalBranch_record',
      arguments: JSON.stringify({
        subquestions: [{ id: missingId, text: 'Synthetic subquestion without a match verdict' }],
        candidateAnswers: ['B'],
        matchVerdicts: {}
      })
    }],
    signal: new AbortController().signal
  });
  const missingHit = missingBatch.results.find((r) => r.callId === missingCallId);
  assert.ok(missingHit);
  const missingItem = missingHit.result;
  assert.equal(missingItem.isError, false, missingItem.error?.message);
  assert.equal(missingItem.value.ok, false);
  assert.equal(missingItem.value.reason, 'missing-match-verdict');
  assert.deepEqual(missingItem.value.missing, [missingId]);

  const missingExpandCallId = 'tb-runtime-missing-expand-' + unique;
  const missingExpandBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: missingExpandCallId,
      name: 'terminalBranch_expand',
      arguments: JSON.stringify({ nodeIds: [missingId] })
    }],
    signal: new AbortController().signal
  });
  const missingExpandHit = missingExpandBatch.results.find((r) => r.callId === missingExpandCallId);
  assert.ok(missingExpandHit);
  const missingExpandItem = missingExpandHit.result;
  assert.equal(missingExpandItem.isError, false, missingExpandItem.error?.message);
  assert.equal(missingExpandItem.value.ok, true);
  // A rejected record must not create a terminal marker for the missing node.
  assert.deepEqual(missingExpandItem.value.expandable, [missingId]);
  assert.deepEqual(missingExpandItem.value.blocked, []);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();
  const terminalId = 'tb-integration-terminal-' + unique;
  const pendingId = 'tb-integration-pending-' + unique;

  const result = await runTask({
    prompt: 'Record two synthetic atomic subquestions with their match verdicts, then request which nodes may be expanded.',
    responses: [
      {
        tool: 'terminalBranch_record',
        arguments: {
          subquestions: [
            { id: terminalId, text: 'Synthetic subquestion coinciding with a candidate answer' },
            { id: pendingId, text: 'Synthetic subquestion not coinciding with a candidate answer' }
          ],
          candidateAnswers: ['B'],
          matchVerdicts: { [terminalId]: true, [pendingId]: false }
        }
      },
      {
        tool: 'terminalBranch_expand',
        arguments: { nodeIds: [terminalId, pendingId] }
      },
      'Completed.',
      'No further action required.'
    ]
  });

  assert.ok(result);
  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2);
  assert.ok(Array.isArray(result.events));

  const recordCall = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'terminalBranch_record');
  assert.ok(recordCall);
  assert.ok(recordCall.data.callId);
  const recordMessage = result.events.find((e) =>
    e.type === 'tool/result' &&
    e.data &&
    e.data.message &&
    e.data.message.toolCallId === recordCall.data.callId
  )?.data?.message;
  assert.ok(recordMessage);
  assert.notEqual(recordMessage.isError, true);
  const recordPayload = unwrapContent(recordMessage.content);
  assert.ok(recordPayload);
  assert.equal(recordPayload.ok, true);
  assert.equal(recordPayload.queued, true);

  const expandCall = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'terminalBranch_expand');
  assert.ok(expandCall);
  assert.ok(expandCall.data.callId);
  const expandMessage = result.events.find((e) =>
    e.type === 'tool/result' &&
    e.data &&
    e.data.message &&
    e.data.message.toolCallId === expandCall.data.callId
  )?.data?.message;
  assert.ok(expandMessage);
  assert.notEqual(expandMessage.isError, true);
  const expandPayload = unwrapContent(expandMessage.content);
  assert.ok(expandPayload);
  assert.equal(expandPayload.ok, true);
  // Paper rule: coinciding subquestion becomes terminal and is blocked,
  // while the non-coinciding subquestion stays pending and expandable.
  assert.deepEqual(expandPayload.expandable, [pendingId]);
  assert.deepEqual(expandPayload.blocked, [terminalId]);
  assert.ok(expandPayload.terminal.includes(terminalId));
  assert.equal(expandPayload.terminal.includes(pendingId), false);
  assert.ok(expandPayload.pending.includes(pendingId));
  assert.equal(expandPayload.pending.includes(terminalId), false);
  const texts = [];
  for (const r of result.requests) for (const m of (Array.isArray(r?.messages) ? r.messages : [])) {
    if (typeof m?.text === 'string') texts.push(m.text);
    if (typeof m?.content === 'string') texts.push(m.content);
    if (Array.isArray(m?.content)) for (const p of m.content) if (typeof p?.text === 'string') texts.push(p.text);
  }
  for (const e of result.events) {
    if (!e || e.type === 'tool/call' || e.type === 'tool/result') continue;
    try { texts.push(typeof e.data === 'string' ? e.data : JSON.stringify(e.data)); } catch (_error) {}
  }
  const only = texts.filter((t) => typeof t === 'string' && t.includes(pendingId) && !t.includes(terminalId));
  assert.ok(only.length >= 1);
  assert.ok(only.some((t) => t.includes('pending subquestions only')));
}
