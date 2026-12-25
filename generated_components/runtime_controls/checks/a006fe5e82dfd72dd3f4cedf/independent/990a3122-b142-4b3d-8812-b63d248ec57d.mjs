export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const nonce = globalThis.crypto.randomUUID();
  const definitions = ctx.tools.definitions();
  const curateDef = definitions.find((d) => d.name === 'exemplar_memory_curate');
  const retrieveDef = definitions.find((d) => d.name === 'exemplar_memory_retrieve');
  assert.ok(curateDef, 'exemplar_memory_curate tool must be registered');
  assert.ok(retrieveDef, 'exemplar_memory_retrieve tool must be registered');

  async function callTool(name, input) {
    const callId = 'cmd-' + nonce + '-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing result for ' + name);
    const item = hit.result;
    return item;
  }

  const okInput = {
    taskType: 'rt-task-' + nonce,
    specialization: 'rt-spec-' + nonce,
    query: 'rt-query-' + nonce,
    patientContext: 'synthetic-hpat-' + nonce,
    metadata: { source: 'runtimeCheck', id: nonce },
    finalReport: 'synthetic final report ' + nonce,
    highQuality: true,
    systemError: false,
    cue: 'cue-' + nonce,
    tags: { negation: true, laterality: false }
  };

  // Baseline assembled prompt before any curation/retrieval
  const before = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(before);
  assert.ok(!beforeText.includes('cue-' + nonce), 'baseline prompt should not contain new cue');

  // 1. Invalid input: non-boolean highQuality -> protocol schema error or business rejection
  const invalidItem = await callTool('exemplar_memory_curate', { ...okInput, highQuality: 'yes' });
  assert.equal(invalidItem.isError, true, 'schema invalid highQuality should be rejected');

  // 2. Curate positive (highQuality=true, systemError=false)
  const curateItem = await callTool('exemplar_memory_curate', okInput);
  assert.equal(curateItem.isError, false, curateItem.error && curateItem.error.message);
  const curateVal = curateItem.value;
  // M' = M ∪ {(t,s,c_new,r̂,tags_new)}: new item added with cue and tags
  assert.equal(curateVal.curated, true);
  assert.equal(curateVal.added, true);
  assert.equal(curateVal.memorySize, 1);
  assert.equal(curateVal.item.taskType, okInput.taskType);
  assert.equal(curateVal.item.specialization, okInput.specialization);
  assert.equal(curateVal.item.cue, okInput.cue);
  assert.equal(curateVal.item.report, okInput.finalReport);
  assert.deepEqual(curateVal.item.tags, { negation: true, laterality: false });

  // 3. Retrieve TopK(c,t,s) for a later case
  const retrieveItem = await callTool('exemplar_memory_retrieve', {
    taskType: okInput.taskType,
    specialization: okInput.specialization,
    cue: 'later-cue-' + nonce,
    topK: 1,
    scores: [0.9]
  });
  assert.equal(retrieveItem.isError, false, retrieveItem.error && retrieveItem.error.message);
  const retrieveVal = retrieveItem.value;
  assert.equal(retrieveVal.ok, true);
  assert.equal(retrieveVal.selected.length, 1);
  assert.equal(retrieveVal.selected[0].cue, okInput.cue);
  assert.equal(retrieveVal.selected[0].report, okInput.finalReport);

  // 4. Assembled system prompt now reflects the selected exemplar
  const after = await ctx.systemPrompt.assemble({});
  const afterText = JSON.stringify(after);
  assert.ok(afterText.includes('cue-' + nonce), 'selected exemplar cue must appear in assembled systemPrompt');
  assert.ok(afterText.includes('synthetic final report ' + nonce), 'selected exemplar report must appear in assembled systemPrompt');

  // 5. Negative: highQuality=false must not add to M (separate task/spec scope)
  const negInput = {
    taskType: 'rt-negative-task-' + nonce,
    specialization: 'rt-negative-spec-' + nonce,
    query: 'rt-neg-query-' + nonce,
    patientContext: 'synthetic-neg-hpat',
    metadata: { source: 'runtimeCheck-neg' },
    finalReport: 'synthetic negative report ' + nonce,
    highQuality: false,
    systemError: false,
    cue: 'neg-cue-' + nonce,
    tags: ['negation']
  };
  const negItem = await callTool('exemplar_memory_curate', negInput);
  assert.equal(negItem.isError, false, negItem.error && negItem.error.message);
  const negVal = negItem.value;
  assert.equal(negVal.curated, false);
  assert.equal(negVal.added, false);
  assert.equal(negVal.reason, 'condition_not_met');
  assert.equal(negVal.memorySize, curateVal.memorySize);

  // 6. Negative: systemError=true must not add to M
  const errInput = {
    ...negInput,
    taskType: 'rt-error-task-' + nonce,
    specialization: 'rt-error-spec-' + nonce,
    finalReport: 'synthetic error report ' + nonce,
    highQuality: true,
    systemError: true,
    cue: 'err-cue-' + nonce
  };
  const errItem = await callTool('exemplar_memory_curate', errInput);
  assert.equal(errItem.isError, false, errItem.error && errItem.error.message);
  const errVal = errItem.value;
  assert.equal(errVal.curated, false);
  assert.equal(errVal.added, false);
  assert.equal(errVal.reason, 'condition_not_met');
  assert.equal(errVal.memorySize, curateVal.memorySize);

  // 7. Later retrieval for the negative scope finds nothing and prompt stays free of negative cue
  const negRetrieve = await callTool('exemplar_memory_retrieve', {
    taskType: negInput.taskType,
    specialization: negInput.specialization,
    cue: 'later-neg-cue-' + nonce,
    topK: 1
  });
  assert.equal(negRetrieve.isError, false, negRetrieve.error && negRetrieve.error.message);
  assert.equal(negRetrieve.value.ok, true);
  assert.equal(negRetrieve.value.selected.length, 0);
  const negAssembled = await ctx.systemPrompt.assemble({});
  const negAssembledText = JSON.stringify(negAssembled);
  assert.ok(!negAssembledText.includes('neg-cue-' + nonce), 'negative cue must not enter prompt');
  assert.ok(!negAssembledText.includes('synthetic negative report ' + nonce), 'negative report must not enter prompt');
  assert.ok(!negAssembledText.includes('err-cue-' + nonce), 'error cue must not enter prompt');

  // 8. Deduplication and set union: repeating same item does not grow M
  const dupItem = await callTool('exemplar_memory_curate', okInput);
  assert.equal(dupItem.isError, false);
  assert.equal(dupItem.value.curated, true);
  assert.equal(dupItem.value.added, false);
  assert.equal(dupItem.value.memorySize, curateVal.memorySize);

  // 9. Retrieval boundary: missing score callback/scores should report missing configuration (business-level, not protocol error)
  const noScoreRetrieve = await callTool('exemplar_memory_retrieve', {
    taskType: okInput.taskType,
    specialization: okInput.specialization,
    cue: 'later-cue-' + nonce,
    topK: 1
  });
  assert.equal(noScoreRetrieve.isError, false, noScoreRetrieve.error && noScoreRetrieve.error.message);
  assert.equal(noScoreRetrieve.value.ok, false);
  assert.equal(noScoreRetrieve.value.reason, 'missing_configuration');
  assert.deepEqual(noScoreRetrieve.value.missing, ['score']);
  assert.equal(noScoreRetrieve.value.selected.length, 0);

  return { ok: true };
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const nonce = globalThis.crypto.randomUUID();
  const accepted = {
    taskType: 'it-task-' + nonce,
    specialization: 'it-spec-' + nonce,
    query: 'it-query-' + nonce,
    patientContext: 'synthetic-it-hpat-' + nonce,
    metadata: { source: 'integrationCheck', id: nonce },
    finalReport: 'synthetic integration report ' + nonce,
    highQuality: true,
    systemError: false,
    cue: 'it-cue-' + nonce,
    tags: { negation: true }
  };

  // Run 1: curate a qualifying final output via real tool call inside a real Agent turn
  const result = await runTask({
    prompt: 'Curate a synthetic qualifying exemplar memory item via exemplar_memory_curate.',
    responses: [
      { tool: 'exemplar_memory_curate', arguments: accepted },
      'Completed.'
    ]
  });
  assert.ok(Array.isArray(result.requests));
  assert.equal(result.requests.length >= 2, true, 'expected at least two model requests');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'exemplar_memory_curate');
  assert.ok(call && call.data && call.data.callId, 'tool/call event for exemplar_memory_curate missing');
  const decodedArgs = JSON.parse(call.data.arguments);
  assert.equal(decodedArgs.cue, accepted.cue);
  assert.equal(decodedArgs.highQuality, true);
  assert.equal(decodedArgs.systemError, false);

  const msgEvent = result.events.find((e) => e.type === 'tool/result' && e.data.message && e.data.message.toolCallId === call.data.callId);
  assert.ok(msgEvent && msgEvent.data.message, 'tool/result for matching callId missing');
  const message = msgEvent.data.message;
  assert.notEqual(message.isError, true, 'curate tool must not return protocol error');
  assert.ok(message.content, 'tool/result content missing');

  // Decode tool result payload and verify m_new fields
  let payload = message.content;
  if (Array.isArray(payload) && typeof payload[0]?.text === 'string') {
    payload = JSON.parse(payload[0].text);
  } else if (typeof payload === 'string') {
    payload = JSON.parse(payload);
  } else if (payload && typeof payload.content === 'string') {
    payload = JSON.parse(payload.content);
  } else if (payload && Array.isArray(payload.content) && typeof payload.content[0]?.text === 'string') {
    payload = JSON.parse(payload.content[0].text);
  }
  assert.equal(payload.curated, true);
  assert.equal(payload.added, true);
  assert.equal(payload.item.cue, accepted.cue);
  assert.equal(payload.item.report, accepted.finalReport);
  assert.deepEqual(payload.item.tags, { negation: true });

  // Run 2: a later case retrieves from updated M and the system prompt reflects the selected exemplar
  const retrieveResult = await runTask({
    prompt: 'Retrieve the most relevant TopK exemplar for a later synthetic case via exemplar_memory_retrieve.',
    responses: [
      {
        tool: 'exemplar_memory_retrieve',
        arguments: {
          taskType: accepted.taskType,
          specialization: accepted.specialization,
          cue: 'later-it-cue-' + nonce,
          topK: 1,
          scores: [0.8]
        }
      },
      'Completed.'
    ]
  });
  assert.ok(retrieveResult.requests.length >= 2, 'expected at least two model requests for retrieve');

  const retCall = retrieveResult.events.find((e) => e.type === 'tool/call' && e.data.name === 'exemplar_memory_retrieve');
  assert.ok(retCall && retCall.data && retCall.data.callId, 'tool/call for exemplar_memory_retrieve missing');
  const retMsgEvent = retrieveResult.events.find((e) => e.type === 'tool/result' && e.data.message && e.data.message.toolCallId === retCall.data.callId);
  assert.ok(retMsgEvent && retMsgEvent.data.message, 'tool/result for retrieve missing');
  const retMessage = retMsgEvent.data.message;
  assert.notEqual(retMessage.isError, true, 'retrieve tool must not return protocol error');

  let retPayload = retMessage.content;
  if (Array.isArray(retPayload) && typeof retPayload[0]?.text === 'string') {
    retPayload = JSON.parse(retPayload[0].text);
  } else if (typeof retPayload === 'string') {
    retPayload = JSON.parse(retPayload);
  } else if (retPayload && typeof retPayload.content === 'string') {
    retPayload = JSON.parse(retPayload.content);
  } else if (retPayload && Array.isArray(retPayload.content) && typeof retPayload.content[0]?.text === 'string') {
    retPayload = JSON.parse(retPayload.content[0].text);
  }
  assert.equal(retPayload.ok, true);
  assert.equal(retPayload.selected.length, 1);
  assert.equal(retPayload.selected[0].cue, accepted.cue);

  // The next assembled system prompt (host read path) includes the curated exemplar
  const assembled = await ctx.systemPrompt.assemble({});
  const assembledText = JSON.stringify(assembled);
  assert.ok(assembledText.includes(accepted.cue), 'systemPrompt must include curated exemplar cue in few-shot section');
  assert.ok(assembledText.includes(accepted.finalReport), 'systemPrompt must include curated exemplar report');

  // Run 3 (negative control): non-qualifying final output does not alter M
  const rejected = {
    taskType: 'it-neg-task-' + nonce,
    specialization: 'it-neg-spec-' + nonce,
    query: 'it-neg-query-' + nonce,
    patientContext: 'synthetic-it-neg-hpat',
    metadata: { source: 'integrationCheck-neg' },
    finalReport: 'synthetic rejected report ' + nonce,
    highQuality: false,
    systemError: false,
    cue: 'it-neg-cue-' + nonce,
    tags: { negation: true }
  };
  const negResult = await runTask({
    prompt: 'Attempt to curate a non-qualifying synthetic output via exemplar_memory_curate.',
    responses: [
      { tool: 'exemplar_memory_curate', arguments: rejected },
      'Completed.'
    ]
  });
  assert.ok(negResult.requests.length >= 2, 'expected at least two model requests for negative curate');
  const negCall = negResult.events.find((e) => e.type === 'tool/call' && e.data.name === 'exemplar_memory_curate');
  assert.ok(negCall && negCall.data && negCall.data.callId, 'tool/call for negative curate missing');
  const negMsgEvent = negResult.events.find((e) => e.type === 'tool/result' && e.data.message && e.data.message.toolCallId === negCall.data.callId);
  assert.ok(negMsgEvent && negMsgEvent.data.message, 'tool/result for negative curate missing');
  const negMessage = negMsgEvent.data.message;
  assert.notEqual(negMessage.isError, true, 'negative curate tool must not return protocol error');
  let negPayload = negMessage.content;
  if (Array.isArray(negPayload) && typeof negPayload[0]?.text === 'string') {
    negPayload = JSON.parse(negPayload[0].text);
  } else if (typeof negPayload === 'string') {
    negPayload = JSON.parse(negPayload);
  } else if (negPayload && typeof negPayload.content === 'string') {
    negPayload = JSON.parse(negPayload.content);
  } else if (negPayload && Array.isArray(negPayload.content) && typeof negPayload.content[0]?.text === 'string') {
    negPayload = JSON.parse(negPayload.content[0].text);
  }
  assert.equal(negPayload.curated, false);
  assert.equal(negPayload.added, false);
  assert.equal(negPayload.reason, 'condition_not_met');
  assert.equal(negPayload.memorySize, payload.memorySize);

  const negAssembled = await ctx.systemPrompt.assemble({});
  const negAssembledText = JSON.stringify(negAssembled);
  assert.ok(!negAssembledText.includes(rejected.cue), 'rejected cue must not enter systemPrompt');
  assert.ok(!negAssembledText.includes(rejected.finalReport), 'rejected report must not enter systemPrompt');

  return { ok: true };
}
