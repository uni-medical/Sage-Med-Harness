export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const sid = 'stam-rt-' + Math.random().toString(36).slice(2, 10);

    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
    const have = new Set(defs.map(d => d?.name));
    for (const n of ['stam_memory_ingest', 'stam_memory_query', 'stam_memory_state']) {
      assert.ok(have.has(n), 'registered tool missing: ' + n);
    }

    async function callOne(name, args) {
      const callId = 'c-' + name + '-' + Math.random().toString(36).slice(2, 8);
      const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }], signal: new AbortController().signal });
      const hit = batch.results.find(r => r.callId === callId);
      assert.ok(hit, 'no result for ' + name);
      return hit.result;
    }

    // normal path 1: ingest an initial dose assertion
    let r = await callOne('stam_memory_ingest', { sessionId: sid, entry: 'insulin dose 10 units daily' });
    assert.equal(r.isError, false, r.error?.message);
    assert.equal(r.value.created.length, 1);
    assert.equal(r.value.transitions.length, 0);

    // normal path 2: ingest a superseding assertion; paper rule: prior ACTIVE memory becomes HISTORY with a reason and a link to the newer memory
    let r2 = await callOne('stam_memory_ingest', { sessionId: sid, entry: 'insulin dose increased to 20 units daily' });
    assert.equal(r2.isError, false, r2.error?.message);
    assert.equal(r2.value.transitions.length, 1);
    assert.equal(r2.value.transitions[0].reason.length > 0, true);

    // normal path 3: query -> store gate omits history for a current-state question
    let q = await callOne('stam_memory_query', { sessionId: sid, query: 'current insfulin dose' });
    assert.equal(q.isError, false, q.error?.message);
    assert.equal(q.value.gate.includeHistory, false);
    assert.equal(q.value.active.length, 1);
    assert.equal(q.value.history.length, 0);

    // normal path 4: state readback
    let st = await callOne('stam_memory_state', { sessionId: sid });
    assert.equal(st.isError, false, st.error?.message);
    assert.equal(st.value.active.length, 1);
    assert.equal(st.value.history.length, 1);
    assert.equal(st.value.history[0].replacedBy, r2.value.created[0].id);

    // boundary: empty query still yields a record; empty session state has no growth
    let q2 = await callOne('stam_memory_query', { sessionId: sid, query: '' });
    assert.equal(q2.isError, false, q2.error?.message);

    // refusal path 1: missing sessionId violates the tool schema
    let bad = await callOne('stam_memory_ingest', { sessionId: sid });
    assert.equal(bad.isError, true, 'missing entry should be rejected by schema');

    // refusal path 2: non-string entry violates the tool schema
    let bad2 = await callOne('stam_memory_ingest', { sessionId: sid, entry: 42 });
    assert.equal(bad2.isError, true, 'non-string entry should be rejected');

    // boundary: unrelated assertion must not archive anything
    let r3 = await callOne('stam_memory_ingest', { sessionId: sid, entry: 'sunny weather today' });
    assert.equal(r3.isError, false, r3.error?.message);
    assert.equal(r3.value.transitions.length, 0);

    // session isolation: a fresh session has no active/history entries
    const sid2 = sid + '-iso';
    let st2 = await callOne('stam_memory_state', { sessionId: sid2 });
    assert.equal(st2.isError, false, st2.error?.message);
    assert.equal(st2.value.active.length, 0);
    assert.equal(st2.value.history.length, 0);

    // released via session-scoped tools only; no agent created
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const sid = 'stam-it-' + Math.random().toString(36).slice(2, 10);
    const result = await runTask({
      prompt: 'Process the clinical entries and answer the current-state question.',
      responses: [
        { tool: 'stam_memory_ingest', arguments: { sessionId: sid, entry: 'insulin dose 10 units daily' } },
        { tool: 'stam_memory_ingest', arguments: { sessionId: sid, entry: 'insulin dose increased to 20 units daily' } },
        { tool: 'stam_memory_query', arguments: { sessionId: sid, query: 'current insfulin dose' } },
        'done'
      ]
    });
    assert.ok(result.requests.length >= 2, 'expected multi-step turn');
    const calls = result.events.filter(e => e.type === 'tool/call');
    assert.ok(calls.length >= 3, 'expected three tool calls');

    for (const ev of result.events.filter(e => e.type === 'tool/result')) {
      const msg = ev.data.message;
      assert.ok(msg, 'tool/result without message');
      assert.notEqual(msg.isError, true, msg.error?.message);
    }

    // second ingest must have archived the earlier dose (paper: superseded ACTIVE -> HISTORY)
    const ingestRes = result.events.filter(e => e.type === 'tool/result' && e.data.message?.toolCallId === calls[1].data.callId);
    assert.equal(ingestRes.length, 1);
    const payload = unwrap(ingestRes[0].data.message.content);
    assert.ok(payload && Array.isArray(payload.transitions), 'ingest payload missing transitions');
    assert.equal(payload.transitions.length, 1);

    // query returns gate decision for current-state question
    const qRes = result.events.filter(e => e.type === 'tool/result' && e.data.message?.toolCallId === calls[2].data.callId);
    assert.equal(qRes.length, 1);
    const qPayload = unwrap(qRes[0].data.message.content);
    assert.ok(qPayload && qPayload.gate, 'query payload missing gate');
    assert.equal(qPayload.gate.includeHistory, false);
    assert.equal(qPayload.active.length, 1);

    // dynamically assembled system prompt contains the updated current-state evidence
    const assembled = await ctx.systemPrompt.assemble({ currentSession: { id: sid }, session: { id: sid } });
    const sec = (assembled?.sections ?? []).find(s => (s.name ?? '').includes('stam-context-memory-evidence'));
    assert.ok(sec, 'stam evidence section missing from assembled system prompt');
    const txt = typeof sec.text === 'string' ? sec.text : JSON.stringify(sec.text);
    assert.ok(txt.includes('20 units'), 'updated dose not injected into prompt');
    assert.ok(!txt.includes('insulin dose 10 units daily'), 'superseded dose must not be served as current-state evidence');
  } else {
    assert.fail('unexpected role: ' + role);
  }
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
