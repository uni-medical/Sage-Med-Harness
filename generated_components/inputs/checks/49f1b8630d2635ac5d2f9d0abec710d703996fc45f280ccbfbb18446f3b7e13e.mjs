function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const toolName = 'date-gated-retrieval-filter';

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() 应返回数组');
    const definition = definitions.find((entry) => entry && entry.name === toolName);
    assert.ok(definition, '应注册工具 ' + toolName);

    const tag = globalThis.crypto.randomUUID();
    const windowStart = '2035-11-20';
    const records = [
      { recordId: tag + '-before-1', date: '2035-11-18', payload: { keep: true, level: 1 } },
      { recordId: tag + '-before-2', date: '2035-11-19', payload: { keep: true, level: 2 } },
      { recordId: tag + '-edge', date: '2035-11-20', payload: { keep: false } },
      { recordId: tag + '-after', date: '2035-11-21', payload: { keep: false } }
    ];
    const snapshot = records.map((record) => ({ ...record }));
    // 原文规则：仅保留 date 严格早于 decisionWindowStart 的记录，故 2035-11-18/19 保留，2035-11-20/21 丢弃且顺序不变。
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({ decisionWindowStart: windowStart, records })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), '批量执行结果应包含 results 数组');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, '应包含按 callId 匹配的工具结果');
    const item = hit.result;
    assert.ok(item, '工具结果项应存在');
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : '合法请求应执行成功');
    assert.ok(Array.isArray(item.value), '工具返回值应为记录数组');
    assert.deepEqual(item.value, [records[0], records[1]], '只应返回严格早于窗口起点的记录且保持原样');
    assert.equal(item.value.length, 2, '等于或晚于窗口起点的记录必须被丢弃');
    assert.deepEqual(records, snapshot, '调用方传入的候选记录不应被改写');

    const invalidDateId = globalThis.crypto.randomUUID();
    const missingDateId = globalThis.crypto.randomUUID();
    const missingWindowId = globalThis.crypto.randomUUID();
    const invalidBatch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: invalidDateId,
          name: toolName,
          arguments: JSON.stringify({
            decisionWindowStart: windowStart,
            records: [{ recordId: tag + '-bad-date', date: '2035-02-30' }]
          })
        },
        {
          type: 'tool-call',
          id: missingDateId,
          name: toolName,
          arguments: JSON.stringify({
            decisionWindowStart: windowStart,
            records: [{ recordId: tag + '-missing-date', payload: 'x' }]
          })
        },
        {
          type: 'tool-call',
          id: missingWindowId,
          name: toolName,
          arguments: JSON.stringify({
            records: [{ recordId: tag + '-missing-window', date: '2035-11-18' }]
          })
        }
      ],
      signal: new AbortController().signal
    });
    assert.ok(invalidBatch && Array.isArray(invalidBatch.results), '非法请求批量执行结果应包含 results 数组');

    const badDateHit = invalidBatch.results.find((entry) => entry.callId === invalidDateId);
    assert.ok(badDateHit, '应包含非法日期调用结果');
    assert.equal(badDateHit.result.isError, true, '非法日历日期必须被拒绝');
    assert.ok(badDateHit.result.error, '非法日期拒绝应带错误信息');

    const missingDateHit = invalidBatch.results.find((entry) => entry.callId === missingDateId);
    assert.ok(missingDateHit, '应包含缺失记录日期调用结果');
    assert.equal(missingDateHit.result.isError, true, '缺失记录日期必须被拒绝');
    assert.ok(missingDateHit.result.error, '缺失记录日期拒绝应带错误信息');

    const missingWindowHit = invalidBatch.results.find((entry) => entry.callId === missingWindowId);
    assert.ok(missingWindowHit, '应包含缺失窗口起点调用结果');
    assert.equal(missingWindowHit.result.isError, true, '缺失决策窗口起点必须被拒绝');
    assert.ok(missingWindowHit.result.error, '缺失窗口起点拒绝应带错误信息');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const toolName = 'date-gated-retrieval-filter';
    const tag = globalThis.crypto.randomUUID();
    const windowStart = '2036-04-10';
    const records = [
      { recordId: tag + '-early', date: '2036-04-09', payload: 'keep' },
      { recordId: tag + '-equal', date: '2036-04-10', payload: 'drop' },
      { recordId: tag + '-late', date: '2036-04-11', payload: 'drop' }
    ];
    // 原文规则：仅 2036-04-09 严格早于窗口起点而保留；2036-04-10 等于、2036-04-11 晚于窗口起点均应丢弃。
    const result = await runTask({
      prompt: '请调用 ' + toolName + ' 对给定候选记录执行日期门控，并确认结果。',
      responses: [
        {
          tool: toolName,
          arguments: { decisionWindowStart: windowStart, records }
        },
        '已完成日期门控过滤确认。'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask 应返回 requests 数组');
    assert.ok(result.requests.length >= 2, '应至少包含工具请求与后续确认请求');
    assert.ok(Array.isArray(result.events), 'runTask 应返回 events 数组');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
    assert.ok(call && call.data && call.data.callId, '应记录目标工具的调用事件');
    const messageEvent = result.events.find((event) =>
      event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call.data.callId
    );
    assert.ok(messageEvent, '应按 toolCallId 匹配到工具结果事件');
    const message = messageEvent.data.message;
    assert.notEqual(message.isError, true, '工具调用不应返回协议错误');
    const payload = unwrap(message.content);
    assert.ok(Array.isArray(payload), '解码后的工具结果应为记录数组');
    assert.deepEqual(payload, [records[0]], '真实回合中仅应返回严格早于窗口起点的记录');
    assert.equal(payload.length, 1, '等于或晚于窗口起点的记录不得出现在返回集中');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
