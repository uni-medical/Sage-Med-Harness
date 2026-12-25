export async function runtimeCheck(ctx, assert, { role }) {
  assert.ok(role === 'contextMemory', 'unexpected role: ' + role);

  const uid = 'mcm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  let counter = 0;

  function extractText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      const parts = [];
      for (const item of value) parts.push(extractText(item));
      return parts.join('');
    }
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string') return value.text;
      if (typeof value.content === 'string') return value.content;
      if (Array.isArray(value.content)) return extractText(value.content);
      try { return JSON.stringify(value); } catch {}
    }
    return '';
  }

  async function callTool(name, args, agent) {
    const callId = ui + '_call_' + (counter += 1);
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name,
        arguments: JSON.stringify(args ?? {}),
      }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {}),
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + name);
    return hit.result;
  }

  const ui = uid;
  let created = null;
  let otherCreated = null;
  try {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
    for (const expected of [
      'medclarify_memory_update',
      'medclarify_memory_check_question',
      'medclarify_memory_inspect',
      'medclarify_memory_clear',
    ]) {
      assert.ok(definitions.some(def => def && def.name === expected),
        'missing registered tool: ' + expected);
    }

    const service = ctx.reflect.get('medclarifyMemory');
    assert.ok(service && typeof service.update === 'function', 'medclarifyMemory service not exposed');
    assert.ok(typeof service.checkQuestion === 'function', 'service.checkQuestion missing');
    assert.ok(typeof service.inspect === 'function', 'service.inspect missing');
    assert.ok(typeof service.getInjection === 'function', 'service.getInjection missing');
    assert.ok(typeof service.clearSession === 'function', 'service.clearSession missing');

    const createdResult = await ctx.agents.create({ sessionId: 'mc-sess-' + uid });
    assert.ok(createdResult && createdResult.agent, 'agent creation failed');
    created = createdResult.agent;

    const f1 = await callTool('medclarify_memory_update', {
      question: 'Does the ' + uid + ' pain worsen on deep inspiration?',
      answer: 'Yes, the ' + uid + ' pain worsens on deep inspiration',
      initialCase: 'Initial ' + uid + ' case.',
    }, created);
    assert.equal(f1.isError, false, 'update returned protocol error');
    assert.equal(f1.value.status, 'updated');
    assert.equal(f1.value.addedCount, 1); // informative "Yes..." -> one sentence appended
    assert.ok(f1.value.caseText.includes('the patient answered'), 'case text missing compressed sentence');
    assert.ok(f1.value.caseText.includes('deep inspiration'), 'case text missing answer content');
    assert.ok(Array.isArray(f1.value.inquiriesHistory) && f1.value.inquiriesHistory.length === 1);
    assert.equal(f1.value.inquiriesHistory[0].status, 'added');

    const f2 = await callTool('medclarify_memory_update', {
      question: 'Do you have an elevated ' + uid + ' temperature?',
      answer: 'I am not sure',
    }, created);
    assert.equal(f2.isError, false);
    assert.equal(f2.value.addedCount, 0);
    assert.equal(f2.value.excludedCount, 1); // uncertain answer excluded
    assert.ok(!f2.value.caseText.includes('I am not sure'), 'uncertain answer leaked into case');
    assert.equal(f2.value.inquiriesHistory.length, 2);
    assert.equal(f2.value.inquiriesHistory[1].status, 'excluded');
    assert.equal(f2.value.inquiriesHistory[1].answer, null);
    assert.ok(f2.value.questions.some(q => q.includes('elevated') || q.includes('elevated') || q.includes('temperature')),
      'asked question not recorded in Questions');

    const f3 = await callTool('medclarify_memory_inspect', {}, created);
    assert.equal(f3.isError, false);
    assert.ok(f3.value.injectionFragment.includes('<Patient Case>'));
    assert.ok(f3.value.injectionFragment.includes('<Inquiries History>'));
    assert.ok(f3.value.injectionFragment.includes('<Questions>'));
    assert.ok(f3.value.injectionFragment.includes(
      'Do not repeat the questions you have asked before in <Inquiries History> and <Questions>.'));
    assert.ok(!f3.value.injectionFragment.includes('I am not sure'));

    const f4 = await callTool('medclarify_memory_check_question', {
      question: 'Does the ' + uid + ' pain worsen on deep inspiration?',
    }, created);
    assert.equal(f4.isError, false);
    assert.equal(f4.value.allowed, false); // duplicate asked question suppressed
    assert.equal(f4.value.duplicate, true);

    const f5 = await callTool('medclarify_memory_check_question', {
      question: 'Did you notice ' + uid + ' tingling in your hands?',
    }, created);
    assert.equal(f5.isError, false);
    assert.equal(f5.value.allowed, true);
    assert.equal(f5.value.duplicate, false);

    // boundary: invalid tool arguments must produce a protocol-level error
    const bad = await callTool('medclarify_memory_update', { question: 42 }, created);
    assert.equal(bad.isError, true, 'schema-invalid arguments should fail at protocol level');

    const assembled = await ctx.systemPrompt.assemble({
      agent: created,
    });
    const assembledText = extractText(assembled);
    assert.ok(assembledText.includes('<Patient Case>'), 'prompt missing Patient Case section');
    assert.ok(assembledText.includes('<Inquiries History>'), 'prompt missing Inquiries History section');
    assert.ok(assembledText.includes('<Questions>'), 'prompt missing Questions section');
    assert.ok(assembledText.includes(uid), 'prompt missing accumulated case content');
    assert.ok(!assembledText.includes('I am not sure'));

    // session isolation: another session's state must not leak
    const otherResult = await ctx.agents.create({ sessionId: 'mc-sess-other-' + uid });
    assert.ok(otherResult && otherResult.agent, 'second agent creation failed');
    otherCreated = otherResult.agent;
    const o1 = await callTool('medclarify_memory_update', {
      question: 'Is the ' + uid + ' other symptom present?',
      answer: 'Yes, the ' + uid + ' other symptom is present',
    }, otherCreated);
    assert.equal(o1.isError, false);
    assert.equal(o1.value.addedCount, 1);
    const firstPrompt = extractText(await ctx.systemPrompt.assemble({ agent: created }));
    assert.ok(!firstPrompt.includes('other symptom is present'), 'memory from another session leaked');
    const secondPrompt = extractText(await ctx.systemPrompt.assemble({ agent: otherCreated }));
    assert.ok(secondPrompt.includes('other symptom is present'));
  } finally {
    if (created) {
      try { await callTool('medclarify_memory_clear', {}, created); } catch {}
      try { await ctx.agents.end(created.id); } catch {}
    }
    if (otherCreated) {
      try { await callTool('medclarify_memory_clear', {}, otherCreated); } catch {}
      try { await ctx.agents.end(otherCreated.id); } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.ok(role === 'contextMemory', 'unexpected role: ' + role);

  const uid = 'mcm_int_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);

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

  function extractText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      const parts = [];
      for (const item of value) parts.push(extractText(item));
      return parts.join('');
    }
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string') return value.text;
      if (typeof value.content === 'string') return value.content;
      if (Array.isArray(value.content)) return extractText(value.content);
      try { return JSON.stringify(value); } catch {}
    }
    return '';
  }

  const question = 'Does the ' + uid + ' chest pain worsen during deep inspiration?';
  const result = await runTask({
    prompt: 'Answer the patient follow-up question using the medclarify_memory_update tool.',
    responses: [
      {
        tool: 'medclarify_memory_update',
        arguments: {
          question,
          answer: 'Yes, the ' + uid + ' pain gets worse during deep inspiration.',
          initialCase: 'Initial case ' + uid + ': chest pain.',
        },
      },
      'Follow-up memory updated.',
    ],
  });

  assert.ok(Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'expected at least two requests, got ' + result.requests.length);

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medclarify_memory_update');
  assert.ok(call && call.data && call.data.callId, 'missing tool/call event for update tool');
  const message = result.events.find(e =>
    e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'missing tool/result event linked to callId');
  assert.notEqual(message.isError, true, 'tool result reported an error');
  const payload = unwrap(message.content);
  assert.equal(payload.status, 'updated');
  assert.equal(payload.addedCount, 1); // informative answer becomes a single sentence
  assert.equal(payload.excludedCount, 0);
  assert.ok(payload.caseText.includes('the patient answered'), 'case text missing compressed sentence');
  assert.ok(payload.caseText.includes(uid), 'case text missing answer content');

  const followupPrompt = extractText(result.requests[1].messages);
  assert.ok(followupPrompt.includes('<Patient Case>'), 'follow-up prompt missing Patient Case');
  assert.ok(followupPrompt.includes('<Inquiries History>'), 'follow-up prompt missing Inquiries History');
  assert.ok(followupPrompt.includes('<Questions>'), 'follow-up prompt missing Questions');
  assert.ok(followupPrompt.includes(question), 'follow-up prompt missing asked question');
  assert.ok(followupPrompt.includes('Do not repeat the questions you have asked before'), 'missing no-repeat instruction');
  assert.ok(followupPrompt.includes(uid), 'follow-up prompt missing accumulated case content');
}
