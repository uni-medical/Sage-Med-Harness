function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

function contentText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts = [];
    for (const part of raw) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join(' ');
  }
  if (raw && typeof raw.content === 'string') return raw.content;
  if (raw && Array.isArray(raw.content)) return contentText(raw.content);
  return '';
}

function rejectionTextFromItem(item) {
  if (!item) return '';
  if (item.isError === true) {
    const errorValue = item.error;
    if (typeof errorValue === 'string') return errorValue;
    if (errorValue && typeof errorValue.message === 'string') return errorValue.message;
    if (errorValue) {
      try {
        return JSON.stringify(errorValue);
      } catch (error) {
        return String(errorValue);
      }
    }
    return '';
  }
  if (isPlainObject(item.value) && item.value.accepted === false) {
    return String(item.value.reason ?? '');
  }
  return '';
}

function rejectionTextFromMessage(message) {
  if (!message) return '';
  const parts = [];
  if (message.isError === true) {
    const errorValue = message.error;
    if (typeof errorValue === 'string') parts.push(errorValue);
    else if (errorValue && typeof errorValue.message === 'string') parts.push(errorValue.message);
    else if (errorValue !== undefined && errorValue !== null) {
      try {
        parts.push(JSON.stringify(errorValue));
      } catch (error) {
        parts.push(String(errorValue));
      }
    }
  }
  const rawText = contentText(message.content);
  if (rawText.length > 0) parts.push(rawText);
  const decoded = unwrap(message.content);
  if (isPlainObject(decoded) && decoded.accepted === false) {
    parts.push(String(decoded.reason ?? ''));
  }
  if (typeof decoded === 'string') parts.push(decoded);
  return parts.join(' ');
}

