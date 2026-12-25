export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const earlyId = 'rt_echoid_' + suffix;
  const earlyLabel = 'echocardia panel ' + suffix;
  const lateId = 'rt_latecardio_' + suffix;
  const lateLabel = 'latecardio finding ' + suffix;
  const ruleId = 'rt_rulepulmo_' + suffix;
  const ruleLabel = 'rulepulmo record ' + suffix;
  const aliasId = 'rt_aliasrenal_' + suffix;
  const aliasLabel = 'aliasrenal signal ' + suffix;
  const aliasAlt = 'bloodmarker assay ' + suffix;
  const ambAId = 'rt_ambiga_' + suffix;
  const ambBId = 'rt_ambigb_' + suffix;
  const ambLabel = 'ambig tissue ' + suffix;

  const catalogue = [
    { id: earlyId, label: earlyLabel },
    { id: lateId, label: lateLabel, availableFromRound: 3 },
    { id: ruleId, label: ruleLabel },
    { id: aliasId, label: aliasLabel, altNames: [aliasAlt] }
  ];

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions must return an array');
  const definition = definitions.find((entry) => entry && entry.name === TOOL_NAME);
  assert.ok(definition, 'registered tool missing: ' + TOOL_NAME);

  const beforePrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(!beforePrompt.includes(earlyId), 'fresh item must not appear before release');

  const validPacket = await callTool(ctx, assert, 'rt_valid_' + suffix, {
    requestText: 'Please provide ' + earlyLabel,
    availableItems: catalogue,
    roundAvailability: { currentRound: 3, rules: [] }
  });
  assert.equal(validPacket.isError, false, validPacket.error && validPacket.error.message ? validPacket.error.message : 'tool returned error');
  const valid = validPacket.value;
  assert.ok(valid && typeof valid === 'object', 'tool result value must be an object');
  assert.equal(valid.mapping.classification, 'released');
  assert.equal(valid.mapping.valid, true);
  assert.equal(valid.mapping.matchedItemId, earlyId);
  assert.equal(valid.mapping.releasedItemId, earlyId);
  assert.ok(Array.isArray(valid.releasedItems), 'releasedItems must be an array');
  assert.equal(valid.releasedItems.includes(earlyId), true);
  assert.equal(valid.redirectMessage, null);

  const afterValidPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterValidPrompt.includes(earlyId), 'released item ID must appear in assembled system prompt');
  assert.ok(!afterValidPrompt.includes(lateId), 'withheld item must not appear in assembled system prompt');

  const rulePacket = await callTool(ctx, assert, 'rt_rule_' + suffix, {
    requestText: 'Please provide ' + ruleLabel,
    availableItems: catalogue,
    roundAvailability: { currentRound: 2, rules: [{ itemId: ruleId, fromRound: 3 }] }
  });
  assert.equal(rulePacket.isError, false, rulePacket.error && rulePacket.error.message ? rulePacket.error.message : 'tool returned error');
  const ruleValue = rulePacket.value;
  assert.equal(ruleValue.mapping.classification, 'invalid');
  assert.equal(ruleValue.mapping.reason, 'not_available');
  assert.equal(ruleValue.mapping.matchedItemId, ruleId);
  assert.equal(ruleValue.mapping.availableFromRound, 3);
  assert.equal(ruleValue.mapping.releasedItemId, null);
  assert.equal(ruleValue.releasedItems.includes(ruleId), false);
  assert.equal(ruleValue.releasedItems.includes(earlyId), true);
  assert.equal(ruleValue.redirectMessage, null);

  const latePacket = await callTool(ctx, assert, 'rt_late_' + suffix, {
    requestText: 'Please provide ' + lateLabel,
    availableItems: catalogue,
    roundAvailability: { currentRound: 2, rules: [] }
  });
  assert.equal(latePacket.isError, false, latePacket.error && latePacket.error.message ? latePacket.error.message : 'tool returned error');
  const lateValue = latePacket.value;
  assert.equal(lateValue.mapping.classification, 'invalid');
  assert.equal(lateValue.mapping.reason, 'not_available');
  assert.equal(lateValue.mapping.matchedItemId, lateId);
  assert.equal(lateValue.mapping.availableFromRound, 3);
  assert.equal(lateValue.mapping.releasedItemId, null);
  assert.equal(lateValue.releasedItems.includes(lateId), false);

  const aliasPacket = await callTool(ctx, assert, 'rt_alias_' + suffix, {
    requestText: 'Please show ' + aliasAlt,
    availableItems: JSON.stringify(catalogue),
    roundAvailability: JSON.stringify({ currentRound: 1, rules: [] })
  });
  assert.equal(aliasPacket.isError, false, aliasPacket.error && aliasPacket.error.message ? aliasPacket.error.message : 'tool returned error');
  const aliasValue = aliasPacket.value;
  assert.equal(aliasValue.mapping.classification, 'released');
  assert.equal(aliasValue.mapping.matchedItemId, aliasId);
  assert.equal(aliasValue.mapping.releasedItemId, aliasId);
  assert.equal(aliasValue.releasedItems.includes(aliasId), true);
  assert.equal(aliasValue.releasedItems.includes(earlyId), true);

  const repeatPacket = await callTool(ctx, assert, 'rt_repeat_' + suffix, {
    requestText: 'Please provide ' + earlyLabel,
    availableItems: catalogue,
    roundAvailability: { currentRound: 3, rules: [] }
  });
  assert.equal(repeatPacket.isError, false, repeatPacket.error && repeatPacket.error.message ? repeatPacket.error.message : 'tool returned error');
  const repeatValue = repeatPacket.value;
  assert.equal(repeatValue.mapping.classification, 'released');
  assert.equal(repeatValue.mapping.alreadyReleased, true);
  assert.equal(repeatValue.releasedItems.filter((id) => id === earlyId).length, 1);

  const countBeforeSimilar = repeatValue.releasedItems.length;
  const similarPacket = await callTool(ctx, assert, 'rt_similar_' + suffix, {
    requestText: 'Please provide echocardia details',
    availableItems: catalogue,
    roundAvailability: { currentRound: 3, rules: [] }
  });
  assert.equal(similarPacket.isError, false, similarPacket.error && similarPacket.error.message ? similarPacket.error.message : 'tool returned error');
  const similarValue = similarPacket.value;
  assert.equal(similarValue.mapping.classification, 'redirect');
  assert.equal(similarValue.mapping.valid, false);
  assert.equal(similarValue.mapping.releasedItemId, null);
  assert.equal(similarValue.mapping.similarItemId, earlyId);
  assert.deepEqual(similarValue.mapping.similarItemIds, [earlyId]);
  assert.ok(typeof similarValue.mapping.redirectMessage === 'string');
  assert.ok(similarValue.mapping.redirectMessage.includes('similar only to'));
  assert.equal(similarValue.releasedItems.length, countBeforeSimilar);
  assert.equal(similarValue.releasedItems.includes(earlyId), true);

  const afterSimilarPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterSimilarPrompt.includes('similar only to'), 'redirect guidance must appear in assembled prompt');

  const noMatchPacket = await callTool(ctx, assert, 'rt_nomatch_' + suffix, {
    requestText: 'frobnix quasor',
    availableItems: catalogue,
    roundAvailability: { currentRound: 3, rules: [] }
  });
  assert.equal(noMatchPacket.isError, false, noMatchPacket.error && noMatchPacket.error.message ? noMatchPacket.error.message : 'tool returned error');
  const noMatchValue = noMatchPacket.value;
  assert.equal(noMatchValue.mapping.classification, 'invalid');
  assert.equal(noMatchValue.mapping.reason, 'no_match');
  assert.equal(noMatchValue.mapping.matchedItemId, null);
  assert.equal(noMatchValue.mapping.releasedItemId, null);
  assert.equal(noMatchValue.releasedItems.length, countBeforeSimilar);
  assert.equal(noMatchValue.redirectMessage, null);

  const afterNoMatchPrompt = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterNoMatchPrompt.includes(earlyId), 'existing released item must remain in prompt');
  assert.ok(!afterNoMatchPrompt.includes('similar only to'), 'stale redirect guidance must be cleared');

  const ambPacket = await callTool(ctx, assert, 'rt_amb_' + suffix, {
    requestText: ambLabel,
    availableItems: [
      { id: ambAId, label: ambLabel },
      { id: ambBId, label: ambLabel }
    ],
    roundAvailability: { currentRound: 1, rules: [] }
  });
  assert.equal(ambPacket.isError, false, ambPacket.error && ambPacket.error.message ? ambPacket.error.message : 'tool returned error');
  const ambValue = ambPacket.value;
  assert.equal(ambValue.mapping.classification, 'invalid');
  assert.equal(ambValue.mapping.reason, 'ambiguous_match');
  assert.equal(ambValue.mapping.matchedItemId, null);
  assert.deepEqual(ambValue.mapping.matchedItemIds, [ambAId, ambBId]);
  assert.equal(ambValue.releasedItems.includes(ambAId), false);
  assert.equal(ambValue.releasedItems.includes(ambBId), false);
  assert.equal(ambValue.releasedItems.length, countBeforeSimilar);

  const badPacket = await callTool(ctx, assert, 'rt_bad_' + suffix, {
    requestText: 'x',
    availableItems: 'not-json',
    roundAvailability: { currentRound: 1 }
  });
  assert.equal(badPacket.isError, true, 'malformed JSON arguments must be rejected');
  assert.ok(badPacket.error && typeof badPacket.error.message === 'string');
  assert.ok(badPacket.error.message.includes('valid JSON'));
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const earlyId = 'intg_echoid_' + suffix;
  const earlyLabel = 'echocardia panel ' + suffix;
  const lateId = 'intg_latecardio_' + suffix;
  const lateLabel = 'latecardio finding ' + suffix;

  const catalogue = [
    { id: earlyId, label: earlyLabel },
    { id: lateId, label: lateLabel, availableFromRound: 3 }
  ];

  const result = await runTask({
    prompt: 'Use the classification tool to request the synthetic echocardia item, then finish.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          requestText: 'Please provide ' + earlyLabel,
          availableItems: catalogue,
          roundAvailability: { currentRound: 3, rules: [] }
        }
      },
      'Completed.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask requests missing');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');
  assert.ok(Array.isArray(result.events), 'runTask events missing');

  const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
  assert.ok(call && call.data && call.data.callId, 'expected classification tool call event');

  const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  assert.ok(resultEvent, 'expected tool/result event for the tool call');

  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, message.error && message.error.message ? message.error.message : 'tool returned error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload must be an object');
  assert.ok(payload.mapping && typeof payload.mapping === 'object', 'decoded payload must contain mapping');
  assert.equal(payload.mapping.classification, 'released');
  assert.equal(payload.mapping.valid, true);
  assert.equal(payload.mapping.matchedItemId, earlyId);
  assert.equal(payload.mapping.releasedItemId, earlyId);
  assert.ok(Array.isArray(payload.releasedItems), 'payload releasedItems must be an array');
  assert.equal(payload.releasedItems.includes(earlyId), true);
  assert.equal(payload.redirectMessage, null);

  const initialMessages = JSON.stringify(result.requests[0].messages);
  assert.ok(!initialMessages.includes(earlyId), 'item must not appear before release in the task');

  const lastMessages = JSON.stringify(result.requests[result.requests.length - 1].messages);
  assert.ok(lastMessages.includes('Released standardized case information item IDs:'), 'released state must appear in a subsequent assembled prompt');
  assert.ok(lastMessages.includes(earlyId), 'released item ID must appear in a subsequent assembled prompt');
}

async function callTool(ctx, assert, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result missing for ' + callId);
  assert.ok(hit.result, 'tool result envelope missing for ' + callId);
  return hit.result;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

const TOOL_NAME = 'medInformationRequest_classify';
