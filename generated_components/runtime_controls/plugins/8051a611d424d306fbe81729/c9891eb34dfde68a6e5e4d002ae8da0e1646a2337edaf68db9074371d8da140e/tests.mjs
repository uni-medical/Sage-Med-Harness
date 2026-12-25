// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { applySessionEvent, extractTransferablePatterns, formatKnowledgeForPrompt, TOOL_NAME } from './index.mjs';

test('positive', () => {
  const initial = { knowledge: [], finalizedSessions: [] };
  const event = {
    sessionId: 'synthetic-shared-end',
    phase: 'end',
    sessionType: 'calibration',
    trace: [
      { transferable: true, site: 'Site-A', pattern: 'transferable-pattern-A' },
      { transferable: false, site: 'Site-A', pattern: 'session-specific-observation' }
    ]
  };
  const result = applySessionEvent(initial, event);
  assert.equal(result.outcome.action, 'writeback');
  assert.deepEqual(result.outcome.written, [{ site: 'Site-A', pattern: 'transferable-pattern-A' }]);
  assert.deepEqual(result.state.knowledge, [{ site: 'Site-A', pattern: 'transferable-pattern-A' }]);
  assert.deepEqual(initial.knowledge, []);
  const read = applySessionEvent(result.state, {
    sessionId: 'synthetic-read',
    phase: 'start',
    sessionType: 'calibration'
  });
  assert.equal(read.outcome.action, 'read');
  assert.deepEqual(read.outcome.readOnly, [{ site: 'Site-A', pattern: 'transferable-pattern-A' }]);
  assert.ok(formatKnowledgeForPrompt(read.outcome.readOnly).includes('transferable-pattern-A'));
  assert.equal(formatKnowledgeForPrompt(read.outcome.readOnly).includes('session-specific-observation'), false);
});

test('negative', () => {
  const initial = { knowledge: [], finalizedSessions: [] };
  const event = {
    sessionId: 'synthetic-shared-end',
    phase: 'end',
    sessionType: 'evaluation',
    trace: [
      { transferable: true, site: 'Site-A', pattern: 'transferable-pattern-A' },
      { transferable: false, site: 'Site-A', pattern: 'session-specific-observation' }
    ]
  };
  const result = applySessionEvent(initial, event);
  assert.equal(result.outcome.action, 'writeback-suppressed');
  assert.deepEqual(result.outcome.written, []);
  assert.deepEqual(result.state.knowledge, []);
  assert.deepEqual(result.state.finalizedSessions, []);
  assert.equal(formatKnowledgeForPrompt(result.state.knowledge), '');
});

test('session start does not write', () => {
  const initial = { knowledge: [], finalizedSessions: [] };
  const result = applySessionEvent(initial, {
    sessionId: 'synthetic-start',
    phase: 'start',
    sessionType: 'calibration',
    trace: [{ transferable: true, site: 'Site-A', pattern: 'transferable-pattern-A' }]
  });
  assert.equal(result.outcome.action, 'read');
  assert.deepEqual(result.outcome.written, []);
  assert.deepEqual(result.state.knowledge, []);
  assert.deepEqual(result.state.finalizedSessions, []);
});

test('calibration consolidates once per session', () => {
  const initial = { knowledge: [], finalizedSessions: [] };
  const first = applySessionEvent(initial, {
    sessionId: 'synthetic-once',
    phase: 'end',
    sessionType: 'calibration',
    trace: [{ transferable: true, site: 'Site-A', pattern: 'pattern-one' }]
  });
  const second = applySessionEvent(first.state, {
    sessionId: 'synthetic-once',
    phase: 'end',
    sessionType: 'calibration',
    trace: [{ transferable: true, site: 'Site-A', pattern: 'pattern-two' }]
  });
  assert.equal(first.outcome.action, 'writeback');
  assert.equal(second.outcome.action, 'ignored');
  assert.equal(second.outcome.reason, 'already-finalized');
  assert.deepEqual(second.outcome.written, []);
  assert.deepEqual(second.state.knowledge, [{ site: 'Site-A', pattern: 'pattern-one' }]);
});

test('missing or invalid trace is rejected without finalizing', () => {
  const initial = { knowledge: [], finalizedSessions: [] };
  const missing = applySessionEvent(initial, {
    sessionId: 'synthetic-no-trace',
    phase: 'end',
    sessionType: 'calibration'
  });
  assert.equal(missing.outcome.action, 'rejected');
  assert.equal(missing.outcome.reason, 'missing-trace');
  assert.deepEqual(missing.state.finalizedSessions, []);
  const invalid = applySessionEvent(missing.state, {
    sessionId: 'synthetic-bad-trace',
    phase: 'end',
    sessionType: 'calibration',
    trace: 'not-an-array'
  });
  assert.equal(invalid.outcome.action, 'rejected');
  assert.equal(invalid.outcome.reason, 'invalid-trace');
  assert.deepEqual(invalid.state.finalizedSessions, []);
  const valid = applySessionEvent(invalid.state, {
    sessionId: 'synthetic-no-trace',
    phase: 'end',
    sessionType: 'calibration',
    trace: []
  });
  assert.equal(valid.outcome.action, 'writeback');
  assert.deepEqual(valid.state.finalizedSessions, ['synthetic-no-trace']);
});

