export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'bestValidationIncumbent_submit';
  const suffix = globalThis.crypto.randomUUID();
  const validationSet = 'synthetic-val-' + suffix;
  const targetFunction = 'synthetic-U-' + suffix;
  const altValidationSet = 'synthetic-val-alt-' + suffix;
  const altTargetFunction = 'synthetic-U-alt-' + suffix;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((entry) => entry && (entry.name === toolName || (entry.function && entry.function.name === toolName))),
    'expected registered tool ' + toolName
  );

  const c1 = { id: 'cand-1-' + suffix, rules: ['synthetic-resp-main'], semanticPreference: 0.1 };
  const c2 = { id: 'cand-2-' + suffix, rules: ['synthetic-cardio-main'], semanticPreference: 0.2 };
  const c3 = { id: 'cand-3-' + suffix, rules: ['synthetic-renal-low'], semanticPreference: 99 };
  const c4 = { id: 'cand-4-' + suffix, rules: ['synthetic-tie-high-semantic'], semanticPreference: 1000 };
  const c5 = { id: 'cand-5-' + suffix, rules: ['synthetic-missing-config'], semanticPreference: 2000 };

  const first = await executeTool(ctx, assert, toolName, {
    candidate: c1,
    utility: 0.41,
    validationSet,
    targetFunction
  }, 'runtime-first');
  assert.equal(first.isError, false, first.error?.message);
  assert.equal(first.value.accepted, true);
  assert.equal(first.value.replaced, true);
  assert.equal(first.value.reason, 'initial_incumbent');
  assert.equal(first.value.incumbent.candidate.id, c1.id);
  assert.equal(first.value.incumbent.utility, 0.41);

  const second = await executeTool(ctx, assert, toolName, {
    candidate: c2,
    utility: 0.73,
    validationSet,
    targetFunction
  }, 'runtime-second');
  assert.equal(second.isError, false, second.error?.message);
  assert.equal(second.value.accepted, true);
  assert.equal(second.value.replaced, true);
  assert.equal(second.value.reason, 'strictly_better');
  assert.equal(second.value.incumbent.candidate.id, c2.id);
  assert.equal(second.value.incumbent.utility, 0.73);

  const lower = await executeTool(ctx, assert, toolName, {
    candidate: c3,
    utility: 0.52,
    validationSet,
    targetFunction
  }, 'runtime-lower');
  assert.equal(lower.isError, false, lower.error?.message);
  assert.equal(lower.value.accepted, true);
  assert.equal(lower.value.replaced, false);
  assert.equal(lower.value.reason, 'not_better_kept_incumbent');
  assert.equal(lower.value.incumbent.candidate.id, c2.id);
  assert.equal(lower.value.incumbent.utility, 0.73);

  const tie = await executeTool(ctx, assert, toolName, {
    candidate: c4,
    utility: 0.73,
    validationSet,
    targetFunction
  }, 'runtime-tie');
  assert.equal(tie.isError, false, tie.error?.message);
  assert.equal(tie.value.accepted, true);
  assert.equal(tie.value.replaced, false);
  assert.equal(tie.value.reason, 'tie_kept_incumbent');
  assert.equal(tie.value.incumbent.candidate.id, c2.id);
  assert.ok(tie.value.incumbent.candidate.id !== c3.id, 'latest proposal must not replace the validation-best incumbent');
  assert.ok(tie.value.incumbent.candidate.id !== c4.id, 'higher semantic preference must not replace the validation-best incumbent');

  const assembledAfterTie = await ctx.systemPrompt.assemble({});
  const promptTextAfterTie = collectText(assembledAfterTie);
  assert.ok(promptTextAfterTie.includes('validationSet=' + validationSet), 'prompt must expose the active validation set');
  assert.ok(promptTextAfterTie.includes('targetFunction=' + targetFunction), 'prompt must expose the active target function');
  assert.ok(promptTextAfterTie.includes('utility=0.73'), 'prompt must expose the validation-best utility');
  assert.ok(promptTextAfterTie.includes(c2.id), 'prompt must contain the validation-best candidate');
  assert.ok(!promptTextAfterTie.includes(c1.id), 'replaced candidate must not remain in prompt');
  assert.ok(!promptTextAfterTie.includes(c3.id), 'lower-utility proposal must not appear as incumbent in prompt');
  assert.ok(!promptTextAfterTie.includes(c4.id), 'tied proposal must not appear as incumbent in prompt');

  const missingBoth = await executeTool(ctx, assert, toolName, {
    candidate: c5,
    utility: 0.99
  }, 'runtime-missing-both');
  assert.equal(missingBoth.isError, false, missingBoth.error?.message);
  assert.equal(missingBoth.value.accepted, false);
  assert.equal(missingBoth.value.replaced, false);
  assert.equal(missingBoth.value.reason, 'missing_config:validationSet,targetFunction');

  const missingTarget = await executeTool(ctx, assert, toolName, {
    candidate: c5,
    utility: 0.99,
    validationSet
  }, 'runtime-missing-target');
  assert.equal(missingTarget.isError, false, missingTarget.error?.message);
  assert.equal(missingTarget.value.accepted, false);
  assert.equal(missingTarget.value.replaced, false);
  assert.equal(missingTarget.value.reason, 'missing_config:targetFunction');

  const assembledAfterRejections = await ctx.systemPrompt.assemble({});
  const promptTextAfterRejections = collectText(assembledAfterRejections);
  assert.ok(promptTextAfterRejections.includes(c2.id), 'rejected calls must not alter the incumbent');
  assert.ok(!promptTextAfterRejections.includes(c5.id), 'rejected candidate must not enter incumbent state');

  const alt1 = { id: 'cand-alt-1-' + suffix, rules: ['synthetic-alt-a'] };
  const alt2 = { id: 'cand-alt-2-' + suffix, rules: ['synthetic-alt-b'], semanticPreference: 5000 };
  const altFirst = await executeTool(ctx, assert, toolName, {
    candidate: alt1,
    utility: 0.24,
    validationSet: altValidationSet,
    targetFunction: altTargetFunction
  }, 'runtime-alt-first');
  assert.equal(altFirst.isError, false, altFirst.error?.message);
  assert.equal(altFirst.value.accepted, true);
  assert.equal(altFirst.value.replaced, true);
  assert.equal(altFirst.value.reason, 'initial_incumbent');
  assert.equal(altFirst.value.incumbent.candidate.id, alt1.id);

  const altLower = await executeTool(ctx, assert, toolName, {
    candidate: alt2,
    utility: 0.10,
    validationSet: altValidationSet,
    targetFunction: altTargetFunction
  }, 'runtime-alt-lower');
  assert.equal(altLower.isError, false, altLower.error?.message);
  assert.equal(altLower.value.accepted, true);
  assert.equal(altLower.value.replaced, false);
  assert.equal(altLower.value.reason, 'not_better_kept_incumbent');
  assert.equal(altLower.value.incumbent.candidate.id, alt1.id);

  const assembledAfterAlt = await ctx.systemPrompt.assemble({});
  const promptTextAfterAlt = collectText(assembledAfterAlt);
  assert.ok(promptTextAfterAlt.includes('validationSet=' + validationSet), 'original policy incumbent must remain');
  assert.ok(promptTextAfterAlt.includes(c2.id), 'original policy best candidate must remain after alternate-policy updates');
  assert.ok(promptTextAfterAlt.includes('utility=0.73'), 'original policy utility must remain');
  assert.ok(promptTextAfterAlt.includes('validationSet=' + altValidationSet), 'alternate policy state must be separately visible');
  assert.ok(promptTextAfterAlt.includes('targetFunction=' + altTargetFunction), 'alternate policy target function must be separately visible');
  assert.ok(promptTextAfterAlt.includes(alt1.id), 'alternate policy incumbent must be visible');
  assert.ok(promptTextAfterAlt.includes('utility=0.24'), 'alternate policy utility must be visible');
  assert.ok(!promptTextAfterAlt.includes(alt2.id), 'alternate policy semantic preference must not replace incumbent');
  assert.ok(!promptTextAfterAlt.includes(c1.id), 'original replaced candidate must not reappear');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'bestValidationIncumbent_submit';
  const suffix = globalThis.crypto.randomUUID();
  const validationSet = 'synthetic-integ-val-' + suffix;
  const targetFunction = 'synthetic-integ-U-' + suffix;

  const c1 = { id: 'integ-c1-' + suffix, rules: ['synthetic-integ-resp'], semanticPreference: 0.1 };
  const c2 = { id: 'integ-c2-' + suffix, rules: ['synthetic-integ-cardio'], semanticPreference: 0.2 };
  const c3 = { id: 'integ-c3-' + suffix, rules: ['synthetic-integ-renal'], semanticPreference: 999 };
  const c4 = { id: 'integ-c4-' + suffix, rules: ['synthetic-integ-tie'], semanticPreference: 1000 };
  const c5 = { id: 'integ-c5-' + suffix, rules: ['synthetic-integ-missing'], semanticPreference: 2000 };

  const result = await runTask({
    prompt: 'Synthetic acceptance task: submit validation candidates and report the retained validation-best incumbent.',
    responses: [
      { tool: toolName, arguments: { candidate: c1, utility: 0.29, validationSet, targetFunction } },
      { tool: toolName, arguments: { candidate: c2, utility: 0.64, validationSet, targetFunction } },
      { tool: toolName, arguments: { candidate: c3, utility: 0.48, validationSet, targetFunction } },
      { tool: toolName, arguments: { candidate: c4, utility: 0.64, validationSet, targetFunction } },
      { tool: toolName, arguments: { candidate: c5, utility: 0.99 } },
      'Synthetic best-validation run complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
  assert.ok(result.requests.length >= 2, 'runTask must produce at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask must return an events array');

  const toolCalls = result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.equal(toolCalls.length, 5, 'expected five tool/call events for the scripted submissions');

  const outcomes = [];
  for (const call of toolCalls) {
    assert.ok(call.data.callId, 'tool/call event must expose callId');
    const resultEvent = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
    assert.ok(resultEvent, 'missing tool/result event for callId ' + call.data.callId);
    const message = resultEvent.data.message;
    assert.ok(message.isError !== true, 'tool protocol error: ' + (message.error && message.error.message ? message.error.message : ''));
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'unwrapped tool payload must be an object');
    outcomes.push(payload);
  }

  assert.equal(outcomes[0].accepted, true);
  assert.equal(outcomes[0].replaced, true);
  assert.equal(outcomes[0].reason, 'initial_incumbent');
  assert.equal(outcomes[0].incumbent.candidate.id, c1.id);
  assert.equal(outcomes[0].incumbent.utility, 0.29);

  assert.equal(outcomes[1].accepted, true);
  assert.equal(outcomes[1].replaced, true);
  assert.equal(outcomes[1].reason, 'strictly_better');
  assert.equal(outcomes[1].incumbent.candidate.id, c2.id);
  assert.equal(outcomes[1].incumbent.utility, 0.64);

  assert.equal(outcomes[2].accepted, true);
  assert.equal(outcomes[2].replaced, false);
  assert.equal(outcomes[2].reason, 'not_better_kept_incumbent');
  assert.equal(outcomes[2].incumbent.candidate.id, c2.id);
  assert.equal(outcomes[2].incumbent.utility, 0.64);
  assert.ok(outcomes[2].incumbent.candidate.id !== c3.id, 'lower utility with high semantic preference must not replace incumbent');

  assert.equal(outcomes[3].accepted, true);
  assert.equal(outcomes[3].replaced, false);
  assert.equal(outcomes[3].reason, 'tie_kept_incumbent');
  assert.equal(outcomes[3].incumbent.candidate.id, c2.id);
  assert.ok(outcomes[3].incumbent.candidate.id !== c4.id, 'tie must not replace incumbent');

  assert.equal(outcomes[4].accepted, false);
  assert.equal(outcomes[4].replaced, false);
  assert.equal(outcomes[4].reason, 'missing_config:validationSet,targetFunction');
}

async function executeTool(ctx, assert, name, args, label) {
  const callId = 'call-' + globalThis.crypto.randomUUID() + '-' + label;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be an array');
  const hit = batch.results.find((entry) => entry && entry.callId === callId);
  assert.ok(hit, 'tool result missing for call ' + callId);
  return hit.result;
}

function collectText(value, seen) {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return '';
  const visited = seen ?? new Set();
  if (visited.has(value)) return '';
  visited.add(value);

  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) {
      out += collectText(item, visited) + '\n';
    }
    return out;
  }

  if (value instanceof Map) {
    let out = '';
    for (const entry of value.values()) {
      out += collectText(entry, visited) + '\n';
    }
    return out;
  }

  let out = '';
  for (const key of Object.keys(value)) {
    out += collectText(value[key], visited) + '\n';
  }
  return out;
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0) {
    const first = raw[0];
    if (first && typeof first.text === 'string') {
      try { return JSON.parse(first.text); } catch (_error) { return raw; }
    }
    if (typeof first === 'string') {
      try { return JSON.parse(first); } catch (_error) { return raw; }
    }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0) {
    const first = raw.content[0];
    if (first && typeof first.text === 'string') {
      try { return JSON.parse(first.text); } catch (_error) { return raw; }
    }
    if (typeof first === 'string') {
      try { return JSON.parse(first); } catch (_error) { return raw; }
    }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch (_error) { return raw; }
  }
  return raw;
}
