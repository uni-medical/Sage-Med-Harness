const EMOTION_AWARE_MODE = 'emotion-aware';
const BASELINE_MODE = 'baseline';
const EMOTION_INPUT_TOOL_NAME = 'emotion-condition-input';
const EMOTION_SECTION_NAME = 'emotion-condition-control.context';
const DEFAULT_NEUTRAL_CONTEXT = 'neutral';
const DEFAULT_TONE_INSTRUCTION = 'Adjust response tone and phrasing to be supportive and appropriate.';

async function executeEmotionTool(ctx, assert, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: EMOTION_INPUT_TOOL_NAME,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execute must return results array');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + callId);
  return hit.result;
}

function sectionTextOf(assembled) {
  if (!assembled || !Array.isArray(assembled.sections)) return '';
  let text = '';
  for (const section of assembled.sections) {
    if (typeof section === 'string') {
      text += section + '\n';
    } else if (section && typeof section.text === 'string') {
      text += section.text + '\n';
    } else if (section && typeof section.content === 'string') {
      text += section.content + '\n';
    } else {
      text += JSON.stringify(section) + '\n';
    }
  }
  return text;
}

function sectionKeysExcept(assembled, excludedName) {
  const keys = [];
  if (!assembled || !Array.isArray(assembled.sections)) return keys;
  for (const section of assembled.sections) {
    if (section && typeof section === 'object' && typeof section.name === 'string') {
      if (section.name !== excludedName) keys.push('name:' + section.name);
    } else if (typeof section === 'string') {
      if (section === excludedName) continue;
      if (section.trim() === '') continue;
      if (section.includes('Emotional context:')) continue;
      keys.push(section);
    } else if (section && typeof section === 'object') {
      if (typeof section.id === 'string' && section.id === excludedName) continue;
      if (typeof section.text === 'string' && section.text.includes('Emotional context:')) continue;
      keys.push(JSON.stringify(section));
    }
  }
  return keys;
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (_error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
  }
  return raw;
}

function systemTextFromResult(result) {
  let text = '';
  if (!result || !Array.isArray(result.requests)) return text;
  for (const request of result.requests) {
    if (!request || !Array.isArray(request.messages)) continue;
    for (const message of request.messages) {
      if (message && message.role === 'system') {
        text += JSON.stringify(message) + '\n';
      }
    }
  }
  return text;
}