test('missing or unknown session type is ignored', () => {
  const initial = { knowledge: [], finalizedSessions: [] };
  const missingType = applySessionEvent(initial, {
    sessionId: 'synthetic-type-missing',
    phase: 'end',
    trace: [{ transferable: true, site: 'Site-A', pattern: 'pattern-a' }]
  });
  assert.equal(missingType.outcome.action, 'ignored');
  assert.equal(missingType.outcome.reason, 'invalid-session-event');
  assert.deepEqual(missingType.state.knowledge, []);
  const unknownType = applySessionEvent(initial, {
    sessionId: 'synthetic-type-unknown',
    phase: 'end',
    sessionType: 'other',
    trace: [{ transferable: true, site: 'Site-A', pattern: 'pattern-a' }]
  });
  assert.equal(unknownType.outcome.action, 'ignored');
  assert.equal(unknownType.outcome.reason, 'invalid-session-event');
  assert.deepEqual(unknownType.state.knowledge, []);
});

test('extracts only transferable unique patterns', () => {
  const extracted = extractTransferablePatterns([
    { transferable: true, site: ' Site-A ', pattern: ' p1 ' },
    { transferable: true, site: 'Site-A', pattern: 'p1' },
    { transferable: false, site: 'Site-A', pattern: 'p2' },
    { transferable: true, site: '', pattern: 'p3' },
    { transferable: true, site: 'Site-B', pattern: 'p4' }
  ]);
  assert.deepEqual(extracted, [
    { site: 'Site-A', pattern: 'p1' },
    { site: 'Site-B', pattern: 'p4' }
  ]);
  assert.deepEqual(extractTransferablePatterns(null), []);
});

test('evaluation start reads existing knowledge without writing', () => {
  const existing = {
    knowledge: [{ site: 'Site-A', pattern: 'p1' }],
    finalizedSessions: []
  };
  const result = applySessionEvent(existing, {
    sessionId: 'synthetic-eval-read',
    phase: 'start',
    sessionType: 'evaluation',
    trace: [{ transferable: true, site: 'Site-A', pattern: 'p2' }]
  });
  assert.equal(result.outcome.action, 'read');
  assert.deepEqual(result.outcome.readOnly, [{ site: 'Site-A', pattern: 'p1' }]);
  assert.deepEqual(result.state.knowledge, [{ site: 'Site-A', pattern: 'p1' }]);
});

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
  return collectText(assembled, [], new Set()).join(String.fromCharCode(10));
}

async function callWritebackTool(ctx, assert, payload) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(payload)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const site = 'synthetic-site-' + runId;
  const evaluationSession = 'synthetic-evaluation-' + runId;
  const calibrationSession = 'synthetic-calibration-' + runId;
  const laterSession = 'synthetic-later-' + runId;
  const evaluationPattern = 'evaluation-pattern-' + runId;
  const calibrationPattern = 'institutional-pattern-' + runId;
  const sessionObservation = 'session-observation-' + runId;
  const laterEvaluationPattern = 'later-evaluation-pattern-' + runId;

  const beforeEvaluation = await promptText(ctx);
  const evaluationResult = await callWritebackTool(ctx, assert, {
    sessionId: evaluationSession,
    phase: 'end',
    sessionType: 'evaluation',
    trace: [{ transferable: true, site, pattern: evaluationPattern }]
  });
  assert.equal(evaluationResult.action, 'writeback-suppressed');
  assert.deepEqual(evaluationResult.written, []);
  const afterEvaluation = await promptText(ctx);
  assert.equal(afterEvaluation, beforeEvaluation);
  assert.equal(afterEvaluation.includes(evaluationPattern), false);

  const calibrationResult = await callWritebackTool(ctx, assert, {
    sessionId: calibrationSession,
    phase: 'end',
    sessionType: 'calibration',
    trace: [
      { transferable: true, site, pattern: calibrationPattern },
      { transferable: false, site, pattern: sessionObservation }
    ]
  });
  assert.equal(calibrationResult.action, 'writeback');
  assert.deepEqual(calibrationResult.written, [{ site, pattern: calibrationPattern }]);

  const afterCalibration = await promptText(ctx);
  assert.equal(afterCalibration.includes(calibrationPattern), true);
  assert.equal(afterCalibration.includes(sessionObservation), false);
  assert.equal(afterCalibration.includes(evaluationPattern), false);

  const rereadResult = await callWritebackTool(ctx, assert, {
    sessionId: laterSession,
    phase: 'start',
    sessionType: 'evaluation'
  });
  assert.equal(rereadResult.action, 'read');
  assert.equal(rereadResult.readOnly.some(entry => entry.pattern === calibrationPattern), true);

  const beforeLaterEvaluation = await promptText(ctx);
  const laterEvaluation = await callWritebackTool(ctx, assert, {
    sessionId: laterSession + '-end',
    phase: 'end',
    sessionType: 'evaluation',
    trace: [{ transferable: true, site, pattern: laterEvaluationPattern }]
  });
  assert.equal(laterEvaluation.action, 'writeback-suppressed');
  const afterLaterEvaluation = await promptText(ctx);
  assert.equal(afterLaterEvaluation, beforeLaterEvaluation);
  assert.equal(afterLaterEvaluation.includes(laterEvaluationPattern), false);
  assert.equal(afterLaterEvaluation.includes(calibrationPattern), true);
}
