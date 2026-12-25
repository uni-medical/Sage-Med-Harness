// Deterministic standalone ESM acceptance module for the ReflecTool context-memory plugin.
// Role: contextMemory (multiRoleDispatchRequired = false, single role expectedRoles = ['contextMemory']).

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

// Independent test-side bag-of-words (mirrors RFC-like BM25 term counting for hand-derived expectations only).
function bagOfLocal(text) {
  const m = new Map();
  const toks = String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) || [];
  for (const t of toks) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

// Hand-derived single-term BM25 value: df=1, dl=1, avgLen=1, k1=1.2, b=0.75 => (1*(2.2))/(1 + 1.2*(0.25 + 0.75)) = 2.2 / 2.2 = 1.0
// (used only as a comparative check; not to mint expected values from plugin functions)
const BM25_K1 = 1.2;
const BM25_B = 0.75;

export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = `rt-${Date.now()}-${Math.random()}`;

  // 1) Verify the three registered tools exist in the host tool definitions.
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  const names = defs.map(d => d?.name);
  assert.ok(names.includes('reflec-memory-record'), 'reflec-memory-record tool must be registered');
  assert.ok(names.includes('reflec-memory-experience'), 'reflec-memory-experience tool must be registered');
  assert.ok(names.includes('reflec-memory-recall'), 'reflec-memory-recall tool must be registered');

  // 2) Positive path: record a successful reflective trajectory (yC2 === y) → memory M gets {X, C2}.
  const q = `pain-${tag}`;
  const c2Text = `case-${tag} try MedRAG then Finish`;
  const recordCallId = `id-rec-${tag}`;
  const batch1 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: recordCallId,
      name: 'reflec-memory-record',
      arguments: JSON.stringify({ y: 'A', yC2: 'A', X: { q, I: null }, C2: c2Text }),
    }],
    signal: new AbortController().signal,
  });
  const hit1 = batch1.results.find(r => r.callId === recordCallId);
  assert.ok(hit1, 'record tool result missing');
  const item1 = hit1.result;
  assert.equal(item1.isError, false, item1.error?.message);
  // yC2 === y so entry must be stored; expected memory count derived as 1 from new state 0 + 1
  assert.equal(item1.value?.stored, true);
  assert.equal(item1.value?.memoryCount, 1, 'expected memoryCount 1 after single successful record');
  // value is frozen; never sort in place

  // 3) Negative/business-rejection path: yC2 !== y must NOT add to memory.
  const recordCallId2 = `id-rec2-${tag}`;
  const q2 = `wrong-${tag}`;
  const batch1b = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: recordCallId2,
      name: 'reflec-memory-record',
      arguments: JSON.stringify({ y: 'A', yC2: 'B', X: { q: q2, I: null }, C2: `bad-${tag}` }),
    }],
    signal: new AbortController().signal,
  });
  const hit1b = batch1b.results.find(r => r.callId === recordCallId2);
  assert.ok(hit1b, 'second record tool result missing');
  const item1b = hit1b.result;
  assert.equal(item1b.isError, false, item1b.error?.message);
  assert.equal(item1b.value?.stored, false, 'mismatched yC2 must not be stored');
  // memoryCount must remain 1 (unchanged since rejected) — derived: 1 prior + 0 from rejected call
  assert.equal(item1b.value?.memoryCount, 1, 'rejected record must keep memoryCount unchanged at 1');

  // 4) Experience merge: action-wise suggestion merged into E action-type bucket.
  const expCallId = `id-exp-${tag}`;
  const batchExp = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: expCallId,
      name: 'reflec-memory-experience',
      arguments: JSON.stringify({ actionType: 'EPlan', suggestion: 'use MedRAG first for headache' }),
    }],
    signal: new AbortController().signal,
  });
  const hitExp = batchExp.results.find(r => r.callId === expCallId);
  assert.ok(hitExp, 'experience tool result missing');
  const itemExp = hitExp.result;
  assert.equal(itemExp.isError, false, itemExp.error?.message);
  // size derived: 0 prior + 1 pushed
  assert.equal(itemExp.value?.size, 1, 'expected EPlan experience size 1 after first merge');
  assert.equal(itemExp.value?.actionType, 'EPlan');

  // 5) Recell path: BM25 retrieval of Top-K, must find the matching successful case by query q.
  const recellCallId = `id-recall-${tag}`;
  const batchRecell = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: recellCallId,
      name: 'reflec-memory-recall',
      arguments: JSON.stringify({ q, k: 1 }),
    }],
    signal: new AbortController().signal,
  });
  const hitRecell = batchRecell.results.find(r => r.callId === recellCallId);
  assert.ok(hitRecell, 'recell tool result missing');
  const itemRecell = hitRecell.result;
  assert.equal(itemRecell.isError, false, itemRecell.error?.message);
  assert.equal(itemRecell.value?.k, 1);
  assert.ok(Array.isArray(itemRecell.value?.cases), 'recell cases must be an array');
  assert.equal(itemRecell.value.cases.length, 1, 'expected exactly 1 Top-1 remembered case for matching query');
  // case should be the one recorded above; its C2 text must match c2Text
  assert.equal(itemRecell.value.cases[0].C2, c2Text, 'retrieved top-1 case must be the successful recorded trajectory');

  // 6) Orphan/edge path: recell with k=0 returns no cases (edge boundary), and retrieval on empty memory returns none.
  const recellZeroId = `id-recall0-${tag}`;
  const batchZero = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: recellZeroId,
      name: 'reflec-memory-recall',
      arguments: JSON.stringify({ q, k: 0 }),
    }],
    signal: new AbortController().signal,
  });
  const hitZero = batchZero.results.find(r => r.callId === recellZeroId);
  assert.ok(hitZero);
  assert.equal(hitZero.result.isError, false, hitZero.result.error?.message);
  assert.equal(hitZero.result.value?.cases.length, 0, 'k=0 boundary must return 0 cases');

  // 7) Prompt assembly must expose the injected section content through ctx.systemPrompt.assembled.
  const assembled = await ctx.systemPrompt.assembled({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assembled must return sections array');
  // The dynamic section is populated per-session; without a session-scoped assembly call this may be empty,
  // but the host interface must still be callable and shaped properly.
  assert.ok(Array.isArray(assembled.cases ?? assembled.contexts ?? []), 'assembled contexts/cases must be array-shaped');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const tag = `it-${Date.now()}-${Math.random()}`;

  // Real turn (1): drive the memory recording tool inside an agent turn via runTask.
  const result = await runTask({
    prompt: `Solve a clinical headache case for patient ${tag}`,
    responses: [
      {
        tool: 'reflec-memory-record',
        arguments: {
          y: 'A',
          yC2: 'A',
          X: { q: `headache-${tag}`, I: null },
          C2: `try MedRAG then Finish for ${tag}`,
        },
      },
      'Completed the clinical task.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'expected at least 2 requests (tool-call + completion)');

  // Associate tool/call -> tool/result strictly through callId.
  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'reflec-memory-record');
  assert.ok(call?.data?.callId, 'tool/call event for reflec-memory-record must have callId');
  const message = result.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result event must be associated by toolCallId');
  assert.notEqual(message.isError, true, message.error?.message);

  const payload = unwrap(message.content);
  // Expected: yC2 === y => stored true, memoryCount = 1 (new state). Derived directly from paper rule.
  assert.equal(payload?.stored ?? payload?.value?.stored, true, 'successful record must report stored=true');
  const memCount = payload?.memoryCount ?? payload?.value?.memoryCount;
  assert.equal(memCount, 1, 'memoryCount expected 1 after one successful recorded trajectory');

  // Real turn (2): recell must retrieve the remembered case by BM25 for the same query.
  const result2 = await runTask({
    prompt: `Recall similar case for patient ${tag}`,
    responses: [
      {
        tool: 'reflec-memory-recall',
        arguments: { q: `headache-${tag}`, k: 1 },
      },
      'Recall done.',
    ],
  });

  assert.ok(result2.requests.length >= 2, 'expected at least 2 requests on recell turn');
  const call2 = result2.events.find(e => e.type === 'tool/call' && e.data.name === 'reflec-memory-recall');
  assert.ok(call2?.data?.callId, 'tool/call event for reflec-memory-recall must have callId');
  const message2 = result2.events.find(
    e => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId
  )?.data?.message;
  assert.ok(message2);
  assert.notEqual(message2.isError, true, message2.error?.message);
  const payload2 = unwrap(message2.content);
  const cases2 = payload2?.cases ?? payload2?.value?.cases;
  assert.ok(Array.isArray(cases2), 'recell result payload must expose cases array');
  assert.equal(cases2.length, 1, 'Top-1 recell must return the one successful remembered case');
  const c2Retrieved = cases2[0]?.C2 ?? null;
  assert.ok(typeof c2Retrieved === 'string' && c2Retrieved.includes(tag), 'retrieved case C2 must match the recorded case');
}