function assertToolTurnEvent(result, assert, expectedMode) {
  assert.ok(result && Array.isArray(result.events), 'runTask must return events array');
  const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === EMOTION_INPUT_TOOL_NAME);
  assert.ok(call && call.data && call.data.callId, 'expected a tool/call event for ' + EMOTION_INPUT_TOOL_NAME);
  const message = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'expected a tool/result event linked by callId');
  assert.equal(message.isError === true, false, 'tool call must not return a protocol error');
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool result must decode to a business object');
  assert.equal(payload.recorded, true, 'tool should record the synthetic emotion condition input');
  assert.equal(payload.mode, expectedMode, 'tool should preserve the selected mode');
  return payload;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const invalidRaw = `anxious because synthetic-detail-${suffix}`;

  try {
    // Paper: an unparseable detector output must be discarded and replaced by neutral emotional context.
    const invalidCallId = `emotion-invalid-${suffix}`;
    const invalidItem = await executeEmotionTool(ctx, assert, invalidCallId, {
      rawEmotionOutput: invalidRaw,
      mode: EMOTION_AWARE_MODE
    });
    assert.equal(invalidItem.isError, false, invalidItem.error && invalidItem.error.message);
    assert.ok(invalidItem.value, 'invalid raw input must still be recorded so the fallback can run');
    assert.equal(invalidItem.value.recorded, true, 'invalid raw input should be accepted for neutral fallback');
    assert.equal(invalidItem.value.mode, EMOTION_AWARE_MODE, 'recorded mode should be emotion-aware');

    const invalidAssembled = await ctx.systemPrompt.assemble({});
    assert.ok(Array.isArray(invalidAssembled.sections), 'assemble must expose sections array');
    const invalidText = sectionTextOf(invalidAssembled);
    assert.ok(invalidText.includes('Emotional context: ' + DEFAULT_NEUTRAL_CONTEXT), 'emotion-aware invalid output must fall back to neutral context');
    assert.equal(invalidText.includes(invalidRaw), false, 'the invalid raw output must not be echoed into the prompt');
    assert.equal(invalidText.includes('Emotional context: anxious'), false, 'the invalid raw output must not become an anxious condition');
    assert.equal(invalidText.includes('anxious'), false, 'the invalid raw emotion term must not enter the prompt as a condition');

    // Paper: a valid single emotion is injected with supportive/appropriate tone guidance.
    const validCallId = `emotion-valid-${suffix}`;
    const validItem = await executeEmotionTool(ctx, assert, validCallId, {
      rawEmotionOutput: 'anxious',
      mode: EMOTION_AWARE_MODE
    });
    assert.equal(validItem.isError, false, validItem.error && validItem.error.message);
    assert.ok(validItem.value, 'valid emotion input must produce a value');
    assert.equal(validItem.value.recorded, true, 'valid single emotion should be recorded');
    assert.equal(validItem.value.mode, EMOTION_AWARE_MODE, 'recorded mode should be emotion-aware');

    const awareAssembled = await ctx.systemPrompt.assemble({});
    assert.ok(Array.isArray(awareAssembled.sections), 'assemble must expose sections array');
    const awareText = sectionTextOf(awareAssembled);
    assert.ok(awareText.includes('Emotional context: anxious'), 'emotion-aware valid output must inject the detected emotion');
    assert.ok(awareText.includes(DEFAULT_TONE_INSTRUCTION), 'emotion-aware valid output must inject supportive tone and phrasing guidance');
    assert.equal(awareText.includes('Emotional context: ' + DEFAULT_NEUTRAL_CONTEXT), false, 'valid emotion output must not use the neutral fallback');

    // Paper: baseline uses an identical prompt structure with all emotion content removed.
    const baseCallId = `emotion-baseline-${suffix}`;
    const baseItem = await executeEmotionTool(ctx, assert, baseCallId, {
      rawEmotionOutput: 'anxious',
      mode: BASELINE_MODE
    });
    assert.equal(baseItem.isError, false, baseItem.error && baseItem.error.message);
    assert.ok(baseItem.value, 'baseline input must produce a value');
    assert.equal(baseItem.value.recorded, true, 'baseline input should be accepted while suppressing emotion content');
    assert.equal(baseItem.value.mode, BASELINE_MODE, 'recorded mode should be baseline');

    const baseAssembled = await ctx.systemPrompt.assemble({});
    assert.ok(Array.isArray(baseAssembled.sections), 'assemble must expose sections array');
    const baseText = sectionTextOf(baseAssembled);
    assert.equal(baseText.includes('Emotional context:'), false, 'baseline prompt must not contain the emotion context block');
    assert.equal(baseText.includes('anxious'), false, 'baseline prompt must not carry an emotion value');
    assert.equal(baseText.includes(DEFAULT_TONE_INSTRUCTION), false, 'baseline prompt must not carry the emotion tone instruction');

    const awareOtherSections = sectionKeysExcept(awareAssembled, EMOTION_SECTION_NAME);
    const baseOtherSections = sectionKeysExcept(baseAssembled, EMOTION_SECTION_NAME);
    assert.equal(JSON.stringify(awareOtherSections), JSON.stringify(baseOtherSections), 'modes must share all non-emotion prompt structure');

    // Boundary: the registered tool schema must reject an unsupported mode.
    const badModeCallId = `emotion-bad-mode-${suffix}`;
    const badModeItem = await executeEmotionTool(ctx, assert, badModeCallId, {
      rawEmotionOutput: 'anxious',
      mode: 'synthetic-invalid-mode-' + suffix
    });
    assert.equal(badModeItem.isError, true, 'an unsupported mode must be rejected as a tool error');
    assert.ok(badModeItem.error, 'rejected unsupported mode must include an error');
  } finally {
    try {
      const cleanupCallId = `emotion-cleanup-${suffix}`;
      await executeEmotionTool(ctx, assert, cleanupCallId, {
        rawEmotionOutput: '',
        mode: BASELINE_MODE
      });
    } catch (_error) {
      // Return the shared default session slot to baseline when possible.
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const invalidRaw = `anxious because synthetic-turn-detail-${suffix}`;

  // Real turn: valid emotion-aware condition must reach the subsequent generation prompt.
  const awareResult = await runTask({
    prompt: `Synthetic consultation ${suffix}: record the supplied abstract emotion condition using the emoition-condition-input tool, then finish.`,
    responses: [
      {
        tool: EMOTION_INPUT_TOOL_NAME,
        arguments: {
          rawEmotionOutput: 'anxious',
          mode: EMOTION_AWARE_MODE
        }
      },
      'Synthetic completion.'
    ]
  });
  assert.ok(awareResult && Array.isArray(awareResult.requests), 'runTask must return requests array');
  assert.ok(awareResult.requests.length >= 2, 'tool turn must produce at least two model requests');
  assertToolTurnEvent(awareResult, assert, EMOTION_AWARE_MODE);
  const awareSystemText = systemTextFromResult(awareResult);
  assert.ok(awareSystemText.length > 0, 'real turn must include system prompt messages');
  assert.ok(awareSystemText.includes('Emotional context: anxious'), 'real aware turn must expose the detected emotion in the system prompt');
  assert.ok(awareSystemText.includes(DEFAULT_TONE_INSTRUCTION), 'real aware turn must expose supportive tone and phrasing guidance');
  assert.equal(awareSystemText.includes('Emotional context: ' + DEFAULT_NEUTRAL_CONTEXT), false, 'real aware turn must not use neutral fallback for a valid emotion');

  // Real turn boundary: invalid detector output must fall back to neutral context.
  const invalidResult = await runTask({
    prompt: `Synthetic consultation ${suffix}: record the supplied abstract emotion condition using the emoition-condition-input tool, then finish.`,
    responses: [
      {
        tool: EMOTION_INPUT_TOOL_NAME,
        arguments: {
          rawEmotionOutput: invalidRaw,
          mode: EMOTION_AWARE_MODE
        }
      },
      'Synthetic completion.'
    ]
  });
  assert.ok(invalidResult && Array.isArray(invalidResult.requests), 'runTask must return requests array');
  assert.ok(invalidResult.requests.length >= 2, 'tool turn must produce at least two model requests');
  assertToolTurnEvent(invalidResult, assert, EMOTION_AWARE_MODE);
  const invalidSystemText = systemTextFromResult(invalidResult);
  assert.ok(invalidSystemText.length > 0, 'real turn must include system prompt messages');
  assert.ok(invalidSystemText.includes('Emotional context: ' + DEFAULT_NEUTRAL_CONTEXT), 'real aware turn with invalid output must expose neutral context');
  assert.equal(invalidSystemText.includes(invalidRaw), false, 'real turn must discard the invalid raw string');
  assert.equal(invalidSystemText.includes('anxious'), false, 'real turn must not treat invalid output as an anxious condition');

  // Real turn: baseline mode must suppress all emotion values, references, and tone instructions.
  const baseResult = await runTask({
    prompt: `Synthetic consultation ${suffix}: record the supplied abstract emotion condition using the emoition-condition-input tool, then finish.`,
    responses: [
      {
        tool: EMOTION_INPUT_TOOL_NAME,
        arguments: {
          rawEmotionOutput: 'anxious',
          mode: BASELINE_MODE
        }
      },
      'Synthetic completion.'
    ]
  });
  assert.ok(baseResult && Array.isArray(baseResult.requests), 'runTask must return requests array');
  assert.ok(baseResult.requests.length >= 2, 'tool turn must produce at least two model requests');
  assertToolTurnEvent(baseResult, assert, BASELINE_MODE);
  const baseSystemText = systemTextFromResult(baseResult);
  assert.ok(baseSystemText.length > 0, 'real turn must include system prompt messages');
  assert.equal(baseSystemText.includes('Emotional context:'), false, 'real baseline turn must not expose an emotion context block');
  assert.equal(baseSystemText.includes('anxious'), false, 'real baseline turn must not expose any emotion value');
  assert.equal(baseSystemText.includes(DEFAULT_TONE_INSTRUCTION), false, 'real baseline turn must not expose emotion tone instructions');
}
