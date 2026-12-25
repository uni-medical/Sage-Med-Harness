function parseMaybeJson(raw, label) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return raw;
  const t = raw.trim();
  if (!t) return raw;
  try { return JSON.parse(t); } catch { return raw; }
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

function assembledText(assembled) {
  const parts = [];
  for (const c of (assembled?.contexts || [])) {
    if (typeof c?.text === 'string') parts.push(c.text);
  }
  for (const s of (assembled?.sections || [])) {
    if (typeof s?.text === 'string') parts.push(s.text);
    else if (typeof s === 'string') parts.push(s);
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const definitions = await ctx.tools.definitions();
    const names = (definitions || []).map((d) => d?.name);
    assert.ok(names.includes('scchat-ctxmem-save-context'), 'save-context tool must be registered: ' + names.join(','));
    assert.ok(names.includes('scchat-ctxmem-record-stats'), 'record-stats tool must be registered');

    const sid = 'rc-' + Math.random().toString(36);
    const created = await ctx.agents.create({ sessionId: sid });
    try {
      const before = await ctx.systemPrompt.assemble({});
      const beforeText = assembledText(before);
      // empty host: no saved context should be injected yet for a fresh unique token
      const bg = `unique background ${sid}`;
      const hyp = `unique hypothesis ${sid}`;
      assert.ok(!beforeText.includes(bg), 'fresh session prompt must not contain unsaved background');

      // positive path 1: save research context
      const callId1 = `${sid}-save-1`;
      const batch1 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId1,
          name: 'scchat-ctxmem-save-context',
          arguments: JSON.stringify({
            background: bg,
            hypothyses: hyp,
            experimantalDesign: 'paired before/after design',
            studyId: `study-${sid}`,
          }),
        }],
        signal: new AbortController().signal,
        agent: created.agent,
      });
      const hit1 = batch1.results.find((r) => r.callId === callId1);
      assert.ok(hit1, 'save-context tool result missing');
      const item1 = hit1.result;
      assert.equal(item1.isError, false, item1.error?.message);
      assert.equal(item1.value.saved, true);
      assert.equal(item1.value.contex.background, bg);
      assert.equal(item1.value.contex.hypothyses, hyp);

      // positive path 2: record function-call statistics
      const callId2 = `${sid}-stats-1`;
      const batch2 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId2,
          name: 'scchat-ctxmem-record-stats',
          arguments: JSON.stringify({
            functionName: 'deg_analysis',
            statistics: { padj: 0.01, log2fc: 2.3 },
            note: `tumor vs control ${sid}`,
          }),
        }],
        signal: new AbortController().signal,
        agent: created.agent,
      });
      const hit2 = batch2.results.find((r) => r.callId === callId2);
      assert.ok(hit2, 'record-stats tool result missing');
      const item2 = hit2.result;
      assert.equal(item2.isError, false, item2.error?.message);
      assert.equal(item2.value.recorded, true);
      assert.equal(item2.value.count, 1);

      // assembly must reflect both saved context and statistics
      const after = await ctx.systemPrompt.assemble({});
      const afterText = assembledText(after);
      assert.ok(afterText.includes(bg), 'assembled prompt must include saved background');
      assert.ok(afterText.includes(hyp), 'assembled prompt must include saved hypothesis');
      assert.ok(afterText.includes('deg_analysis'), 'assembled prompt must include recorded function name');
      assert.ok(afterText.includes('log2fc'), 'assembled prompt must include recorded statistic key');
      assert.ok(afterText.includes('2.3'), 'assembled prompt must include recorded statistic value');

      // boundary/rejection path 1: record-stats missing functionName -> business rejection, not schema error
      const callId3 = `${sid}-stats-bad`;
      const batch3 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId3,
          name: 'scchat-ctxmem-record-stats',
          arguments: JSON.stringify({ statistics: { mean: 1 } }),
        }],
        signal: new AbortController().signal,
        agent: created.agent,
      });
      const hit3 = batch3.results.find((r) => r.callId === callId3);
      assert.ok(hit3, 'invalid record-stats result missing');
      const item3 = hit3.result;
      assert.equal(item3.isError, false, item3.error?.message);
      assert.equal(item3.value.recorded, false);
      assert.ok(typeof item3.value.reason === 'string' && item3.value.reason.length > 0, 'rejection must carry a reason');

      // boundary/rejection path 2: save-context with non-JSON text -> business rejection
      const callId4 = `${sid}-save-bad`;
      const batch4 = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId4,
          name: 'scchat-ctxmem-save-context',
          arguments: JSON.stringify({ contex: 'not-json' }),
        }],
        signal: new AbortController().signal,
        agent: created.agent,
      });
      const hit4 = batch4.results.find((r) => r.callId === callId4);
      assert.ok(hit4, 'invalid save-context result missing');
      const item4 = hit4.result;
      assert.equal(item4.isError, false, item4.error?.message);
      assert.equal(item4.value.saved, false);
      assert.ok(typeof item4.value.reason === 'string' && item4.value.reason.length > 0, 'rejection must carry a reason');

      // rejected input must not pollute saved context nor statistics
      const post = await ctx.systemPrompt.assemble({});
      const postText = assembledText(post);
      assert.ok(!postText.includes('not-json'), 'rejected context text must not be injected');
      assert.ok(postText.includes(bg), 'previously saved context must remain after rejected write');
      assert.ok(postText.includes('deg_analysis'), 'previously recorded stats must remain after rejected write');
    } finally {
      try { await created.release(); } catch {}
    }
    return;
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const sid = 'ic-' + Math.random().toString(36);
    const bg = `integration background ${sid}`;
    const hyp = `integration hypothesis ${sid}`;

    const created = await ctx.agents.create({ sessionId: sid });
    // pass the session agent to runTask so the tool writes to the same session id
    const result = await runTask({
      prompt: `record study context and a statistics entry for ${sid}, then confirm completion.`,
      responses: [
        {
          tool: 'scchat-ctxmem-save-context',
          arguments: { background: bg, hypothyses: hyp, experimantalDesign: 'crossover design' },
        },
        {
          tool: 'scchat-ctxmem-record-stats',
          arguments: { functionName: 'cell_ratio', statistics: { tcf: 0.34, tcr: 0.12 } },
        },
        'context and statistics saved.',
      ],
      agent: created.agent,
    });

    try {
      assert.ok(result.requests.length >= 2, 'expected at least two LLM requests');

      for (const expectedTool of ['scchat-ctxmem-save-context', 'scchat-ctxmem-record-stats']) {
        const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === expectedTool);
        assert.ok(call?.data?.callId, 'missing tool/call event for ' + expectedTool);
        const message = result.events.find(
          (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
        )?.data?.message;
        assert.ok(message, 'missing tool/result for ' + expectedTool);
        assert.notEqual(message.isError, true, 'tool call failed: ' + expectedTool);
        const payload = unwrap(message.content);
        if (expectedTool === 'scchat-ctxmem-save-context') {
          assert.equal(payload.saved, true);
        } else {
          assert.equal(payload.recorded, true);
        }
      }

      // the later request in the same turn must have the injected dynamic section
      const lastMessages = result.requests[result.requests.length - 1].messages || [];
      const msgText = lastMessages.map((m) => {
        if (typeof m?.content === 'string') return m.content;
        if (Array.isArray(m?.content)) return m.content.map((c) => c?.text || '').join('\n');
        return '';
      }).join('\n');
      assert.ok(msgText.includes(bg), 'later request must inject saved background');
      assert.ok(msgText.includes(hyp), 'later request must inject saved hypothesis');
      assert.ok(msgText.includes('cell_ratio'), 'later request must inject recorded function name');
      assert.ok(msgText.includes('0.34'), 'later request must inject recorded statistic');
    } finally {
      try { await created.release(); } catch {}
    }
    return;
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
