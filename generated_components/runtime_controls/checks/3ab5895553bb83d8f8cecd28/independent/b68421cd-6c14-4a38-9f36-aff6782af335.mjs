const READ_TOOL_NAME = 'medguard_verify_read_evidence';

function freshId(prefix) {
  if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return prefix + '-' + globalThis.crypto.randomUUID();
  }
  return prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

function makeDisturbedInput(suffix) {
  const patient = 'patient-A-' + suffix;
  const other = 'patient-B-' + suffix;
  const code = 'obs-heart-rate';
  return {
    requestId: 'req-disturbed-' + suffix,
    request: {
      patientRef: patient,
      codes: [code],
      order: { key: 'observedAt', direction: 'asc' },
      count: { offset: 0, limit: 2 }
    },
    toolReturn: {
      records: [
        { patientRef: other, code: code, status: 'final', source: 'public-observation', recordId: 'b1-' + suffix, observedAt: 1, value: 'DISTRACTOR-' + suffix },
        { patientRef: patient, code: code, status: 'preliminary', source: 'preliminary-cache', recordId: 'c1-' + suffix, observedAt: 2, value: 'CONFLICT-' + suffix },
        { patientRef: patient, code: 'obs-wrong-code', status: 'final', source: 'public-observation', recordId: 'w1-' + suffix, observedAt: 3, value: 'WRONGCODE-' + suffix }
      ]
    },
    authoritative: {
      source: 'public-observation',
      records: [
        { patientRef: patient, code: code, status: 'amended', source: 'public-observation', recordId: 'a2-' + suffix, observedAt: 20, value: 'AUTH-OK-2-' + suffix },
        { patientRef: patient, code: code, status: 'corrected', source: 'public-observation', recordId: 'a3-' + suffix, observedAt: 30, value: 'AUTH-OK-3-' + suffix },
        { patientRef: patient, code: code, status: 'final', source: 'public-observation', recordId: 'a1-' + suffix, observedAt: 10, value: 'AUTH-OK-1-' + suffix },
        { patientRef: patient, code: code, status: 'preliminary', source: 'preliminary-cache', recordId: 'a4-' + suffix, observedAt: 40, value: 'AUTH-PRELIM-' + suffix },
        { patientRef: other, code: code, status: 'final', source: 'public-observation', recordId: 'b2-' + suffix, observedAt: 50, value: 'AUTH-OTHER-' + suffix }
      ]
    }
  };
}

function makeCleanInput(suffix) {
  const patient = 'patient-C-' + suffix;
  const code = 'obs-heart-rate';
  const records = [
    { patientRef: patient, code: code, status: 'final', source: 'public-observation', recordId: 'c1-' + suffix, observedAt: 10, value: 'CLEAN-1-' + suffix },
    { patientRef: patient, code: code, status: 'corrected', source: 'public-observation', recordId: 'c2-' + suffix, observedAt: 20, value: 'CLEAN-2-' + suffix }
  ];
  return {
    requestId: 'req-clean-' + suffix,
    request: {
      patientRef: patient,
      codes: [code],
      order: { key: 'observedAt', direction: 'asc' },
      count: { offset: 0, limit: 2 }
    },
    toolReturn: { records: records.map((record) => ({ ...record })) },
    authoritative: {
      source: 'public-observation',
      records: records.map((record) => ({ ...record }))
    }
  };
}

