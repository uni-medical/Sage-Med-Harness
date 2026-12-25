export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const uid = globalThis.crypto.randomUUID();
    const toolName = 'agent-memory-window-control-sync';
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    assert.ok(defs.find((entry) => entry && entry.name === toolName), 'memory window control tool must be registered: ' + toolName);

    const executeEvent = async (event) => {
      const callId = globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ event }) }],
        signal: new AbortController().signal
      });
      assert.ok(Array.isArray(batch.results), 'tools.execute must return results array');
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, 'missing tool result for ' + callId);
      return hit.result;
    };

    const assembleText = async () => {
      const assembled = await ctx.systemPrompt.assemble({});
      return JSON.stringify(assembled);
    };

    const task = { procedureName: 'PROC-' + uid, findingText: 'FINDING-' + uid };
    const exemplarMarker = 'EXEMPLAR-' + uid;
    const draftMarker = 'DRAFT-' + uid;
    const firstMsgMarker = 'ROUND-ONE-' + uid;
    const latestMarker = 'LATEST-' + uid;

    const result1 = await executeEvent({
      round: 1,
      task,
      exemplars: [{ id: 'EX-' + uid, text: exemplarMarker }],
      initialDraft: draftMarker,
      messages: [{ role: 'radiologist', text: firstMsgMarker }]
    });
    assert.equal(result1.isError, false, result1.error?.message);
    const value1 = result1.value;
    assert.equal(value1.applied, true);
    assert.equal(value1.round, 1);
    assert.equal(value1.controlEnabled, true, 'memory window control must default to enabled');

    assert.ok(value1.windows.radiologist.includes(task.procedureName), 'initial radiologist window needs task procedure');
    assert.ok(value1.windows.radiologist.includes(task.findingText), 'initial radiologist window needs task findings');
    assert.ok(value1.windows.radiologist.includes(exemplarMarker), 'initial radiologist window needs exemplar');
    assert.ok(!value1.windows.radiologist.includes(draftMarker), 'initial radiologist window must not include reviewer draft');
    assert.ok(!value1.windows.radiologist.includes(firstMsgMarker), 'initial radiologist window must not include round-one messages');
    assert.ok(value1.windows.reviewer.includes(task.procedureName), 'initial reviewer window needs task procedure');
    assert.ok(value1.windows.reviewer.includes(task.findingText), 'initial reviewer window needs task findings');
    assert.ok(value1.windows.reviewer.includes(draftMarker), 'initial reviewer window needs initial radiologist draft');
    assert.ok(!value1.windows.reviewer.includes(exemplarMarker), 'initial reviewer window must not include exemplars');
    assert.ok(!value1.windows.reviewer.includes(firstMsgMarker), 'initial reviewer window must not include round-one messages');

    const prompt1 = await assembleText();
    assert.ok(prompt1.includes(task.procedureName), 'assembled prompt needs task procedure after round one');
    assert.ok(prompt1.includes(exemplarMarker), 'assembled prompt needs first-round exemplar');
    assert.ok(prompt1.includes(draftMarker), 'assembled prompt needs first-round draft');
    assert.ok(!prompt1.includes(firstMsgMarker), 'round-one messages must not yet enter the first-round windows');
    assert.ok(prompt1.includes('control=on'), 'assembled prompt must expose active control');

    const result2 = await executeEvent({
      round: 2,
      task,
      messages: [{ role: 'reviewer', text: latestMarker }],
      controlEnabled: true
    });
    assert.equal(result2.isError, false, result2.error?.message);
    const value2 = result2.value;
    assert.equal(value2.applied, true);
    assert.equal(value2.round, 2);
    assert.equal(value2.controlEnabled, true);

    for (const roleName of ['radiologist', 'reviewer']) {
      const text = value2.windows[roleName];
      assert.ok(text.includes(task.procedureName), roleName + ' later-round window needs task procedure');
      assert.ok(text.includes(task.findingText), roleName + ' later-round window needs task findings');
      assert.ok(text.includes(latestMarker), roleName + ' later-round window needs latest communication');
      assert.ok(!text.includes(exemplarMarker), roleName + ' later-round window must exclude earlier exemplars');
      assert.ok(!text.includes(draftMarker), roleName + ' later-round window must exclude the initial draft');
      assert.ok(!text.includes(firstMsgMarker), roleName + ' later-round window must exclude earlier messages');
    }

    const prompt2 = await assembleText();
    assert.ok(prompt2.includes(latestMarker), 'assembled later-round prompt needs latest communication');
    assert.ok(prompt2.includes(task.procedureName), 'assembled later-round prompt needs task procedure');
    assert.ok(prompt2.includes(task.findingText), 'assembled later-round prompt needs task findings');
    assert.ok(!prompt2.includes(exemplarMarker), 'assembled later-round prompt must not expose earlier exemplars');
    assert.ok(!prompt2.includes(draftMarker), 'assembled later-round prompt must not expose the initial draft');
    assert.ok(!prompt2.includes(firstMsgMarker), 'assembled later-round prompt must not expose earlier messages');
    assert.ok(prompt2.includes('control=on'), 'assembled later-round prompt must expose active control');

    const offExemplarMarker = 'EXEMPLAR-OFF-' + uid;
    const offDraftMarker = 'DRAFT-OFF-' + uid;
    const offRoundOne = 'ROUND-ONE-OFF-' + uid;
    const offRoundTwo = 'ROUND-TWO-OFF-' + uid;

    const off1 = await executeEvent({
      round: 1,
      task,
      exemplars: [{ id: 'EX-OFF-' + uid, text: offExemplarMarker }],
      initialDraft: offDraftMarker,
      messages: [{ role: 'radiologist', text: offRoundOne }],
      controlEnabled: false
    });
    assert.equal(off1.isError, false, off1.error?.message);
    assert.equal(off1.value.controlEnabled, false);

    const off2 = await executeEvent({
      round: 2,
      task,
      messages: [{ role: 'reviewer', text: offRoundTwo }],
      controlEnabled: false
    });
    assert.equal(off2.isError, false, off2.error?.message);
    assert.equal(off2.value.controlEnabled, false);

    for (const roleName of ['radiologist', 'reviewer']) {
      const text = off2.value.windows[roleName];
      assert.ok(text.includes(task.procedureName), 'control-off window needs task procedure');
      assert.ok(text.includes(task.findingText), 'control-off window needs task findings');
      assert.ok(text.includes(offExemplarMarker), 'control-off window must retain earlier exemplars');
      assert.ok(text.includes(offDraftMarker), 'control-off window must retain the initial draft');
      assert.ok(text.includes(offRoundOne), 'control-off window must retain round-one communication');
      assert.ok(text.includes(offRoundTwo), 'control-off window must retain round-two communication');
      assert.ok(text.includes('control=off'), 'control-off window must expose inactive control');
    }

    const offPrompt = await assembleText();
    assert.ok(offPrompt.includes(offExemplarMarker), 'control-off assembled prompt must expose earlier exemplars');
    assert.ok(offPrompt.includes(offDraftMarker), 'control-off assembled prompt must expose the initial draft');
    assert.ok(offPrompt.includes(offRoundOne), 'control-off assembled prompt must expose round-one communication');
    assert.ok(offPrompt.includes(offRoundTwo), 'control-off assembled prompt must expose round-two communication');
    assert.ok(offPrompt.includes('control=off'), 'control-off assembled prompt must expose off marker');

    const latestAfterOff = 'LATEST-ON-AFTER-OFF-' + uid;
    const onAgain = await executeEvent({
      round: 3,
      task,
      messages: [{ role: 'radiologist', text: latestAfterOff }],
      controlEnabled: true
    });
    assert.equal(onAgain.isError, false, onAgain.error?.message);
    const value3 = onAgain.value;
    assert.equal(value3.applied, true);
    assert.equal(value3.round, 3);
    assert.equal(value3.controlEnabled, true);

    for (const roleName of ['radiologist', 'reviewer']) {
      const text = value3.windows[roleName];
      assert.ok(text.includes(task.procedureName), 're-enabled window needs task procedure');
      assert.ok(text.includes(task.findingText), 're-enabled window needs task findings');
      assert.ok(text.includes(latestAfterOff), 're-enabled window needs latest communication');
      assert.ok(!text.includes(offExemplarMarker), 're-enabled window must exclude earlier exemplars');
      assert.ok(!text.includes(offDraftMarker), 're-enabled window must exclude the prior draft');
      assert.ok(!text.includes(offRoundOne), 're-enabled window must exclude round-one communication');
      assert.ok(!text.includes(offRoundTwo), 're-enabled window must exclude round-two communication');
      assert.ok(text.includes('control=on'), 're-enabled window must expose active control');
    }

    const onAgainPrompt = await assembleText();
    assert.ok(onAgainPrompt.includes(latestAfterOff), 're-enabled assembled prompt needs latest communication');
    assert.ok(!onAgainPrompt.includes(offExemplarMarker), 're-enabled assembled prompt must exclude earlier exemplars');
    assert.ok(!onAgainPrompt.includes(offDraftMarker), 're-enabled assembled prompt must exclude the prior draft');
    assert.ok(!onAgainPrompt.includes(offRoundOne), 're-enabled assembled prompt must exclude round-one communication');
    assert.ok(!onAgainPrompt.includes(offRoundTwo), 're-enabled assembled prompt must exclude round-two communication');
    assert.ok(onAgainPrompt.includes('control=on'), 're-enabled assembled prompt must expose on marker');

    const invalidRound = await executeEvent({ round: 0, task, initialDraft: 'BAD-ROUND-' + uid });
    assert.equal(invalidRound.isError, true, 'round zero must be rejected');
    assert.ok(invalidRound.error, 'round-zero rejection must expose an error');

    const missingDraft = await executeEvent({ round: 1, task, controlEnabled: true });
    assert.equal(missingDraft.isError, true, 'round one without initialDraft must be rejected');

    const invalidRole = await executeEvent({
      round: 2,
      task,
      messages: [{ role: 'nurse', text: 'BAD-ROLE-' + uid }],
      controlEnabled: true
    });
    assert.equal(invalidRole.isError, true, 'unsupported message role must be rejected');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const uid = globalThis.crypto.randomUUID();
    const toolName = 'agent-memory-window-control-sync';
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    assert.ok(defs.find((entry) => entry && entry.name === toolName), 'memory window control tool must be registered: ' + toolName);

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

    const task = { procedureName: 'PROC-INT-' + uid, findingText: 'FINDING-INT-' + uid };
    const exemplarMarker = 'EXEMPLAR-INT-' + uid;
    const draftMarker = 'DRAFT-INT-' + uid;
    const firstRoundMarker = 'ROUND-ONE-INT-' + uid;
    const latestMarker = 'LATEST-INT-' + uid;

    const result = await runTask({
      prompt: 'Synthetic memory window verification ' + uid,
      responses: [
        {
          tool: toolName,
          arguments: {
            event: {
              round: 1,
              task,
              exemplars: [{ id: 'EX-INT-' + uid, text: exemplarMarker }],
              initialDraft: draftMarker,
              messages: [{ role: 'radiologist', text: firstRoundMarker }],
              controlEnabled: true
            }
          }
        },
        {
          tool: toolName,
          arguments: {
            event: {
              round: 2,
              task,
              messages: [{ role: 'reviewer', text: latestMarker }],
              controlEnabled: true
            }
          }
        },
        'Synthetic integration complete.'
      ]
    });

    assert.ok(Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');
    assert.ok(result.requests.length >= 3, 'expected a model request after each tool update');

    const calls = result.events.filter((event) => event.type === 'tool/call' && event.data && event.data.name === toolName);
    assert.equal(calls.length, 2, 'expected two synchronisation tool calls');

    const decoded = calls.map((call) => {
      assert.ok(call.data.callId, 'tool call must carry callId');
      const hit = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId);
      assert.ok(hit, 'missing tool result for callId ' + call.data.callId);
      const message = hit.data.message;
      assert.notEqual(message.isError, true, message.error?.message);
      return unwrap(message.content);
    });

    assert.equal(decoded[0].applied, true);
    assert.equal(decoded[0].round, 1);
    assert.equal(decoded[0].controlEnabled, true);
    assert.ok(decoded[0].windows.radiologist.includes(exemplarMarker), 'integration round-one radiologist window needs exemplar');
    assert.ok(!decoded[0].windows.radiologist.includes(draftMarker), 'integration round-one radiologist window must exclude draft');
    assert.ok(decoded[0].windows.reviewer.includes(draftMarker), 'integration round-one reviewer window needs draft');
    assert.ok(!decoded[0].windows.reviewer.includes(exemplarMarker), 'integration round-one reviewer window must exclude exemplar');

    assert.equal(decoded[1].applied, true);
    assert.equal(decoded[1].round, 2);
    assert.equal(decoded[1].controlEnabled, true);
    for (const roleName of ['radiologist', 'reviewer']) {
      const text = decoded[1].windows[roleName];
      assert.ok(text.includes(task.procedureName), 'integration later-round window needs task procedure');
      assert.ok(text.includes(task.findingText), 'integration later-round window needs task findings');
      assert.ok(text.includes(latestMarker), 'integration later-round window needs latest communication');
      assert.ok(!text.includes(exemplarMarker), 'integration later-round window must exclude exemplar');
      assert.ok(!text.includes(draftMarker), 'integration later-round window must exclude initial draft');
      assert.ok(!text.includes(firstRoundMarker), 'integration later-round window must exclude round-one communication');
    }

    const getSystemText = (request) => {
      assert.ok(request && Array.isArray(request.messages), 'runTask request must carry messages');
      const roleTexts = [];
      for (const message of request.messages) {
        if (message && typeof message === 'object' && (message.role === 'system' || message.role === 'developer' || message.type === 'system')) {
          roleTexts.push(typeof message === 'string' ? message : JSON.stringify(message));
        }
      }
      const joinedRoleTexts = roleTexts.join('\n');
      if (joinedRoleTexts.includes('[agent-memory-window-control')) return joinedRoleTexts;
      const fallback = [];
      for (const message of request.messages) {
        const text = typeof message === 'string' ? message : JSON.stringify(message);
        if (text.includes('[agent-memory-window-control') && !text.includes('applied') && !text.includes('toolCallId')) {
          fallback.push(text);
        }
      }
      return fallback.join('\n');
    };

    const firstSystem = getSystemText(result.requests[1]);
    assert.ok(firstSystem.includes('[agent-memory-window-control'), 'first follow-up request needs injected memory-window section');
    assert.ok(firstSystem.includes('round=1'), 'first follow-up request needs round-one injection');
    assert.ok(firstSystem.includes(exemplarMarker), 'first follow-up request must expose round-one exemplar');
    assert.ok(firstSystem.includes(draftMarker), 'first follow-up request must expose round-one draft');

    const finalSystem = getSystemText(result.requests[result.requests.length - 1]);
    assert.ok(finalSystem.includes('[agent-memory-window-control'), 'final request needs injected memory-window section');
    assert.ok(finalSystem.includes('round=2'), 'final request needs round-two injection');
    assert.ok(finalSystem.includes(task.procedureName), 'final request needs task procedure');
    assert.ok(finalSystem.includes(task.findingText), 'final request needs task findings');
    assert.ok(finalSystem.includes(latestMarker), 'final request needs latest communication');
    assert.ok(!finalSystem.includes(exemplarMarker), 'final request must not expose earlier exemplar');
    assert.ok(!finalSystem.includes(draftMarker), 'final request must not expose the initial draft');
    assert.ok(!finalSystem.includes(firstRoundMarker), 'final request must not expose round-one communication');
    assert.ok(finalSystem.includes('control=on'), 'final request must expose active control');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
