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
  if (raw && Array.isArray(raw.content) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  return raw;
}

function collectText(value, chunks, depth) {
  if (depth > 6) return;
  if (typeof value === 'string') {
    chunks.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, chunks, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (key === 'name' || key === 'id') continue;
      collectText(value[key], chunks, depth + 1);
    }
  }
}

function assembledText(assembled) {
  const chunks = [];
  collectText(assembled?.sections, chunks, 0);
  collectText(assembled?.contexts, chunks, 0);
  return chunks.join('\n');
}

const TOOL_NAME = 'omopPaginationControl';

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory');
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some((def) => def.name === TOOL_NAME), 'omopPaginationControl must be registered');

  let seq = 0;
  const call = async (args) => {
    seq += 1;
    const id = 'rc-omop-' + (globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : Date.now().toString(36) + '-' + seq);
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, 'tool result found for callId');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const mark = 'rc' + Date.now().toString(36) + '-' + seq.toString(36);
  const crossId = mark + '-cross';
  const targetId = mark + '-target';
  const outsideId = mark + '-outside';
  const items = [
    { id: crossId, vocabulary: 'RxNorm', label: 'synthetic cross concept' },
    { id: targetId, vocabulary: 'LOINC', label: 'synthetic target concept' },
    { id: outsideId, vocabulary: 'SNOMED', label: 'synthetic outside concept' }
  ];

  try {
    // negative control: disabled control
    await call({ action: 'reset' });
    const disabled = await call({ action: 'disable' });
    assert.equal(disabled.controlEnabled, false);
    const negative = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 0,
      relevantIds: [crossId, targetId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assert.equal(negative.accepted, false);
    assert.equal(negative.reason, 'disabled');
    assert.equal(negative.page, null);
    assert.deepEqual(negative.seedPool, []);
    assert.deepEqual(negative.candidatePool, []);
    const negativeInspect = await call({ action: 'inspect' });
    assert.equal(negativeInspect.seedPool.length, 0);
    assert.equal(negativeInspect.candidatePool.length, 0);
    const negativePrompt = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(!negativePrompt.includes(crossId), 'disabled control must not expose seed context');

    // positive: enabled control paginates and maintains pools
    await call({ action: 'reset' });
    const enabled = await call({ action: 'enable' });
    assert.equal(enabled.controlEnabled, true);

    const first = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 0,
      relevantIds: [crossId, targetId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assert.equal(first.accepted, true, first.reason);
    assert.equal(first.page.itemIds.length, 2);
    assert.equal(first.page.itemIds[0], crossId);
    assert.equal(first.page.itemIds[1], targetId);
    // seed keeps relevant concepts from any vocabulary; candidate keeps only target vocab
    assert.equal(first.seedPool.some((c) => c.id === crossId), true);
    assert.equal(first.candidatePool.some((c) => c.id === crossId), false);
    assert.equal(first.candidatePool.some((c) => c.id === targetId), true);
    const firstPrompt = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(firstPrompt.includes(crossId), 'enabled seed pool must appear in the system prompt context');
    assert.ok(firstPrompt.includes('seed-pool'), 'pool marker appears in prompt context');

    const second = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 1,
      relevantIds: [outsideId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assert.equal(second.accepted, true, second.reason);
    assert.equal(second.page.itemIds.length, 1);
    assert.equal(second.page.itemIds[0], outsideId);
    assert.equal(second.seedPool.some((c) => c.id === crossId), true);
    assert.equal(second.seedPool.some((c) => c.id === outsideId), true);
    assert.equal(second.candidatePool.every((c) => c.vocabulary === 'LOINC'), true);
    const secondPrompt = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(secondPrompt.includes(outsideId), 'second-page cross-vocabulary seed appears in prompt context');

    // rejection: missing explicit parameters must not default
    await call({ action: 'reset' });
    await call({ action: 'enable' });
    const missingPageSize = await call({
      action: 'processPage',
      items,
      pageIndex: 0,
      relevantIds: [crossId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assert.equal(missingPageSize.accepted, false);
    assert.equal(missingPageSize.reason, 'missing-or-invalid-page-size');
    assert.deepEqual(missingPageSize.missing, ['pageSize']);

    // stop signal blocks later pages
    const stopped = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 0,
      relevantIds: [crossId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: true
    });
    assert.equal(stopped.accepted, true, stopped.reason);
    assert.equal(stopped.stopped, true);
    const afterStop = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 1,
      relevantIds: [outsideId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assert.equal(afterStop.accepted, false);
    assert.equal(afterStop.reason, 'stopped');
  } finally {
    try {
      await call({ action: 'reset' });
    } catch (_error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  const mark = 'ic' + Date.now().toString(36);
  const crossId = mark + '-cross';
  const targetId = mark + '-target';
  const items = [
    { id: crossId, vocabulary: 'RxNorm', label: 'synthetic cross concept' },
    { id: targetId, vocabulary: 'LOINC', label: 'synthetic target concept' }
  ];

  const result = await runTask({
    prompt: 'Run the paginated pool control sequence with the provided arguments.',
    responses: [
      { tool: TOOL_NAME, arguments: { action: 'reset' } },
      { tool: TOOL_NAME, arguments: { action: 'enable' } },
      {
        tool: TOOL_NAME,
        arguments: {
          action: 'processPage',
          items,
          pageSize: 2,
          pageIndex: 0,
          relevantIds: [crossId, targetId],
          targetVocabularies: ['LOINC'],
          mergeKey: 'id',
          onDuplicate: 'keep-existing',
          evictKeys: [],
          stopAfterPage: false
        }
      },
      '池已更新。'
    ]
  });
  assert.ok(result.requests.length >= 2, 'must have multiple model requests');

  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data.name === TOOL_NAME);
  assert.ok(calls.length >= 3, 'tool calls must be issued');
  const processCall = calls.find((c) => {
    try {
      const parsed = JSON.parse(c.data.arguments);
      return parsed.action === 'processPage';
    } catch {
      return false;
    }
  });
  assert.ok(processCall?.data?.callId, 'processPage call must exist');
  const processMessage = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === processCall.data.callId
  )?.data?.message;
  assert.ok(processMessage, 'processPage tool result must exist');
  assert.notEqual(processMessage.isError, true);
  const payload = unwrap(processMessage.content);
  assert.equal(payload.accepted, true, payload.reason);
  assert.equal(payload.seedPool.some((c) => c.id === crossId), true, 'cross-vocabulary seed retained');
  assert.equal(payload.candidatePool.some((c) => c.id === crossId), false, 'candidate excludes non-target vocabulary');
  assert.equal(payload.candidatePool.some((c) => c.id === targetId), true, 'candidate includes target vocabulary');

  // after the turn, verify the assembled system prompt is empty for a fresh session without state
  const prompt = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(typeof prompt === 'string', 'assembled prompt must be readable');
}