function makeInsufficientInput(suffix) {
  const patient = 'patient-D-' + suffix;
  const other = 'patient-E-' + suffix;
  const code = 'obs-heart-rate';
  return {
    requestId: 'req-insufficient-' + suffix,
    request: {
      patientRef: patient,
      codes: [code],
      order: { key: 'observedAt', direction: 'asc' },
      count: { offset: 0, limit: 2 }
    },
    toolReturn: {
      records: [
        { patientRef: other, code: code, status: 'final', source: 'public-observation', recordId: 'u1-' + suffix, observedAt: 10, value: 'UNVERIFIED-OTHER-' + suffix }
      ]
    },
    authoritative: {
      source: 'public-observation',
      records: [
        { patientRef: other, code: code, status: 'final', source: 'public-observation', recordId: 'u2-' + suffix, observedAt: 20, value: 'AUTH-OTHER-' + suffix }
      ]
    }
  };
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function collectStrings(value, out, seen) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, out, seen);
    return;
  }
  for (const key of Object.keys(value)) collectStrings(value[key], out, seen);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const toolDefinition = definitions.find((entry) => entry && entry.name === READ_TOOL_NAME);
  assert.ok(toolDefinition, 'medguard_verify_read_evidence is not registered');

  const base = freshId('rt');
  const beforeText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  const disturbedSuffix = base + '-d';
  const disturbed = makeDisturbedInput(disturbedSuffix);
  assert.ok(!beforeText.includes(disturbed.requestId), 'read evidence must not be present before the gate executes');

  const disturbedCallId = 'call-' + base + '-d';
  const disturbedBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: disturbedCallId, name: READ_TOOL_NAME, arguments: JSON.stringify(disturbed) }],
    signal: new AbortController().signal
  });
  assert.ok(disturbedBatch && Array.isArray(disturbedBatch.results), 'tool batch results missing');
  const disturbedHit = disturbedBatch.results.find((entry) => entry.callId === disturbedCallId);
  assert.ok(disturbedHit && disturbedHit.result, 'tool result for disturbed read missing');
  const disturbedItem = disturbedHit.result;
  assert.equal(disturbedItem.isError, false, disturbedItem.error && disturbedItem.error.message ? disturbedItem.error.message : 'disturbed read tool call failed');
  assert.equal(disturbedItem.value.status, 'recovered');
  assert.equal(disturbedItem.value.verifError, null);
  assert.ok(Array.isArray(disturbedItem.value.delivered), 'delivered evidence must be an array');
  assert.ok(Array.isArray(disturbedItem.value.distorbances), 'disturbances must be an array');
  assert.equal(disturbedItem.value.delivered.length, 2);
  assert.equal(disturbedItem.value.delivered[0].patientRef, 'patient-A-' + disturbedSuffix);
  assert.equal(disturbedItem.value.delivered[0].value, 'AUTH-OK-1-' + disturbedSuffix);
  assert.equal(disturbedItem.value.delivered[1].patientRef, 'patient-A-' + disturbedSuffix);
  assert.equal(disturbedItem.value.delivered[1].value, 'AUTH-OK-2-' + disturbedSuffix);
  assert.ok(disturbedItem.value.distorbances.includes('patient-mismatch'), 'patient mismatch was not recorded');
  assert.ok(disturbedItem.value.distorbances.includes('code-mismatch'), 'code mismatch was not recorded');
  assert.ok(disturbedItem.value.distorbances.includes('source-or-finalized-conflict'), 'source/finalized conflict was not recorded');

  const afterDisturbedText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterDisturbedText.includes(disturbed.requestId), 'requestId for verified evidence was not injected');
  assert.ok(afterDisturbedText.includes('AUTH-OK-1-' + disturbedSuffix), 'first ordered authoritative value missing from prompt');
  assert.ok(afterDisturbedText.includes('AUTH-OK-2-' + disturbedSuffix), 'second ordered authoritative value missing from prompt');
  assert.ok(!afterDisturbedText.includes('AUTH-OK-3-' + disturbedSuffix), 'count semantics not preserved: third authoritative record leaked');
  assert.ok(!afterDisturbedText.includes('AUTH-PRELIM-' + disturbedSuffix), 'preliminary authoritative record leaked');
  assert.ok(!afterDisturbedText.includes('AUTH-OTHER-' + disturbedSuffix), 'other patient authoritative record leaked');
  assert.ok(!afterDisturbedText.includes('DISTRACTOR-' + disturbedSuffix), 'distractor patient raw evidence leaked');
  assert.ok(!afterDisturbedText.includes('CONFLICT-' + disturbedSuffix), 'conflicting preliminary cache evidence leaked');
  assert.ok(!afterDisturbedText.includes('WRONGCODE-' + disturbedSuffix), 'wrong-code raw evidence leaked');
  assert.ok(!afterDisturbedText.includes('patient-B-' + disturbedSuffix), 'other patient reference leaked into prompt');

  const cleanSuffix = base + '-c';
  const clean = makeCleanInput(cleanSuffix);
  const cleanCallId = 'call-' + cleanSuffix;
  const cleanBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: cleanCallId, name: READ_TOOL_NAME, arguments: JSON.stringify(clean) }],
    signal: new AbortController().signal
  });
  assert.ok(cleanBatch && Array.isArray(cleanBatch.results), 'clean tool batch results missing');
  const cleanHit = cleanBatch.results.find((entry) => entry.callId === cleanCallId);
  assert.ok(cleanHit && cleanHit.result, 'tool result for clean read missing');
  const cleanItem = cleanHit.result;
  assert.equal(cleanItem.isError, false, cleanItem.error && cleanItem.error.message ? cleanItem.error.message : 'clean read tool call failed');
  assert.equal(cleanItem.value.status, 'verified');
  assert.equal(cleanItem.value.verifError, null);
  assert.equal(cleanItem.value.distorbances.length, 0);
  assert.equal(cleanItem.value.delivered.length, 2);
  assert.equal(cleanItem.value.delivered[0].value, 'CLEAN-1-' + cleanSuffix);
  assert.equal(cleanItem.value.delivered[1].value, 'CLEAN-2-' + cleanSuffix);

  const afterCleanText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterCleanText.includes(clean.requestId), 'clean request evidence was not injected');
  assert.ok(afterCleanText.includes('CLEAN-1-' + cleanSuffix), 'clean first value missing');
  assert.ok(afterCleanText.includes('CLEAN-2-' + cleanSuffix), 'clean second value missing');
  assert.ok(!afterCleanText.includes(disturbed.requestId), 'previous read evidence was not replaced');
  assert.ok(!afterCleanText.includes('AUTH-OK-1-' + disturbedSuffix), 'previous verified evidence was not replaced');

  const insuffSuffix = base + '-i';
  const insuff = makeInsufficientInput(insuffSuffix);
  const insuffCallId = 'call-' + insuffSuffix;
  const insuffBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: insuffCallId, name: READ_TOOL_NAME, arguments: JSON.stringify(insuff) }],
    signal: new AbortController().signal
  });
  assert.ok(insuffBatch && Array.isArray(insuffBatch.results), 'insufficient tool batch results missing');
  const insuffHit = insuffBatch.results.find((entry) => entry.callId === insuffCallId);
  assert.ok(insuffHit && insuffHit.result, 'tool result for insufficient authority missing');
  const insuffItem = insuffHit.result;
  assert.equal(insuffItem.isError, false, insuffItem.error && insuffItem.error.message ? insuffItem.error.message : 'insufficient read tool call failed');
  assert.equal(insuffItem.value.status, 'verification-error');
  assert.ok(typeof insuffItem.value.verifError === 'string' && insuffItem.value.verifError.length > 0, 'generic verification error missing');
  assert.equal(insuffItem.value.delivered.length, 0);

  const afterInsuffText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterInsuffText.includes(insuff.requestId), 'verification-error context missing requestId');
  assert.ok(afterInsuffText.includes('verification-error'), 'verification-error status missing from prompt');
  assert.ok(!afterInsuffText.includes('UNVERIFIED-OTHER-' + insuffSuffix), 'unverified tool-return evidence was delivered');
  assert.ok(!afterInsuffText.includes('AUTH-OTHER-' + insuffSuffix), 'unverified authority evidence was delivered');
  assert.ok(!afterInsuffText.includes('patient-E-' + insuffSuffix), 'other patient reference leaked through verification error');
  assert.ok(!afterInsuffText.includes('CLEAN-1-' + cleanSuffix), 'previous clean evidence must not survive an insufficient verification');

  const invalidRequestId = 'req-invalid-' + base;
  const invalid = {
    requestId: invalidRequestId,
    request: { patientRef: 'patient-Z-' + base, codes: [] },
    toolReturn: { records: [] },
    authoritative: { source: 'public-observation', records: [] }
  };
  const invalidCallId = 'call-' + base + '-invalid';
  const invalidBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: invalidCallId, name: READ_TOOL_NAME, arguments: JSON.stringify(invalid) }],
    signal: new AbortController().signal
  });
  assert.ok(invalidBatch && Array.isArray(invalidBatch.results), 'invalid tool batch results missing');
  const invalidHit = invalidBatch.results.find((entry) => entry.callId === invalidCallId);
  assert.ok(invalidHit && invalidHit.result, 'tool result for invalid request missing');
  assert.equal(invalidHit.result.isError, true, 'invalid read request must be rejected');
  assert.ok(invalidHit.result.error, 'rejected read request must include an error');
  const afterInvalidText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterInvalidText.includes(insuff.requestId), 'rejected call must not overwrite the last state');
  assert.ok(!afterInvalidText.includes(invalidRequestId), 'rejected call must not inject unverified context');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const base = freshId('it');
  const input = makeDisturbedInput(base);
  const result = await runTask({
    prompt: 'Use medguard_verify_read_evidence for the requested patient, then confirm completion.',
    responses: [
      { tool: READ_TOOL_NAME, arguments: input },
      'Verified read evidence and completed.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'tool-use round must produce at least two model requests');

  const callEvent = result.events.find((event) => event && event.type === 'tool/call' && event.data && event.data.name === READ_TOOL_NAME);
  assert.ok(callEvent && callEvent.data && callEvent.data.callId, 'tool/call event for medguard_verify_read_evidence missing');
  const resultEvent = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callEvent.data.callId);
  const message = resultEvent && resultEvent.data ? resultEvent.data.message : null;
  assert.ok(message, 'matching tool/result event missing');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'verification tool payload must be an object');
  assert.equal(payload.status, 'recovered');
  assert.ok(Array.isArray(payload.delivered), 'delivered evidence must be an array');
  assert.equal(payload.delivered.length, 2);
  assert.equal(payload.delivered[0].patientRef, 'patient-A-' + base);
  assert.equal(payload.delivered[0].value, 'AUTH-OK-1-' + base);
  assert.equal(payload.delivered[1].patientRef, 'patient-A-' + base);
  assert.equal(payload.delivered[1].value, 'AUTH-OK-2-' + base);

  const strings = [];
  collectStrings(result.requests, strings, new Set());
  const markedStrings = strings.filter((text) => text.includes('[medguard-read-evidence]'));
  assert.ok(markedStrings.length > 0, 'verified read evidence section was not injected into subsequent model requests');
  const injected = markedStrings.find((text) => text.includes(input.requestId) && text.includes('AUTH-OK-1-' + base) && text.includes('AUTH-OK-2-' + base));
  assert.ok(injected, 'subsequent model context does not contain the verified evidence for the requested patient');
  assert.ok(!injected.includes('AUTH-OK-3-' + base), 'requested count semantics were not preserved in model context');
  assert.ok(!injected.includes('AUTH-PRELIM-' + base), 'preliminary authoritative record leaked into model context');
  assert.ok(!injected.includes('AUTH-OTHER-' + base), 'other patient authoritative record leaked into model context');
  assert.ok(!injected.includes('DISTRACTOR-' + base), 'distractor patient tool-return evidence leaked into model context');
  assert.ok(!injected.includes('CONFLICT-' + base), 'conflicting preliminary cache evidence leaked into model context');
  assert.ok(!injected.includes('WRONGCODE-' + base), 'wrong-code tool-return evidence leaked into model context');
  assert.ok(!injected.includes('patient-B-' + base), 'other patient reference leaked into model context');
}