function isRejectedMessage(message, decoded) {
  if (!message) return false;
  if (message.isError === true) return true;
  if (isPlainObject(decoded) && decoded.accepted === false) return true;
  return contentText(message.content).includes('forward denied');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const processTool = 'medagentsbench-postprocess-format-hallucination-filter';
  const forwardTool = 'medagentsbench-dialog-forward';
  const runId = String(globalThis.crypto.randomUUID());
  const format = 'agentclinic-dialog-' + runId;
  const marked = 'HALLUC-' + runId;
  const phantom = 'PHANTOM-' + runId;
  const safeOne = 'SAFE1-' + runId;
  const safeTwo = 'SAFE2-' + runId;
  const hitFlagId = 'hit-' + runId;
  const absentFlagId = 'absent-' + runId;
  const rawOutput = 'Lead ' + safeOne + '; ' + marked + '; ' + safeTwo + '.';
  const expectedText = 'Lead ' + safeOne + '; ; ' + safeTwo + '.';

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must return an array');
  assert.ok(definitions.some(item => item && item.name === processTool), 'postprocess tool is not registered');
  assert.ok(definitions.some(item => item && item.name === forwardTool), 'guarded forward tool is not registered');

  const processCallId = 'process-' + runId;
  const processBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: processCallId,
      name: processTool,
      arguments: JSON.stringify({
        rawOutput: rawOutput,
        formatSchema: { format: format, role: 'doctor' },
        hallucinationFlags: [
          { id: hitFlagId, text: marked },
          { id: absentFlagId, text: phantom }
        ]
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(processBatch && Array.isArray(processBatch.results), 'process batch results are missing');
  const processHit = processBatch.results.find(item => item.callId === processCallId);
  assert.ok(processHit, 'process tool result is missing');
  const processItem = processHit.result;
  assert.ok(processItem, 'process tool result item is missing');
  assert.equal(processItem.isError, false, processItem.error && processItem.error.message ? processItem.error.message : 'postprocess tool failed');

  const processed = processItem.value;
  assert.ok(isPlainObject(processed), 'processed tool value must be an object');
  const formatted = processed.formattedDialogOutput;
  const status = processed.blockedItemStatus;
  assert.ok(isPlainObject(formatted), 'formattedDialogOutput must be an object');
  assert.ok(isPlainObject(status), 'blockedItemStatus must be an object');
  assert.equal(formatted.format, format);
  assert.ok(Array.isArray(formatted.turns), 'formattedDialogOutput.turns must be an array');
  assert.equal(formatted.turns.length, 1);
  assert.equal(formatted.turns[0].role, 'doctor');
  assert.equal(formatted.turns[0].text, expectedText);
  assert.equal(formatted.turns[0].text.includes(marked), false);
  assert.equal(formatted.turns[0].text.includes(safeOne), true);
  assert.equal(formatted.turns[0].text.includes(safeTwo), true);
  assert.equal(status.anyBlocked, true);
  assert.ok(Array.isArray(status.items), 'blockedItemStatus.items must be an array');
  assert.equal(status.items.length, 2);
  const hitStatus = status.items.find(item => item && item.id === hitFlagId);
  const absentStatus = status.items.find(item => item && item.id === absentFlagId);
  assert.ok(hitStatus, 'marked flag status is missing');
  assert.ok(absentStatus, 'absent flag status is missing');
  assert.equal(hitStatus.blocked, true);
  assert.equal(hitStatus.hits, 1);
  assert.equal(absentStatus.blocked, false);
  assert.equal(absentStatus.hits, 0);
  assert.equal(typeof processed.forwardToken, 'string');
  assert.ok(processed.forwardToken.length > 0, 'forwardToken must be non-empty');

  const allowCallId = 'allow-' + runId;
  const allowBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: allowCallId,
      name: forwardTool,
      arguments: JSON.stringify({
        forwardToken: processed.forwardToken,
        destination: 'patient-expression'
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(allowBatch && Array.isArray(allowBatch.results), 'allow batch results are missing');
  const allowHit = allowBatch.results.find(item => item.callId === allowCallId);
  assert.ok(allowHit, 'allow tool result is missing');
  const allowItem = allowHit.result;
  assert.ok(allowItem, 'allow tool result item is missing');
  assert.equal(allowItem.isError, false, allowItem.error && allowItem.error.message ? allowItem.error.message : 'guarded forward failed');
  const allowed = allowItem.value;
  assert.ok(isPlainObject(allowed), 'allowed forward value must be an object');
  assert.equal(allowed.accepted, true);
  assert.equal(allowed.destination, 'patient-expression');
  assert.equal(allowed.formattedDialogOutput.format, format);
  assert.equal(allowed.formattedDialogOutput.turns[0].role, 'doctor');
  assert.equal(allowed.formattedDialogOutput.turns[0].text, expectedText);
  assert.equal(allowed.formattedDialogOutput.turns[0].text.includes(marked), false);
  assert.equal(allowed.blockedItemStatus.anyBlocked, true);
  assert.equal(allowed.blockedItemStatus.items.find(item => item && item.id === hitFlagId).blocked, true);

  const noFlagCallId = 'noflag-' + runId;
  const noFlagRaw = 'Alfa ' + safeOne + ' and ' + marked + '.';
  const noFlagBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: noFlagCallId,
      name: processTool,
      arguments: JSON.stringify({
        rawOutput: noFlagRaw,
        formatSchema: { format: format, role: 'doctor' },
        hallucinationFlags: []
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(noFlagBatch && Array.isArray(noFlagBatch.results), 'no-flag batch results are missing');
  const noFlagHit = noFlagBatch.results.find(item => item.callId === noFlagCallId);
  assert.ok(noFlagHit, 'no-flag tool result is missing');
  const noFlagItem = noFlagHit.result;
  assert.ok(noFlagItem, 'no-flag tool result item is missing');
  assert.equal(noFlagItem.isError, false, noFlagItem.error && noFlagItem.error.message ? noFlagItem.error.message : 'no-flag postprocess failed');
  assert.equal(noFlagItem.value.formattedDialogOutput.turns[0].text, noFlagRaw);
  assert.equal(noFlagItem.value.blockedItemStatus.anyBlocked, false);
  assert.equal(noFlagItem.value.blockedItemStatus.items.length, 0);

  const missingCallId = 'deny-missing-' + runId;
  const missingBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: missingCallId,
      name: forwardTool,
      arguments: JSON.stringify({
        forwardToken: '',
        destination: 'diagnosis-basis'
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(missingBatch && Array.isArray(missingBatch.results), 'missing-token batch results are missing');
  const missingHit = missingBatch.results.find(item => item.callId === missingCallId);
  assert.ok(missingHit, 'missing-token tool result is missing');
  const missingItem = missingHit.result;
  assert.ok(missingItem, 'missing-token tool result item is missing');
  const missingReason = rejectionTextFromItem(missingItem);
  assert.ok(missingReason.includes('forward denied'), 'expected missing-token forward denial, got: ' + missingReason);

  const unknownCallId = 'deny-unknown-' + runId;
  const unknownBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: unknownCallId,
      name: forwardTool,
      arguments: JSON.stringify({
        forwardToken: 'never-issued-' + runId,
        destination: 'diagnosis-basis'
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(unknownBatch && Array.isArray(unknownBatch.results), 'unknown-token batch results are missing');
  const unknownHit = unknownBatch.results.find(item => item.callId === unknownCallId);
  assert.ok(unknownHit, 'unknown-token tool result is missing');
  const unknownItem = unknownHit.result;
  assert.ok(unknownItem, 'unknown-token tool result item is missing');
  const unknownReason = rejectionTextFromItem(unknownItem);
  assert.ok(unknownReason.includes('forward denied'), 'expected unknown-token forward denial, got: ' + unknownReason);

  const duplicateId = 'duplicate-' + runId;
  const badCallId = 'bad-' + runId;
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: processTool,
      arguments: JSON.stringify({
        rawOutput: 'x',
        formatSchema: { format: format, role: 'doctor' },
        hallucinationFlags: [
          { id: duplicateId, text: 'x' },
          { id: duplicateId, text: 'y' }
        ]
      })
    }],
    signal: new AbortController().signal
  });
  assert.ok(badBatch && Array.isArray(badBatch.results), 'bad batch results are missing');
  const badHit = badBatch.results.find(item => item.callId === badCallId);
  assert.ok(badHit, 'bad tool result is missing');
  const badItem = badHit.result;
  assert.ok(badItem, 'bad tool result item is missing');
  assert.equal(badItem.isError, true, 'duplicate hallucination flag ids must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const processTool = 'medagentsbench-postprocess-format-hallucination-filter';
  const forwardTool = 'medagentsbench-dialog-forward';
  const runId = String(globalThis.crypto.randomUUID());
  const format = 'agentclinic-dialog-' + runId;
  const marked = 'HALLUC-' + runId;
  const phantom = 'PHANTOM-' + runId;
  const safeOne = 'SAFE1-' + runId;
  const safeTwo = 'SAFE2-' + runId;
  const hitFlagId = 'hit-' + runId;
  const absentFlagId = 'absent-' + runId;
  const rawOutput = 'Lead ' + safeOne + '; ' + marked + '; ' + safeTwo + '.';
  const expectedText = 'Lead ' + safeOne + '; ; ' + safeTwo + '.';

  const first = await runTask({
    prompt: 'Postprocess the synthetic clinical dialog ' + runId + '.',
    responses: [
      {
        tool: processTool,
        arguments: {
          rawOutput: rawOutput,
          formatSchema: { format: format, role: 'doctor' },
          hallucinationFlags: [
            { id: hitFlagId, text: marked },
            { id: absentFlagId, text: phantom }
          ]
        }
      },
      'Completed postprocessing.'
    ]
  });
  assert.ok(first && Array.isArray(first.requests), 'first runTask requests are missing');
  assert.ok(first.requests.length >= 2, 'expected at least two first-turn requests');
  assert.ok(Array.isArray(first.events), 'first runTask events are missing');
  const processCall = first.events.find(event => event.type === 'tool/call' && event.data && event.data.name === processTool);
  assert.ok(processCall && processCall.data && processCall.data.callId, 'postprocess tool call event is missing');
  const processResultEvent = first.events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === processCall.data.callId);
  assert.ok(processResultEvent, 'postprocess tool result event is missing');
  const processMessage = processResultEvent.data.message;
  assert.notEqual(processMessage.isError, true, processMessage.error && processMessage.error.message ? processMessage.error.message : 'postprocess tool failed');
  const processedPayload = unwrap(processMessage.content);
  assert.ok(isPlainObject(processedPayload), 'decoded postprocess payload must be an object');
  assert.ok(isPlainObject(processedPayload.formattedDialogOutput), 'integration formattedDialogOutput must be an object');
  assert.ok(isPlainObject(processedPayload.blockedItemStatus), 'integration blockedItemStatus must be an object');
  assert.equal(processedPayload.formattedDialogOutput.format, format);
  assert.equal(processedPayload.formattedDialogOutput.turns.length, 1);
  assert.equal(processedPayload.formattedDialogOutput.turns[0].role, 'doctor');
  assert.equal(processedPayload.formattedDialogOutput.turns[0].text, expectedText);
  assert.equal(processedPayload.formattedDialogOutput.turns[0].text.includes(marked), false);
  assert.equal(processedPayload.formattedDialogOutput.turns[0].text.includes(safeOne), true);
  assert.equal(processedPayload.formattedDialogOutput.turns[0].text.includes(safeTwo), true);
  assert.equal(processedPayload.blockedItemStatus.anyBlocked, true);
  assert.equal(processedPayload.blockedItemStatus.items.length, 2);
  assert.equal(processedPayload.blockedItemStatus.items.find(item => item && item.id === hitFlagId).blocked, true);
  assert.equal(processedPayload.blockedItemStatus.items.find(item => item && item.id === hitFlagId).hits, 1);
  assert.equal(processedPayload.blockedItemStatus.items.find(item => item && item.id === absentFlagId).blocked, false);
  assert.equal(processedPayload.blockedItemStatus.items.find(item => item && item.id === absentFlagId).hits, 0);
  const token = processedPayload.forwardToken;
  assert.equal(typeof token, 'string');
  assert.ok(token.length > 0, 'integration forwardToken must be non-empty');

  const second = await runTask({
    prompt: 'Try guarded forwarding with a token from another session ' + runId + '.',
    responses: [
      {
        tool: forwardTool,
        arguments: {
          forwardToken: token,
          destination: 'patient-expression'
        }
      },
      'Forward attempt finished.'
    ]
  });
  assert.ok(second && Array.isArray(second.requests), 'second runTask requests are missing');
  assert.ok(second.requests.length >= 2, 'expected at least two second-turn requests');
  assert.ok(Array.isArray(second.events), 'second runTask events are missing');
  const forwardCall = second.events.find(event => event.type === 'tool/call' && event.data && event.data.name === forwardTool);
  assert.ok(forwardCall && forwardCall.data && forwardCall.data.callId, 'forward tool call event is missing');
  const forwardResultEvent = second.events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === forwardCall.data.callId);
  assert.ok(forwardResultEvent, 'forward tool result event is missing');
  const forwardMessage = forwardResultEvent.data.message;
  const forwardDecoded = unwrap(forwardMessage.content);
  const forwardReason = rejectionTextFromMessage(forwardMessage);
  assert.equal(isRejectedMessage(forwardMessage, forwardDecoded), true, 'cross-session forward must be rejected, got: ' + forwardReason);
  assert.ok(forwardReason.includes('forward denied'), 'missing cross-session forward denial reason: ' + forwardReason);
}
