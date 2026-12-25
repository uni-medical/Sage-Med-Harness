function collectText(value, out, seen) {
  if (value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, seen);
    return out;
  }
  for (const key of Object.keys(value)) {
    collectText(value[key], out, seen);
  }
  return out;
}

async function promptText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  return collectText(assembled, [], new Set()).join('\n');
}

async function rawToolResult(ctx, assert, toolName, payload) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(payload)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit);
  assert.ok(hit.result);
  return hit.result;
}

async function callTool(ctx, assert, toolName, payload) {
  const item = await rawToolResult(ctx, assert, toolName, payload);
  assert.equal(item.isError, false, item.error && item.error.message);
  return item.value;
}

function parseArgs(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return value !== null && typeof value === 'object' ? value : {};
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

function findToolOutcome(result, assert, toolName, sessionId) {
  const call = result.events.find(event => event.type === 'tool/call' && event.data && event.data.name === toolName && parseArgs(event.data.arguments).sessionId === sessionId);
  assert.ok(call && call.data && call.data.callId);
  const resultEvent = result.events.find(event => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
  const message = resultEvent && resultEvent.data && resultEvent.data.message;
  assert.ok(message);
  assert.notEqual(message.isError, true);
  return unwrap(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'calibrationMemoryWritebackSubmit';
  const runId = globalThis.crypto.randomUUID();

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions));
  assert.equal(definitions.some(def => def && (def.name === toolName || def === toolName)), true);

  const site = 'synthetic-site-' + runId;
  const evalSession = 'synthetic-evaluation-' + runId;
  const startSession = 'synthetic-start-' + runId;
  const calSessionA = 'synthetic-calibration-a-' + runId;
  const calSessionB = 'synthetic-calibration-b-' + runId;
  const readSession = 'synthetic-read-' + runId;

  const evalPattern = 'evaluation-pattern-' + runId;
  const startTracePattern = 'start-trace-pattern-' + runId;
  const patternA = 'institutional-pattern-a-' + runId;
  const patternB = 'institutional-pattern-b-' + runId;
  const observation = 'session-specific-observation-' + runId;
  const emptySitePattern = 'empty-site-pattern-' + runId;
  const readTracePattern = 'read-trace-pattern-' + runId;
  const unknownPattern = 'unknown-type-pattern-' + runId;
  const missingTypePattern = 'missing-type-pattern-' + runId;

  const baseline = await promptText(ctx);

  const evaluation = await callTool(ctx, assert, toolName, {
    sessionId: evalSession,
    phase: 'end',
    sessionType: 'evaluation',
    trace: [
      { transferable: true, site, pattern: evalPattern },
      { transferable: false, site, pattern: observation + '-evaluation' }
    ]
  });
  assert.equal(evaluation.action, 'writeback-suppressed');
  assert.deepEqual(evaluation.written, []);
  const afterEvaluation = await promptText(ctx);
  assert.equal(afterEvaluation, baseline);
  assert.equal(afterEvaluation.includes(evalPattern), false);

  const startResult = await callTool(ctx, assert, toolName, {
    sessionId: startSession,
    phase: 'start',
    sessionType: 'calibration',
    trace: [{ transferable: true, site, pattern: startTracePattern }]
  });
  assert.equal(startResult.action, 'read');
  assert.deepEqual(startResult.written, []);
  assert.equal(startResult.readOnly.some(entry => entry.pattern === startTracePattern), false);
  const afterStart = await promptText(ctx);
  assert.equal(afterStart, baseline);
  assert.equal(afterStart.includes(startTracePattern), false);

  const missingTrace = await callTool(ctx, assert, toolName, {
    sessionId: calSessionA,
    phase: 'end',
    sessionType: 'calibration'
  });
  assert.equal(missingTrace.action, 'rejected');
  assert.deepEqual(missingTrace.written, []);
  const afterRejected = await promptText(ctx);
  assert.equal(afterRejected, baseline);

  const calibrationA = await callTool(ctx, assert, toolName, {
    sessionId: calSessionA,
    phase: 'end',
    sessionType: 'calibration',
    trace: [
      { transferable: true, site, pattern: patternA },
      { transferable: true, site, pattern: patternA },
      { transferable: false, site, pattern: observation },
      { transferable: true, site: '   ', pattern: emptySitePattern },
      { transferable: true, site, pattern: '   ' }
    ]
  });
  assert.equal(calibrationA.action, 'writeback');
  assert.deepEqual(calibrationA.written, [{ site, pattern: patternA }]);
  const afterCalibrationA = await promptText(ctx);
  assert.equal(afterCalibrationA.includes(patternA), true);
  assert.equal(afterCalibrationA.includes(observation), false);
  assert.equal(afterCalibrationA.includes(emptySitePattern), false);
  assert.equal(afterCalibrationA.includes(evalPattern), false);
  assert.equal(afterCalibrationA.includes(startTracePattern), false);

  const repeatedEnd = await callTool(ctx, assert, toolName, {
    sessionId: calSessionA,
    phase: 'end',
    sessionType: 'calibration',
    trace: [{ transferable: true, site, pattern: patternB }]
  });
  assert.equal(repeatedEnd.reason, 'already-finalized');
  assert.deepEqual(repeatedEnd.written, []);
  const afterRepeatedEnd = await promptText(ctx);
  assert.equal(afterRepeatedEnd, afterCalibrationA);
  assert.equal(afterRepeatedEnd.includes(patternB), false);

  const calibrationB = await callTool(ctx, assert, toolName, {
    sessionId: calSessionB,
    phase: 'end',
    sessionType: 'calibration',
    trace: [
      { transferable: true, site, pattern: patternA },
      { transferable: true, site, pattern: patternB }
    ]
  });
  assert.equal(calibrationB.action, 'writeback');
  assert.deepEqual(calibrationB.written, [{ site, pattern: patternB }]);
  const afterCalibrationB = await promptText(ctx);
  assert.equal(afterCalibrationB.includes(patternA), true);
  assert.equal(afterCalibrationB.includes(patternB), true);
  assert.notEqual(afterCalibrationB, afterCalibrationA);

  const readResult = await callTool(ctx, assert, toolName, {
    sessionId: readSession,
    phase: 'start',
    sessionType: 'evaluation',
    trace: [{ transferable: true, site, pattern: readTracePattern }]
  });
  assert.equal(readResult.action, 'read');
  assert.deepEqual(readResult.written, []);
  assert.equal(readResult.readOnly.some(entry => entry.site === site && entry.pattern === patternA), true);
  assert.equal(readResult.readOnly.some(entry => entry.pattern === patternB), true);
  assert.equal(readResult.readOnly.some(entry => entry.pattern === readTracePattern), false);
  const afterRead = await promptText(ctx);
  assert.equal(afterRead, afterCalibrationB);
  assert.equal(afterRead.includes(readTracePattern), false);

  const unknownTypeItem = await rawToolResult(ctx, assert, toolName, {
    sessionId: 'synthetic-unknown-type-' + runId,
    phase: 'end',
    sessionType: 'other',
    trace: [{ transferable: true, site, pattern: unknownPattern }]
  });
  assert.equal(unknownTypeItem.isError, true);

  const missingTypeItem = await rawToolResult(ctx, assert, toolName, {
    sessionId: 'synthetic-missing-type-' + runId,
    phase: 'end',
    trace: [{ transferable: true, site, pattern: missingTypePattern }]
  });
  assert.equal(missingTypeItem.isError, true);

  const afterInvalid = await promptText(ctx);
  assert.equal(afterInvalid, afterRead);
  assert.equal(afterInvalid.includes(unknownPattern), false);
  assert.equal(afterInvalid.includes(missingTypePattern), false);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'calibrationMemoryWritebackSubmit';
  const runId = globalThis.crypto.randomUUID();
  const site = 'integration-site-' + runId;
  const evalSession = 'integration-evaluation-' + runId;
  const calSession = 'integration-calibration-' + runId;
  const readSession = 'integration-read-' + runId;
  const evalPattern = 'integration-evaluation-pattern-' + runId;
  const calPattern = 'integration-institutional-pattern-' + runId;
  const observation = 'integration-session-observation-' + runId;

  const result = await runTask({
    prompt: 'Submit the evaluation end, calibration end, and subsequent start read events through the registered calibration memory tool.',
    responses: [
      {
        tool: toolName,
        arguments: {
          sessionId: evalSession,
          phase: 'end',
          sessionType: 'evaluation',
          trace: [{ transferable: true, site, pattern: evalPattern }]
        }
      },
      {
        tool: toolName,
        arguments: {
          sessionId: calSession,
          phase: 'end',
          sessionType: 'calibration',
          trace: [
            { transferable: true, site, pattern: calPattern },
            { transferable: false, site, pattern: observation }
          ]
        }
      },
      {
        tool: toolName,
        arguments: {
          sessionId: readSession,
          phase: 'start',
          sessionType: 'evaluation'
        }
      },
      'Acceptance sequence complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests));
  assert.equal(result.requests.length >= 4, true);

  const toolCalls = result.events.filter(event => event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.equal(toolCalls.length, 3);

  const evaluationOutcome = findToolOutcome(result, assert, toolName, evalSession);
  assert.equal(evaluationOutcome.action, 'writeback-suppressed');
  assert.deepEqual(evaluationOutcome.written, []);

  const calibrationOutcome = findToolOutcome(result, assert, toolName, calSession);
  assert.equal(calibrationOutcome.action, 'writeback');
  assert.deepEqual(calibrationOutcome.written, [{ site, pattern: calPattern }]);

  const readOutcome = findToolOutcome(result, assert, toolName, readSession);
  assert.equal(readOutcome.action, 'read');
  assert.deepEqual(readOutcome.written, []);
  assert.equal(readOutcome.readOnly.some(entry => entry.site === site && entry.pattern === calPattern), true);
  assert.equal(readOutcome.readOnly.some(entry => entry.pattern === evalPattern), false);
  assert.equal(readOutcome.readOnly.some(entry => entry.pattern === observation), false);

  const assembled = await promptText(ctx);
  assert.equal(assembled.includes(calPattern), true);
  assert.equal(assembled.includes(evalPattern), false);
  assert.equal(assembled.includes(observation), false);
}
