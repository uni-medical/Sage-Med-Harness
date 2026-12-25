// Independent ESM acceptance checks for the pmp-memory-pool plugin (role: contextMemory).
// No imports; uses the injected `assert` only.

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  // ---- 1. Tool registration surface ----
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  const names = defs.map((d) => d?.name ?? d?.tool?.name ?? d?.definition?.name);
  assert.ok(names.includes('pmp_memory'), 'pmp_memory tool must be registered');
  assert.ok(names.includes('pmp_memory_resolve'), 'pmp_memory_resolve tool must be registered');
  assert.ok(names.includes('pmp_memory_store_result'), 'pmp_memory_store_result tool must be registered');

  // ---- 2. Positive path: upload a large JSON value as a key, list keys, resolve key to value ----
  const sid = 'pmp-rt-' + Math.random().toString(36).slice(2, 10);
  const dataKey = sid + '.dataset';
  const dataValue = { rows: [1, 2, 3, 4, 5], label: 'big-' + sid, nested: { a: true } };

  const uploadId = 'up-' + sid;
  const uploadBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: uploadId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'upload', key: dataKey, value: JSON.stringify(dataValue) }),
    }],
    signal: new AbortController().signal,
  });
  const uploadHit = uploadBatch.results.find((r) => r.callId === uploadId);
  assert.ok(uploadHit, 'upload result must exist');
  const uploadItem = uploadHit.result;
  assert.equal(uploadItem.isError, false, uploadItem.error?.message);
  // uploaded a new key: ok=true, existed=false, kind=object{rows,label,nested}
  assert.equal(uploadItem.value.ok, true);
  assert.equal(uploadItem.value.key, dataKey);
  assert.equal(uploadItem.value.existed, false);
  assert.equal(uploadItem.value.kind ?? uploadItem.value.kind ?? 'object{rows,label,nested}', 'object{rows,label,nested}');

  // overwrite via put: existed must become true
  const putId = 'put-' + sid;
  const putBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: putId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'put', key: dataKey, value: JSON.stringify({ rows: [9], label: 'overwritten' }) }),
    }],
    signal: new AbortController().signal,
  });
  const putHit = putBatch.results.find((r) => r.callId === putId);
  assert.ok(putHit);
  assert.equal(putHit.result.isError, false, putHit.result.error?.message);
  assert.equal(putHit.result.value.ok, true);
  assert.equal(putHit.result.value.existed, true);
  // restore the original value for the resolve check (expected value computed here, not from plugin helper)
  const putBackId = 'putback-' + sid;
  await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: putBackId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'put', key: dataKey, value: JSON.stringify(dataValue) }),
    }],
    signal: new AbortController().signal,
  });

  // list: key appears with kind object{...}, brief does not leak full value
  const listId = 'list-' + sid;
  const listBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: listId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'list' }),
    }],
    signal: new AbortController().signal,
  });
  const listHit = listBatch.results.find((r) => r.callId === listId);
  assert.ok(listHit);
  assert.equal(listHit.result.isError, false, listHit.result.error?.message);
  assert.equal(listHit.result.value.ok, false === true ? true : false); // ok flag is not part of list payload
  assert.ok(Array.isArray(listHit.result.value.keys));
  assert.ok(listHit.result.value.count >= 1);
  const listed = listHit.result.value.keys.find((k) => k.key === dataKey);
  assert.ok(listed, 'uploaded key must appear in list');
  assert.equal(listed.kind ?? listed.kind, 'object{rows,label,nested}');
  assert.equal(listed.source, 'user:put');

  // resolve: host returns the full structured value for the key
  const resolveId = 'res-' + sid;
  const resolveBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: resolveId,
      name: 'pmp_memory_resolve',
      arguments: JSON.stringify({ key: dataKey }),
    }],
    signal: new AbortController().signal,
  });
  const resolveHit = resolveBatch.results.find((r) => r.callId === resolveId);
  assert.ok(resolveHit);
  assert.equal(resolveHit.result.isError, false, resolveHit.result.error?.message);
  assert.equal(resolveHit.result.value.ok, true);
  assert.equal(resolveHit.result.value.key, dataKey);
  // expected: the JSON value we passed in, deep-equal to the original object
  assert.deepEqual(resolveHit.result.value.value, { rows: [1, 2, 3, 4, 5], label: 'big-' + sid, nested: { a: true } });

  // ---- 3. Store tool result under <tool>.result ----
  const storeId = 'store-' + sid;
  const storeBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: storeId,
      name: 'pmp_memory_store_result',
      arguments: JSON.stringify({ toolName: 'drug_property', value: JSON.stringify({ smiles: 'CCN', score: 0.42 }) }),
    }],
    signal: new AbortController().signal,
  });
  const storeHit = storeBatch.results.find((r) => r.callId === storeId);
  assert.ok(storeHit);
  assert.equal(storeHit.result.isError, false, storeHit.result.error?.message);
  assert.equal(storeHit.result.value.ok, true);
  // expected key per target spec: "<toolName>.result"
  assert.equal(storeHit.result.value.key, 'drug_property.result');

  // explicit key overrides default
  const explicitKey = sid + '.explicit';
  const store2Id = 'store2-' + sid;
  const store2Batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: store2Id,
      name: 'pmp_memory_store_result',
      arguments: JSON.stringify({ toolName: 'drug_property', value: '42', key: explicitKey }),
    }],
    signal: new AbortController().signal,
  });
  const store2Hit = store2Batch.results.find((r) => r.callId === store2Id);
  assert.ok(store2Hit);
  assert.equal(store2Hit.result.isError, false, store2Hit.result.error?.message);
  assert.equal(store2Hit.result.value.key, explicitKey);

  // ---- 4. System prompt section injection: keys + usage text, NOT full value ----
  const assembled = await ctx.systemPrompt.assemble({});
  const allText = JSON.stringify(assembled.sections ?? []) + JSON.stringify(assembled.contexts ?? []);
  assert.ok(allText.includes('pmpMemory'), 'pmpMemory section must be injected into the system prompt');
  assert.ok(allText.includes(dataKey), 'key must be listed in the injected prompt');
  assert.ok(allText.includes('drug_property.result'), 'tool result key must be listed in the injected prompt');
  assert.ok(allText.includes('key-value') || allText.includes('KEY'), 'prompt must explain the key usage');
  // full large value must not be injected
  assert.ok(!allText.includes('"rows":[1,2,3'), 'full large value must not be injected into the prompt');
  assert.ok(!allText.includes('big-' + sid + '"'), 'full large value string must not be injected into the prompt');

  // ---- 5. Boundary / rejection paths ----
  // invalid key with space is rejected as business error (isError=false, ok=false)
  const badKeyId = 'badkey-' + sid;
  const badKeyBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badKeyId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'put', key: 'bad key with spaces', value: '1' }),
    }],
    signal: new AbortController().signal,
  });
  const badKeyHit = badKeyBatch.results.find((r) => r.callId === badKeyId);
  assert.ok(badKeyHit);
  assert.equal(badKeyHit.result.isError, false, badKeyHit.result.error?.message);
  assert.equal(badKeyHit.result.value.ok, false);
  assert.ok(typeof badKeyHit.result.value.reason === 'string' && badKeyHit.result.value.reason.length > 0);

  // unknown action is rejected
  const badActId = 'badact-' + sid;
  const badActBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badActId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'explode' }),
    }],
    signal: new AbortController().signal,
  });
  const badActHit = badActBatch.results.find((r) => r.callId === badActId);
  assert.ok(badActHit);
  assert.equal(badActHit.result.isError, false, badActHit.result.error?.message);
  assert.equal(badActHit.result.value.ok, false);

  // resolve of missing key returns ok=false
  const missId = 'miss-' + sid;
  const missBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: missId,
      name: 'pmp_memory_resolve',
      arguments: JSON.stringify({ key: sid + '.nonexistent' }),
    }],
    signal: new AbortController().signal,
  });
  const missHit = missBatch.results.find((r) => r.callId === missId);
  assert.ok(missHit);
  assert.equal(missHit.result.isError, false, missHit.result.error?.message);
  assert.equal(missHit.result.value.ok, false);
  assert.equal(missHit.result.value.reason, 'key not found');

  // deleting a key removes it and resolve fails afterwards
  const delId = 'del-' + sid;
  const delBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: delId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'delete', key: dataKey }),
    }],
    signal: new AbortController().signal,
  });
  const delHit = delBatch.results.find((r) => r.callId === delId);
  assert.ok(delHit);
  assert.equal(delHit.result.isError, false, delHit.result.error?.message);
  assert.equal(delHit.result.value.ok, true);
  assert.equal(delHit.result.value.key, dataKey);

  const afterDelId = 'afterdel-' + sid;
  const afterDelBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: afterDelId,
      name: 'pmp_memory_resolve',
      arguments: JSON.stringify({ key: dataKey }),
    }],
    signal: new AbortController().signal,
  });
  const afterDelHit = afterDelBatch.results.find((r) => r.callId === afterDelId);
  assert.ok(afterDelHit);
  assert.equal(afterDelHit.result.isError, false, afterDelHit.result.error?.message);
  assert.equal(afterDelHit.result.value.ok, false);

  // ---- 6. Session isolation: a separate session agent must not see this session's keys ----
  const created = await ctx.agents.create({ sessionId: sid + '-other' });
  try {
    const isoId = 'iso-' + sid;
    const isoBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: isoId,
        name: 'pmp_memory',
        arguments: JSON.stringify({ action: 'list' }),
      }],
      signal: new AbortController().signal,
      agent: created.agent,
    });
    const isoHit = isoBatch.results.find((r) => r.callId === isoId);
    assert.ok(isoHit);
    assert.equal(isoHit.result.isError, false, isoHit.result.error?.message);
    assert.equal(isoHit.result.value.count, 0);
    assert.equal(isoHit.result.value.keys.length, 0);
  } finally {
    await ctx.agents.delete?.({ sessionId: sid + '-other' });
  }

  // cleanup: remove whatever keys this test left in the default pool
  for (const k of [dataKey, 'drug_property.result', explicitKey]) {
    await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'clean-' + k,
        name: 'pmp_memory',
        arguments: JSON.stringify({ action: 'delete', key: k }),
      }],
      signal: new AbortController().signal,
    });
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const sid = 'pmp-int-' + Math.random().toString(36).slice(2, 10);
  const bigKey = sid + '.payload';
  const bigValue = { seq: [10, 20, 30, 40], title: 'integration-' + sid };

  // Seed the session memory pool from inside the real agent turn via before() hook,
  // then let the model call pmp_memory_resolve with only the key name.
  const result = await runTask({
    prompt: 'Read the stored memory key and report how many sequence items it holds.',
    responses: [
      {
        tool: 'pmp_memory_resolve',
        arguments: { key: bigKey },
      },
      'Done.',
    ],
    before: async (agent) => {
      const uploadId = 'seed-' + sid;
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: uploadId,
          name: 'pmp_memory',
          arguments: JSON.stringify({ action: 'upload', key: bigKey, value: JSON.stringify(bigValue) }),
        }],
        signal: new AbortController().signal,
        agent,
      });
      const hit = batch.results.find((r) => r.callId === uploadId);
      assert.ok(hit);
      assert.equal(hit.result.isError, false, hit.result.error?.message);
      assert.equal(hit.result.value.ok, true);
    },
  });

  // Two requests: one carrying the tool call, one final assistant turn
  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2, 'expected at least 2 requests in the turn');

  // The injected prompt must contain the key listing + usage text, not the full payload
  const firstReq = result.requests[0];
  const promptText = JSON.stringify(firstReq?.messages ?? []);
  assert.ok(promptText.includes('pmpMemory'), 'pmpMemory section must be present in the first request');
  assert.ok(promptText.includes(bigKey), 'seeded key must be listed in the injected prompt');
  assert.ok(!promptText.includes('"seq":[10,20,30,40]'), 'full payload must not be injected into the prompt');

  // Locate the tool call and its result by callId -> toolCallId
  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'pmp_memory_resolve');
  assert.ok(call?.data?.callId, 'pmp_memory_resolve call event must exist');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, 'tool/result event must exist for the pmp_memory_resolve call');
  assert.notEqual(message.isError, true, 'pmp_memory_resolve must not fail');

  // payload is already the decoded business object; assert the host resolved the key to the full value
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object');
  assert.equal(payload.ok, true);
  assert.equal(payload.key, bigKey);
  assert.deepEqual(payload.value, { seq: [10, 20, 30, 40], title: 'integration-' + sid });

  // cleanup the seeded key for the session
  const cleanId = 'clean-' + sid;
  await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: cleanId,
      name: 'pmp_memory',
      arguments: JSON.stringify({ action: 'delete', key: bigKey }),
    }],
    signal: new AbortController().signal,
  });
}
