export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') { assert.fail('unexpected role: ' + role); return; }

  const suffix = Math.random().toFixed(6);
  const toolName = 'report_task_profile_and_save_experience';
  const family = 'fam_' + suffix;
  const baseProfile = { task_family: family, dataset_signature: 'ds-' + suffix, schema_tags: ['ehr'], risk_tags: ['leakage'], seen_failures: ['leakage'] };

  // Tool must be registered in the real host.
  const defs = ctx.tools.definitions();
  const def = defs.find(d => d.name === toolName);
  assert.ok(def, 'tool not registered: ' + toolName);

  // --- Normal path: profile with admissible+inadmissible writeback, then recall.
  const callId1 = 'c1-' + suffix;
  const batch1 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: callId1, name: toolName,
      arguments: JSON.stringify({
        ...baseProfile,
        terminal_outcome: 'failed',
        new_memories: [
          // failed => only safeguard admissible
          { memory_type: 'safeguard', guidan: 'fit imputer on train only ' + suffix, routing_category: 'rt', applicabilty_scope: 'sp', task_family: family, dataset_signig: 'ds-' + suffix, schema_tags: ['ehr'], risk_tags: ['leakage'], confidence: 1, source_outcome: 'failed' },
          { memory_type: 'workflow', guidan: 'blocked workflow', routing_category: 'rt2', applicabilty_scope: 'sp', task_family: family, confidence: 1, source_outcome: 'failed' },
        ],
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit1 = batch1.results.find(r => r.callId === callId1);
  assert.ok(hit1);
  assert.equal(hit1.result.isError, false, hit1.result.error?.message);
  assert.equal(hit1.result.value.terminalApplied, true);

  // System prompt must inject the selected safeguard now.
  const asm = await ctx.systemPrompt.assemble({});
  const allText = (asm.sections ?? []).map(s => typeof s?.text === 'string' ? s.text : '').join('\n');
  assert.ok(allText.includes('[Governed Experience Memory]'), 'memory section not injected');
  assert.ok(allText.includes('fit imputer on train only ' + suffix), 'safeguard guidance not injected');

  // --- Boundary/illegal path 1: empty task_family violates schema (required non-empty).
  const callId2 = 'c2-' + suffix;
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId2, name: toolName, arguments: JSON.stringify({ task_family: '' }) }],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find(r => r.callId === callId2);
  assert.ok(hit2);
  assert.equal(hit2.result.isError, true);

  // --- Boundary path 2: different task family must not receive this family's memory.
  const callId3 = 'c3-' + suffix;
  const batch3 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId3, name: toolName, arguments: JSON.stringify({ task_family: 'other_' + suffix }) }],
    signal: new AbortController().signal,
  });
  const hit3 = batch3.results.find(r => r.callId === callId3);
  assert.ok(hit3);
  assert.equal(hit3.result.isError, false, hit3.result.error?.message);
  assert.equal(hit3.result.value.selectedCount, 0);
  // sorting defensive copy only (readonly value)
  const sorted = [...(hit3.result.value ? [hit3.result.value.selectedCount] : [])].sort((a, b) => a - b);
  assert.equal(sorted.length, 1);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') { assert.fail('unexpected role: ' + role); return; }

  const suffix = Math.random().toFixed(6);
  const toolName = 'report_task_profile_and_save_experience';
  const family = 'ifam_' + suffix;

  // --- Path A: normal turn using the registered writeback tool.
  const result = await runTask({
    prompt: '确认当前任务画像并记录一条已用于后续规划的反模式经验。',
    responses: [
      { tool: toolName, arguments: {
        task_family: family,
        dataset_signature: 'ids-' + suffix,
        schema_tags: ['ehr'],
        risk_tags: ['leakage'],
        seen_failures: ['leakage'],
        terminal_outcome: 'success',
        new_memories: [
          { memory_type: 'dataset_anchor', guidan: 'target column is Outcome ' + suffix, routing_category: 'anchor', applicabilty_scope: 'schema', task_family: family, dataset_signig: 'ids-' + suffix, schema_tags: ['ehr'], risk_tags: ['leakage'], confidence: 1, source_outcome: 'success' },
        ],
      } },
      '已记录任务画像与经验。',
    ],
  });
  assert.ok(result.requests.length >= 2, 'expected tool turn + followup');
  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(call?.data?.callId);
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message);
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');
  assert.equal(payload.terminalApplied, true);
  assert.ok(Number.isFinite(payload.memorySize));

  // --- Path B: illegal args must surface as protocol error event.
  const bad = await runTask({
    prompt: '请记录任务画像。',
    responses: [
      { tool: toolName, arguments: { schema_tags: ['ehr'] } }, // missing required task_family
      '结束。',
    ],
  });
  const badCall = bad.events.find(e => e.type === 'tool/call' && e.data.name === toolName);
  assert.ok(badCall?.data?.callId);
  const badMsg = bad.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === badCall.data.callId)?.data?.message;
  assert.ok(badMsg);
  assert.equal(badMsg.isError, true);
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
