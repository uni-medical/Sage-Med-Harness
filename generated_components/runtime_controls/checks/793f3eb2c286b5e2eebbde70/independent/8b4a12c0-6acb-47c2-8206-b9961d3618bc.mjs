export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const unique = globalThis.crypto.randomUUID();
    const created = await ctx.agents.create({ sessionId: `checks-runtime-${unique}` });
    const sessionId = created.sessionId ?? `checks-runtime-${unique}`;
    const agent = created.agent;

    // 1. Record a prior assistant answer in this runtime session.
    const recordId = `checks-runtime-record-${unique}`;
    const recordBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: recordId,
        name: 'metabot-routing-record',
        arguments: JSON.stringify({ text: `Prior answer: NCBITaxon:3702 ${unique}` })
      }],
      signal: new AbortController().signal,
      agent
    });
    const recordHit = recordBatch.results.find(r => r.callId === recordId);
    assert.ok(recordHit);
    assert.equal(recordHit.result.isError, false, recordHit.result.error?.message);
    assert.equal(recordHit.result.value.recorded, true);

    // 2. Valid clarification follow-up retrieves prior answer context and is not a new query.
    const clarificationId = `checks-runtime-clar-${unique}`;
    const clarificationBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: clarificationId,
        name: 'metabot-routing-classify',
        arguments: JSON.stringify({ question: `Can you help me understand the prior answer ${unique}?` })
      }],
      signal: new AbortController().signal,
      agent
    });
    const clarificationHit = clarificationBatch.results.find(r => r.callId === clarificationId);
    assert.ok(clarificationHit);
    assert.equal(clarificationHit.result.isError, false, clarificationHit.result.error?.message);
    assert.equal(clarificationHit.result.value.queryClass, 'help_me_understand');
    assert.equal(clarificationHit.result.value.route, 'clarification');
    assert.ok(String(clarificationHit.result.value.retrievedContext).includes(`NCBITaxon:3702 ${unique}`));

    // 3. New knowledge question is routed to validator without retrieved context.
    const newQuestionId = `checks-runtime-new-${unique}`;
    const newQuestionBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: newQuestionId,
        name: 'metabot-routing-classify',
        arguments: JSON.stringify({ question: `Which plants are in Brassicacae ${unique}?` })
      }],
      signal: new AbortController().signal,
      agent
    });
    const newQuestionHit = newQuestionBatch.results.find(r => r.callId === newQuestionId);
    assert.ok(newQuestionHit);
    assert.equal(newQuestionHit.result.isError, false, newQuestionHit.result.error?.message);
    assert.equal(newQuestionHit.result.value.queryClass, 'new_knowledge_question');
    assert.equal(newQuestionHit.result.value.route, 'validator');
    assert.equal(newQuestionHit.result.value.retrievedContext, '');

    // 4. Invalid input (missing required question) is rejected at protocol level.
    const invalidId = `checks-runtime-invalid-${unique}`;
    const invalidBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: invalidId,
        name: 'metabot-routing-classify',
        arguments: JSON.stringify({})
      }],
      signal: new AbortController().signal,
      agent
    });
    const invalidHit = invalidBatch.results.find(r => r.callId === invalidId);
    assert.ok(invalidHit);
    assert.equal(invalidHit.result.isError, true);

    // 5. Host prompt assembly must dynamically contain the recorded session context section.
    const assembled = await ctx.systemPrompt.assemble({ agent });
    assert.ok(assembled && typeof assembled === 'object');
    const serialized = JSON.stringify(assembled);
    assert.ok(serialized.includes('metabotRouting-history'));

    // 6. History tool returns the recorded turn, proving per-session state persistence.
    const historyId = `checks-runtime-history-${unique}`;
    const historyBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: historyId,
        name: 'metabot-routing-histor',
        arguments: JSON.stringify({ sessionId })
      }],
      signal: new AbortController().signal,
      agent
    });
    const historyHit = historyBatch.results.find(r => r.callId === historyId);
    assert.ok(historyHit);
    assert.equal(historyHit.result.isError, false, historyHit.result.error?.message);
    assert.ok(Array.isArray(historyHit.result.value.history));
    assert.ok(historyHit.result.value.history.length > 0);
    const hasRecordedAnswer = historyHit.result.value.history.some(
      item => item.role === 'assistant' && String(item.text).includes(`NCBITaxon:3702 ${unique}`)
    );
    assert.ok(hasRecordedAnswer);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const unique = globalThis.crypto.randomUUID();
    const result = await runTask({
      prompt: `Record then clarify the prior taxon answer. Marker ${unique}`,
      responses: [
        {
          tool: 'metabot-routing-record',
          arguments: { text: `The taxon for Arabidopsis thaliana is NCBITaxon:3702 ${unique}.` }
        },
        {
          tool: 'metabot-routing-classify',
          arguments: { question: `Can you help me understand your last answer ${unique}?` }
        },
        'Done.'
      ]
    });

    assert.ok(result);
    assert.ok(Array.isArray(result.requests));
    assert.ok(result.requests.length >= 2);

    const recordCall = result.events.find(
      e => e.type === 'tool/call' && e.data.name === 'metabot-routing-record'
    );
    assert.ok(recordCall?.data?.callId);
    const recordMessage = result.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === recordCall.data.callId
    )?.data?.message;
    assert.ok(recordMessage);
    assert.notEqual(recordMessage.isError, true);

    const classifyCall = result.events.find(
      e => e.type === 'tool/call' && e.data.name === 'metabot-routing-classify'
    );
    assert.ok(classifyCall?.data?.callId);
    const classifyMessage = result.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === classifyCall.data.callId
    )?.data?.message;
    assert.ok(classifyMessage);
    assert.notEqual(classifyMessage.isError, true);

    const payload = unwrap(classifyMessage.content);
    assert.ok(payload && typeof payload === 'object');
    assert.equal(payload.queryClass, 'help_me_understand');
    assert.equal(payload.route, 'clarification');
    assert.ok(String(payload.retrievedContext).includes(`NCBITaxon:3702 ${unique}`));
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
